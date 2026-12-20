pub mod bindings;
pub mod ipc;
pub mod scm;

use serde::Serialize;
use std::fs::File;
use std::io::Write;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::ptr::{null, null_mut};
use windows::core::GUID;
use windows_sys::Win32::{
    Foundation::*, Storage::FileSystem::*, System::Pipes::*,
};

pub use ipc::user_sid;
use ipc::{Command, Reply};

#[derive(Serialize)]
pub struct Status {
    pub installed: bool,
    pub authorized: bool,
    pub enabled: bool,
}

pub fn adapter_guid(adapter: &str) -> Option<String> {
    let upper = adapter.to_ascii_uppercase();
    let guid = upper.strip_prefix(r"\DEVICE\NPF_").unwrap_or(&upper);
    let id = GUID::try_from(guid.strip_prefix('{')?.strip_suffix('}')?).ok()?;
    Some(format!("{{{id:?}}}"))
}

pub fn status(adapter: &str) -> Result<Status, String> {
    let Some(guid) = adapter_guid(adapter) else {
        return Ok(Status { installed: false, authorized: false, enabled: false });
    };
    let reply = request(Command::Status(guid.clone()))?;
    Ok(Status {
        installed: reply.is_some(),
        authorized: reply.is_some_and(|(_, value)| value.authorized),
        enabled: bindings::enabled(&guid)?,
    })
}

pub fn authorized(adapter: &str) -> Result<bool, String> {
    let Some(guid) = adapter_guid(adapter) else { return Ok(false) };
    Ok(request(Command::Status(guid))?.is_some_and(|(_, value)| value.authorized))
}

pub struct Lease(File);

impl Lease {
    pub fn release(mut self) -> Result<(), String> {
        // End this session only. EOF is equivalent if the client exits abruptly.
        self.0.write_all(&[0]).map_err(|_| ipc::OFFLINE)?;
        receive_reply(&mut self.0).map(|_| ())
    }
}

pub fn acquire(adapter: &str, allow_isolation: bool) -> Result<Option<Lease>, String> {
    let Some(guid) = adapter_guid(adapter).filter(|_| allow_isolation) else { return Ok(None) };
    let Some((file, reply)) = request(Command::Isolate(guid))? else { return Ok(None) };
    Ok(reply.authorized.then_some(Lease(file)))
}

fn receive_reply(file: &mut File) -> Result<Reply, String> {
    let reply: Result<Reply, String> = ipc::read_message(file)?;
    reply
}

fn request(command: Command) -> Result<Option<(File, Reply)>, String> {
    let Some(pid) = scm::running_pid()? else { return Ok(None) };
    let name = ipc::pipe_name(&user_sid()?);
    let open = || unsafe {
        CreateFileW(name.as_ptr(), FILE_READ_DATA | FILE_WRITE_DATA | SYNCHRONIZE, 0,
            null(), OPEN_EXISTING, SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, null_mut())
    };
    let mut handle = open();
    if handle == INVALID_HANDLE_VALUE {
        match unsafe { GetLastError() } {
            ERROR_FILE_NOT_FOUND => return Ok(None),
            ERROR_PIPE_BUSY if unsafe { WaitNamedPipeW(name.as_ptr(), 2000) } != 0 => handle = open(),
            _ => return Err(ipc::OFFLINE.into()),
        }
    }
    if handle == INVALID_HANDLE_VALUE { return Err(ipc::OFFLINE.into()) }
    let mut file = unsafe { File::from_raw_handle(handle) };
    let mut actual = 0;
    if unsafe { GetNamedPipeServerProcessId(file.as_raw_handle(), &mut actual) } == 0 || actual != pid {
        return Err(ipc::OFFLINE.into());
    }
    ipc::write_message(&mut file, &command)?;
    let reply = receive_reply(&mut file)?;
    Ok(Some((file, reply)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_adapter_identity() {
        let guid = "{12345678-9ABC-4DEF-8123-456789ABCDEF}";
        assert_eq!(adapter_guid(&format!(r"\Device\NPF_{}", guid.to_lowercase())).as_deref(), Some(guid));
        assert_eq!(adapter_guid(&format!("bad{guid}")), None);
        assert_eq!(adapter_guid("NPF_Loopback"), None);
    }
}
