use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::ptr::null_mut;
use windows::core::PWSTR;
use windows_sys::Win32::{
    Foundation::*, Security::{Authorization::*, *}, System::Threading::*,
};

pub const VERSION: u32 = 2;
pub const OFFLINE: &str = "网卡隔离服务没有响应，请重启 Windows 服务“BenchCAT 网卡隔离服务”";

pub fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

pub fn pipe_name(sid: &str) -> Vec<u16> {
    wide(&format!(r"\\.\pipe\BenchCAT.Network.{VERSION}.{sid}"))
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub enum Command {
    Status(String),
    Isolate(String),
}

#[derive(Serialize, Deserialize)]
pub struct Reply {
    pub authorized: bool,
}

pub fn read_message<T: serde::de::DeserializeOwned>(file: &mut impl Read) -> Result<T, String> {
    let mut header = [0; 2];
    file.read_exact(&mut header).map_err(|_| OFFLINE)?;
    let len = u16::from_le_bytes(header) as usize;
    if len > 1024 { return Err(OFFLINE.into()) }
    let mut data = vec![0; len];
    file.read_exact(&mut data).map_err(|_| OFFLINE)?;
    serde_json::from_slice(&data).map_err(|_| OFFLINE.into())
}

pub fn write_message<T: Serialize>(file: &mut impl Write, value: &T) -> Result<(), String> {
    let data = serde_json::to_vec(value).map_err(|_| OFFLINE)?;
    file.write_all(&(data.len() as u16).to_le_bytes()).and_then(|_| file.write_all(&data))
        .map_err(|_| OFFLINE.into())
}

pub fn sid_text(sid: PSID) -> Result<String, String> {
    unsafe {
        let mut raw = null_mut();
        if ConvertSidToStringSidW(sid, &mut raw) == 0 { return Err("无法读取用户标识".into()) }
        let value = PWSTR(raw).to_string();
        LocalFree(raw.cast());
        value.map_err(|_| "无法读取用户标识".into())
    }
}

pub fn user_sid() -> Result<String, String> {
    unsafe {
        let mut token = null_mut();
        let message = "无法读取当前用户";
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 { return Err(message.into()) }
        let token = OwnedHandle::from_raw_handle(token);
        let mut data = [0usize; 32];
        let mut len = 0;
        if GetTokenInformation(token.as_raw_handle(), TokenUser, data.as_mut_ptr().cast(),
            size_of::<[usize; 32]>() as u32, &mut len) == 0 { return Err(message.into()) }
        sid_text((*data.as_ptr().cast::<TOKEN_USER>()).User.Sid)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_status_and_isolation() {
        let mut bytes = Vec::new();
        let command = Command::Isolate("adapter".into());
        write_message(&mut bytes, &command).unwrap();
        assert_eq!(read_message::<Command>(&mut bytes.as_slice()).unwrap(), command);
        assert!(serde_json::from_str::<Command>(r#"{"Restore":"adapter"}"#).is_err());
        assert!(read_message::<Command>(&mut &[255, 255][..]).is_err());
    }
}
