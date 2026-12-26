use benchcat_nethelper::{adapter_guid, bindings::{self, Binding}, ipc::{self, wide}};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::Write;
use std::mem::size_of;
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::null_mut;
use windows::{core::PWSTR, Win32::System::Com::CoTaskMemFree};
use windows_sys::Win32::{
    Foundation::*, Security::{Authorization::*, *}, Storage::FileSystem::*,
    System::Threading::*, UI::Shell::*,
};

const DIR: &str = "BenchCAT Network Helper";
const STORAGE: &str = "无法访问网卡隔离服务的配置";
const RESTORE: &str = "无法读取网卡恢复记录";
pub const IN_USE: &str = "网卡被其他 BenchCAT 占用";

pub struct Security(pub SECURITY_ATTRIBUTES);

impl Security {
    pub fn new(sddl: &str) -> Result<Self, String> {
        let mut sd = null_mut();
        if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(wide(sddl).as_ptr(),
            SDDL_REVISION_1, &mut sd, null_mut()) } == 0 { return Err(STORAGE.into()) }
        Ok(Self(SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd, bInheritHandle: 0,
        }))
    }
}

impl Drop for Security {
    fn drop(&mut self) { unsafe { LocalFree(self.0.lpSecurityDescriptor); } }
}

pub fn valid_sid(value: &str) -> bool {
    let mut raw = null_mut();
    unsafe {
        if ConvertStringSidToSidW(wide(value).as_ptr(), &mut raw) == 0 { return false }
        let sid = ipc::sid_text(raw);
        LocalFree(raw);
        sid.as_deref() == Ok(value) && (value.starts_with("S-1-5-21-") || value.starts_with("S-1-12-1-"))
    }
}

pub fn folder(id: &windows_sys::core::GUID) -> Result<PathBuf, String> {
    let mut raw = null_mut();
    unsafe {
        if SHGetKnownFolderPath(id, 0, null_mut(), &mut raw) < 0 { return Err(STORAGE.into()) }
        let base = PWSTR(raw).to_string();
        CoTaskMemFree(Some(raw.cast()));
        Ok(PathBuf::from(base.map_err(|_| STORAGE)?).join(DIR))
    }
}

pub fn secure_dir(dir: &Path, create: bool) -> Result<(), String> {
    let path = wide(dir.to_str().ok_or(STORAGE)?);
    let security = Security::new("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")?;
    unsafe {
        if create && CreateDirectoryW(path.as_ptr(), &security.0) != 0 { return Ok(()) }
        // Never adopt a pre-created user-owned directory or a junction in ProgramData.
        let meta = fs::symlink_metadata(dir).map_err(|_| STORAGE)?;
        if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 { return Err(STORAGE.into()) }
        let (mut owner, mut acl, mut sd) = (null_mut(), null_mut(), null_mut());
        if GetNamedSecurityInfoW(path.as_ptr(), SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner, null_mut(), &mut acl, null_mut(), &mut sd) != ERROR_SUCCESS { return Err(STORAGE.into()) }
        let mut expected = null_mut();
        let mut present = 0;
        let mut defaulted = 0;
        let valid = !owner.is_null() && matches!(ipc::sid_text(owner).as_deref(), Ok("S-1-5-32-544" | "S-1-5-18"))
            && !acl.is_null() && GetSecurityDescriptorDacl(security.0.lpSecurityDescriptor, &mut present, &mut expected, &mut defaulted) != 0
            && !expected.is_null() && (*acl).AclSize == (*expected).AclSize
            && std::slice::from_raw_parts(acl.cast::<u8>(), (*acl).AclSize as usize)
                == std::slice::from_raw_parts(expected.cast::<u8>(), (*expected).AclSize as usize);
        LocalFree(sd);
        if !valid { return Err(STORAGE.into()) }
    }
    Ok(())
}

pub fn data_dir() -> Result<PathBuf, String> { folder(&FOLDERID_ProgramData) }

