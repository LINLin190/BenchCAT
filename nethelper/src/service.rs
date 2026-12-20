use crate::storage::{self, Grants, Record, Security, IN_USE};
use benchcat_nethelper::{adapter_guid, ipc::{self, Command, Reply}, scm::NAME};
use std::collections::BTreeSet;
use std::fs::File;
use std::io::Read;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::PathBuf;
use std::ptr::null_mut;
use std::sync::{Mutex, OnceLock, Condvar};
use std::thread;
use windows_sys::Win32::{
    Foundation::*, Storage::FileSystem::*, System::{Pipes::*, Services::*, Threading::*},
};

pub const RELOAD: u32 = 128;
static STATE: OnceLock<State> = OnceLock::new();

struct State {
    dir: PathBuf,
    listeners: Mutex<BTreeSet<String>>,
    owners: Mutex<Owners>,
    stop: Condvar,
}

#[derive(Default)]
struct Owners {
    active: BTreeSet<String>,
    stopping: bool,
}

impl State {
    fn release(&self, guid: &str) {
        self.owners.lock().unwrap().active.remove(guid);
    }

    fn recover(&'static self) -> Result<(), String> {
        for record in storage::records(&self.dir)? {
            let guid = record.guid.clone();
            self.owners.lock().unwrap().active.insert(guid.clone());
            thread::spawn(move || {
                // A service crash breaks the pipe even if the same bus is still running.
                let result = (|| {
                    if let Some(owner) = record.owner()? {
                        if unsafe { WaitForSingleObject(owner.as_raw_handle(), INFINITE) } != WAIT_OBJECT_0 {
                            return Err(IN_USE.into());
                        }
                    }
                    record.restore(&self.dir)
                })();
                if let Err(error) = result { eprintln!("{guid} {error}"); }
                self.release(&guid);
            });
        }
        Ok(())
    }

    fn listen(&'static self) -> Result<(), String> {
        let grants = Grants::load(&self.dir)?;
        let mut listeners = self.listeners.lock().unwrap();
        for sid in grants.users.into_keys() {
            if listeners.contains(&sid) { continue }
            if !storage::valid_sid(&sid) { return Err(ipc::OFFLINE.into()) }
            let first = pipe(&sid, true)?;
            listeners.insert(sid.clone());
            thread::spawn(move || {
                let mut listener = first;
                loop {
                    let connected = unsafe { ConnectNamedPipe(listener.as_raw_handle(), null_mut()) } != 0
                        || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED;
                    // Create the next listener before handing off the connected instance.
                    let next = match pipe(&sid, false) {
                        Ok(file) => file,
                        Err(_) => std::process::exit(1),
                    };
                    if connected {
                        let user = sid.clone();
                        thread::spawn(move || self.session(listener, &user));
                    }
                    listener = next;
                }
            });
        }
        Ok(())
    }

    fn session(&self, mut file: File, sid: &str) {
        let mut lease = None;
        let response = (|| -> Result<Reply, String> {
            let command: Command = ipc::read_message(&mut file)?;
            let (guid, isolate) = match command {
                Command::Status(guid) => (guid, false),
                Command::Isolate(guid) => (guid, true),
            };
            if adapter_guid(&guid).as_ref() != Some(&guid) { return Err("网卡标识无效".into()) }
            let grants = Grants::load(&self.dir)?;
            let authorized = grants.users.get(sid).is_some_and(|ids| ids.contains(&guid));
            if isolate && authorized {
                let mut pid = 0;
                if unsafe { GetNamedPipeClientProcessId(file.as_raw_handle(), &mut pid) } == 0 {
                    return Err(ipc::OFFLINE.into());
                }
                {
                    let mut owners = self.owners.lock().unwrap();
                    if owners.stopping || !owners.active.insert(guid.clone()) { return Err(IN_USE.into()) }
                }
                match Record::isolate(&self.dir, &guid, pid) {
                    Ok(item) => lease = Some(item),
                    Err(reason) => { self.release(&guid); return Err(reason) }
                }
            }
            Ok(Reply { authorized })
        })();
        let sent = ipc::write_message(&mut file, &response);
        if let Some(item) = lease {
            let guid = item.guid.clone();
            let graceful = sent.is_ok() && file.read_exact(&mut [0]).is_ok();
            let restored = item.restore(&self.dir).map(|_| Reply { authorized: true });
            self.release(&guid);
            if graceful {
                let _ = ipc::write_message(&mut file, &restored);
            } else if let Err(reason) = restored {
                eprintln!("{guid} {reason}");
            }
        }
    }
}

