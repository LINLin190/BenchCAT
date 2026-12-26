#![windows_subsystem = "windows"]

mod service;
mod storage;

use benchcat_nethelper::{adapter_guid, ipc::{wide, VERSION}, scm::{Service, NAME}};
use std::fs::{self, File};
use std::mem::zeroed;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use windows_sys::core::w;
use windows_sys::Win32::{
    Foundation::*, Storage::FileSystem::*, System::{Services::*, Threading::*},
    UI::Shell::FOLDERID_ProgramFiles,
};

const INSTALL: &str = "无法安装网卡隔离服务";
const REMOVE: &str = "无法卸载网卡隔离服务";
const EXE: &str = "benchcat-nethelper.exe";

fn wait_state(service: &Service, goal: u32) -> Result<(), String> {
    let until = Instant::now() + Duration::from_secs(15);
    loop {
        let state = service.query()?.dwCurrentState;
        if state == goal { return Ok(()) }
        if state == SERVICE_STOPPED || Instant::now() >= until { return Err("网卡隔离服务未响应".into()) }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn stop(service: &Service) -> Result<(), String> {
    let status = service.query()?;
    if status.dwCurrentState == SERVICE_STOPPED { return Ok(()) }
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, status.dwProcessId);
        if process.is_null() { return Err(REMOVE.into()) }
        let process = OwnedHandle::from_raw_handle(process);
        if ControlService(service.0, SERVICE_CONTROL_STOP, &mut zeroed()) == 0 {
            return Err(storage::IN_USE.into());
        }
        if WaitForSingleObject(process.as_raw_handle(), 15000) != WAIT_OBJECT_0 { return Err(REMOVE.into()) }
    }
    wait_state(service, SERVICE_STOPPED)
}

fn start(service: &Service) -> Result<(), String> {
    if unsafe { StartServiceW(service.0, 0, null()) } == 0 { return Err(INSTALL.into()) }
    wait_state(service, SERVICE_RUNNING)
}