pub fn save(file: &Path, value: &impl Serialize) -> Result<(), String> {
    let tmp = file.with_extension("tmp");
    let bytes = serde_json::to_vec(value).map_err(|_| STORAGE)?;
    let mut output = File::create(&tmp).map_err(|_| STORAGE)?;
    output.write_all(&bytes).and_then(|_| output.sync_all()).map_err(|_| STORAGE)?;
    drop(output);
    if unsafe { MoveFileExW(wide(tmp.to_str().ok_or(STORAGE)?).as_ptr(),
        wide(file.to_str().ok_or(STORAGE)?).as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } == 0 {
        return Err(STORAGE.into());
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Default)]
pub struct Grants {
    pub version: u32,
    pub users: BTreeMap<String, BTreeSet<String>>,
}

impl Grants {
    pub fn load(dir: &Path) -> Result<Self, String> {
        let bytes = fs::read(dir.join("grants.json")).map_err(|_| STORAGE)?;
        serde_json::from_slice(&bytes).map_err(|_| STORAGE.into())
    }
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
enum Phase { Prepared, Isolated, Restoring }

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct Record {
    pub guid: String,
    phase: Phase,
    pid: u32,
    created: u64,
    bindings: Vec<Binding>,
}

fn process(pid: u32) -> Result<Option<(OwnedHandle, u64)>, String> {
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid);
        if handle.is_null() {
            return if GetLastError() == ERROR_INVALID_PARAMETER { Ok(None) } else { Err(RESTORE.into()) };
        }
        let handle = OwnedHandle::from_raw_handle(handle);
        let mut times: [FILETIME; 4] = std::mem::zeroed();
        if GetProcessTimes(handle.as_raw_handle(), &mut times[0], &mut times[1], &mut times[2], &mut times[3]) == 0 {
            return Err(RESTORE.into());
        }
        let start = ((times[0].dwHighDateTime as u64) << 32) | times[0].dwLowDateTime as u64;
        Ok(Some((handle, start)))
    }
}

pub fn record_path(dir: &Path, guid: &str) -> PathBuf { dir.join(format!("{guid}.json")) }

pub fn records(dir: &Path) -> Result<Vec<Record>, String> {
    let mut result = Vec::new();
    for entry in fs::read_dir(dir).map_err(|_| RESTORE)? {
        let path = entry.map_err(|_| RESTORE)?.path();
        if path.extension().is_some_and(|s| s == "json") && path.file_name().is_some_and(|s| s != "grants.json") {
            result.push(Record::load(&path)?);
        }
    }
    Ok(result)
}

impl Record {
    pub fn load(path: &Path) -> Result<Self, String> {
        let item: Self = serde_json::from_slice(&fs::read(path).map_err(|_| RESTORE)?).map_err(|_| RESTORE)?;
        if adapter_guid(&item.guid).as_ref() != Some(&item.guid) || path.file_stem() != Some(item.guid.as_ref()) {
            return Err(RESTORE.into());
        }
        Ok(item)
    }

    pub fn owner(&self) -> Result<Option<OwnedHandle>, String> {
        if self.phase != Phase::Isolated { return Ok(None) }
        Ok(process(self.pid)?.filter(|(handle, created)| *created == self.created
            && unsafe { WaitForSingleObject(handle.as_raw_handle(), 0) } == WAIT_TIMEOUT).map(|(handle, _)| handle))
    }

    pub fn isolate(dir: &Path, guid: &str, pid: u32) -> Result<Self, String> {
        let path = record_path(dir, guid);
        if path.try_exists().map_err(|_| RESTORE)? {
            let previous = Self::load(&path)?;
            if previous.owner()?.is_some() { return Err(IN_USE.into()) }
            previous.restore(dir)?;
        }
        let (_, created) = process(pid)?.ok_or(ipc::OFFLINE)?;
        let mut item = Record { guid: guid.into(), phase: Phase::Prepared, pid, created, bindings: vec![] };
        let result = bindings::change(guid, None, |bindings| {
            item.bindings = bindings;
            save(&path, &item)
        }).and_then(|_| {
            item.phase = Phase::Isolated;
            save(&path, &item)
        });
        if let Err(reason) = result {
            if path.try_exists().map_err(|_| RESTORE)? {
                item.restore(dir).map_err(|error| format!("{reason}，恢复网卡失败（{error}）"))?;
            }
            return Err(reason);
        }
        Ok(item)
    }

    pub fn restore(mut self, dir: &Path) -> Result<(), String> {
        let path = record_path(dir, &self.guid);
        self.phase = Phase::Restoring;
        save(&path, &self)?;
        if !self.bindings.is_empty() { bindings::change(&self.guid, Some(&self.bindings), |_| Ok(()))?; }
        fs::remove_file(path).map_err(|_| STORAGE.into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn record_survives_replacement() {
        let dir = std::env::temp_dir().join(format!("benchcat-record-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let mut record = Record {
            guid: "{12345678-9ABC-4DEF-8123-456789ABCDEF}".into(), phase: Phase::Prepared,
            pid: 1, created: 33, bindings: vec![Binding { token: "path".into(), component: "ms_lldp".into(), enabled: true }],
        };
        let path = record_path(&dir, &record.guid);
        save(&path, &record).unwrap();
        record.phase = Phase::Isolated;
        save(&path, &record).unwrap();
        assert_eq!(records(&dir).unwrap(), vec![record]);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }
}