fn pipe(sid: &str, first: bool) -> Result<File, String> {
    // Specific read/write data rights omit FILE_CREATE_PIPE_INSTANCE; CreateFileW always
    // adds SYNCHRONIZE and FILE_READ_ATTRIBUTES to the requested access.
    let acl = Security::new(&format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x00100083;;;{sid})"))?;
    let flags = PIPE_ACCESS_DUPLEX | if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { 0 };
    unsafe {
        let handle = CreateNamedPipeW(ipc::pipe_name(sid).as_ptr(), flags,
            PIPE_REJECT_REMOTE_CLIENTS | PIPE_TYPE_BYTE | PIPE_WAIT, PIPE_UNLIMITED_INSTANCES,
            2048, 2048, 0, &acl.0);
        if handle == INVALID_HANDLE_VALUE { return Err(ipc::OFFLINE.into()) }
        Ok(File::from_raw_handle(handle))
    }
}

unsafe extern "system" fn control(code: u32, _: u32, _: *mut std::ffi::c_void, _: *mut std::ffi::c_void) -> u32 {
    let Some(state) = STATE.get() else { return ERROR_SERVICE_CANNOT_ACCEPT_CTRL };
    match code {
        SERVICE_CONTROL_STOP => {
            let mut owners = state.owners.lock().unwrap();
            if !owners.active.is_empty() { return ERROR_BUSY }
            owners.stopping = true;
            state.stop.notify_one();
            ERROR_SUCCESS
        }
        SERVICE_CONTROL_INTERROGATE => ERROR_SUCCESS,
        RELOAD => match state.listen() { Ok(()) => ERROR_SUCCESS, Err(_) => ERROR_INVALID_DATA },
        _ => ERROR_CALL_NOT_IMPLEMENTED,
    }
}

unsafe extern "system" fn service_main(_: u32, _: *mut *mut u16) {
    let handle = RegisterServiceCtrlHandlerExW(NAME, Some(control), null_mut());
    if handle.is_null() { return }
    let report = |state, code| {
        SetServiceStatus(handle, &SERVICE_STATUS {
            dwServiceType: SERVICE_WIN32_OWN_PROCESS,
            dwCurrentState: state,
            dwControlsAccepted: if state == SERVICE_RUNNING { SERVICE_ACCEPT_STOP } else { 0 },
            dwWin32ExitCode: code, dwServiceSpecificExitCode: 0, dwCheckPoint: 0,
            dwWaitHint: if state == SERVICE_START_PENDING { 15000 } else { 0 },
        })
    };
    report(SERVICE_START_PENDING, 0);
    let start = (|| -> Result<&'static State, String> {
        let dir = storage::data_dir()?;
        storage::secure_dir(&dir, false)?;
        let state = STATE.get_or_init(|| State {
            dir, owners: Mutex::default(), listeners: Mutex::default(), stop: Condvar::new(),
        });
        state.recover()?;
        state.listen()?;
        Ok(state)
    })();
    let Ok(state) = start else { report(SERVICE_STOPPED, ERROR_INVALID_DATA); return };
    report(SERVICE_RUNNING, 0);
    let mut owners = state.owners.lock().unwrap();
    while !owners.stopping { owners = state.stop.wait(owners).unwrap(); }
    report(SERVICE_STOPPED, 0);
}

pub fn run() -> Result<(), String> {
    let table = [
        SERVICE_TABLE_ENTRYW { lpServiceName: NAME.cast_mut(), lpServiceProc: Some(service_main) },
        SERVICE_TABLE_ENTRYW { lpServiceName: null_mut(), lpServiceProc: None },
    ];
    if unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) } == 0 { return Err(ipc::OFFLINE.into()) }
    Ok(())
}