fn install_binary(target: &Path) -> Result<(), String> {
    // Create the destination under the protected directory, without copying a user's file ACL.
    let pending = target.with_extension("new");
    let mut source = File::open(std::env::current_exe().map_err(|_| INSTALL)?).map_err(|_| INSTALL)?;
    let mut out = File::create(&pending).map_err(|_| INSTALL)?;
    std::io::copy(&mut source, &mut out).and_then(|_| out.sync_all()).map_err(|_| INSTALL)?;
    drop(out);
    if unsafe { MoveFileExW(wide(pending.to_str().ok_or(INSTALL)?).as_ptr(),
        wide(target.to_str().ok_or(INSTALL)?).as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } == 0 {
        return Err(INSTALL.into());
    }
    Ok(())
}

fn authorize(guid: &str, sid: &str) -> Result<(), String> {
    if adapter_guid(guid).as_deref() != Some(guid) || !storage::valid_sid(sid) { return Err(INSTALL.into()) }
    let data = storage::data_dir()?;
    let bin = storage::folder(&FOLDERID_ProgramFiles)?;
    storage::secure_dir(&data, true)?;
    storage::secure_dir(&bin, true)?;
    let grants_file = data.join("grants.json");
    let mut grants = if grants_file.try_exists().map_err(|_| INSTALL)? {
        storage::Grants::load(&data)?
    } else { storage::Grants::default() };
    let manager = Service::manager(SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE)?;
    let existing = manager.open(SERVICE_ALL_ACCESS)?;
    let target = bin.join(EXE);
    let replace = existing.is_none() || grants.version != VERSION || !target.is_file();
    if replace {
        if let Some(service) = &existing { stop(service)?; }
        install_binary(&target)?;
    }
    let service = match existing {
        Some(service) => service,
        None => unsafe {
            let command = wide(&format!("\"{}\" service", target.display()));
            let handle = CreateServiceW(manager.0, NAME, w!("BenchCAT 网卡隔离服务"),
                SERVICE_ALL_ACCESS, SERVICE_WIN32_OWN_PROCESS, SERVICE_AUTO_START,
                SERVICE_ERROR_NORMAL, command.as_ptr(), null(), null_mut(), null(), null(), null());
            if handle.is_null() { return Err(INSTALL.into()) }
            Service(handle)
        }
    };
    if replace {
        let mut restart = SC_ACTION { Type: SC_ACTION_RESTART, Delay: 1000 };
        let actions = SERVICE_FAILURE_ACTIONSW {
            dwResetPeriod: 86400, lpRebootMsg: null_mut(), lpCommand: null_mut(),
            cActions: 1, lpsaActions: &mut restart,
        };
        if unsafe { ChangeServiceConfig2W(service.0, SERVICE_CONFIG_FAILURE_ACTIONS,
            (&actions as *const SERVICE_FAILURE_ACTIONSW).cast()) } == 0 { return Err(INSTALL.into()) }
        // Shown in the Windows service list.
        let mut text = wide("连接 EtherCAT 时关闭所选网卡上的 Windows 协议，断开后恢复。随 BenchCAT 一起卸载。");
        let description = SERVICE_DESCRIPTIONW { lpDescription: text.as_mut_ptr() };
        if unsafe { ChangeServiceConfig2W(service.0, SERVICE_CONFIG_DESCRIPTION,
            (&description as *const SERVICE_DESCRIPTIONW).cast()) } == 0 { return Err(INSTALL.into()) }
    }
    grants.version = VERSION;
    grants.users.entry(sid.into()).or_default().insert(guid.into());
    storage::save(&grants_file, &grants)?;
    if service.query()?.dwCurrentState == SERVICE_RUNNING {
        if unsafe { ControlService(service.0, service::RELOAD, &mut zeroed()) } == 0 { return Err(INSTALL.into()) }
        Ok(())
    } else { start(&service) }
}

fn uninstall() -> Result<(), String> {
    let Some(service) = Service::manager(SC_MANAGER_CONNECT)?.open(SERVICE_ALL_ACCESS)? else { return Ok(()) };
    let dir = storage::data_dir()?;
    let bin = storage::folder(&FOLDERID_ProgramFiles)?;
    storage::secure_dir(&dir, false)?;
    storage::secure_dir(&bin, false)?;
    // After BenchCAT exits, the service refuses to stop until it has restored the adapter.
    let until = Instant::now() + Duration::from_secs(15);
    while let Err(reason) = stop(&service) {
        if reason != storage::IN_USE || Instant::now() >= until { return Err(reason) }
        std::thread::sleep(Duration::from_millis(200));
    }
    let restore = (|| -> Result<(), String> {
        for item in storage::records(&dir)? {
            if item.owner()?.is_some() { return Err(storage::IN_USE.into()) }
            item.restore(&dir)?;
        }
        Ok(())
    })();
    if let Err(reason) = restore {
        start(&service)?;
        return Err(reason);
    }
    if unsafe { DeleteService(service.0) } == 0 { return Err(REMOVE.into()) }
    drop(service);
    fs::remove_file(bin.join(EXE)).map_err(|_| REMOVE)?;
    fs::remove_file(dir.join("grants.json")).map_err(|_| REMOVE)?;
    for folder in [&bin, &dir] {
        for entry in fs::read_dir(folder).map_err(|_| REMOVE)? {
            let path = entry.map_err(|_| REMOVE)?.path();
            if path.extension().is_some_and(|ext| ext == "tmp" || ext == "new") {
                fs::remove_file(path).map_err(|_| REMOVE)?;
            }
        }
        fs::remove_dir(folder).map_err(|_| REMOVE)?;
    }
    Ok(())
}

fn main() -> std::process::ExitCode {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let result = match args.as_slice() {
        [action] if action == "service" => service::run(),
        [action, guid, sid] if action == "authorize" => authorize(guid, sid),
        [action] if action == "uninstall" => uninstall(),
        _ => Err("网卡隔离服务参数无效".into()),
    };
    match result {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(reason) => {
            eprintln!("{reason}");
            std::process::ExitCode::FAILURE
        }
    }
}
