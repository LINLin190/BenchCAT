use crate::ipc::OFFLINE;
use std::mem::{size_of, zeroed};
use std::ptr::null;
use windows_sys::core::w;
use windows_sys::Win32::{Foundation::*, System::Services::*};

pub const NAME: *const u16 = w!("BenchCATNetworkHelper");

pub struct Service(pub SC_HANDLE);

impl Drop for Service {
    fn drop(&mut self) {
        unsafe { CloseServiceHandle(self.0); }
    }
}

impl Service {
    pub fn manager(access: u32) -> Result<Self, String> {
        let raw = unsafe { OpenSCManagerW(null(), null(), access) };
        if raw.is_null() { return Err(OFFLINE.into()) }
        Ok(Self(raw))
    }

    pub fn open(&self, access: u32) -> Result<Option<Self>, String> {
        let raw = unsafe { OpenServiceW(self.0, NAME, access) };
        if !raw.is_null() { return Ok(Some(Self(raw))) }
        if unsafe { GetLastError() } == ERROR_SERVICE_DOES_NOT_EXIST { Ok(None) }
        else { Err(OFFLINE.into()) }
    }

    pub fn query(&self) -> Result<SERVICE_STATUS_PROCESS, String> {
        unsafe {
            let mut status: SERVICE_STATUS_PROCESS = zeroed();
            let mut needed = 0;
            if QueryServiceStatusEx(self.0, SC_STATUS_PROCESS_INFO, (&mut status as *mut SERVICE_STATUS_PROCESS).cast(),
                size_of::<SERVICE_STATUS_PROCESS>() as u32, &mut needed) == 0 { return Err(OFFLINE.into()) }
            Ok(status)
        }
    }
}

pub fn running_pid() -> Result<Option<u32>, String> {
    let Some(service) = Service::manager(SC_MANAGER_CONNECT)?.open(SERVICE_QUERY_STATUS)? else {
        return Ok(None);
    };
    let status = service.query()?;
    Ok((status.dwCurrentState == SERVICE_RUNNING).then_some(status.dwProcessId))
}
