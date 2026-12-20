use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::fmt;
use std::ptr::{null, null_mut};
use std::sync::OnceLock;
use windows_sys::Win32::Foundation::{FreeLibrary, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Globalization::{MultiByteToWideChar, CP_ACP};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    ConvertInterfaceGuidToLuid, GetIfEntry2, IF_TYPE_ETHERNET_CSMACD, MIB_IF_ROW2,
};
use windows_sys::Win32::NetworkManagement::Ndis::{
    MediaConnectStateConnected, MediaConnectStateDisconnected,
};
use windows_sys::Win32::System::Com::IIDFromString;
use windows_sys::Win32::System::LibraryLoader::{
    GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32,
};
use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

#[derive(Debug)]
pub enum NpcapError {
    MediaDisconnected,
    Library(String),
    ImmediateReceive(String),
    CompileFilter(String),
    SetFilter(String),
    Other(String),
}

impl fmt::Display for NpcapError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MediaDisconnected => write!(f, "media disconnected"),
            Self::Library(message)
            | Self::ImmediateReceive(message)
            | Self::CompileFilter(message)
            | Self::SetFilter(message)
            | Self::Other(message) => write!(f, "{message}"),
        }
    }
}
impl std::error::Error for NpcapError {}

fn error(message: String) -> NpcapError {
    if message.contains("(2150891551)") {
        NpcapError::MediaDisconnected
    } else {
        NpcapError::Other(message)
    }
}

fn ansi(text: &CStr) -> String {
    let bytes = text.to_bytes();
    let mut wide = vec![0; bytes.len()];
    let len = unsafe {
        MultiByteToWideChar(
            CP_ACP, 0, bytes.as_ptr(), bytes.len() as i32, wide.as_mut_ptr(), wide.len() as i32,
        )
    };
    String::from_utf16_lossy(&wide[..len as usize])
}

fn interface(name: &str) -> Option<MIB_IF_ROW2> {
    let guid = benchcat_nethelper::adapter_guid(name)?;
    let wide: Vec<_> = guid.encode_utf16().chain([0]).collect();
    unsafe {
        let mut id = std::mem::zeroed();
        let mut row: MIB_IF_ROW2 = std::mem::zeroed();
        if IIDFromString(wide.as_ptr(), &mut id) != 0
            || ConvertInterfaceGuidToLuid(&id, &mut row.InterfaceLuid) != 0
            || GetIfEntry2(&mut row) != 0
        {
            return None;
        }
        Some(row)
    }
}

pub fn link_up(name: &str) -> Option<bool> {
    let state = interface(name)?.MediaConnectState;
    if state == MediaConnectStateConnected {
        Some(true)
    } else if state == MediaConnectStateDisconnected {
        Some(false)
    } else {
        None
    }
}

#[repr(C)]
struct PcapIf {
    next: *mut PcapIf,
    name: *const c_char,
    description: *const c_char,
    addresses: *mut c_void,
    flags: u32,
}
#[repr(C)]
struct BpfProgram {
    len: u32,
    insns: *mut c_void,
}
#[repr(C)]
struct PacketHeader {
    seconds: i32,
    micros: i32,
    caplen: u32,
    len: u32,
}

struct Api {
    findalldevs: unsafe extern "C" fn(*mut *mut PcapIf, *mut c_char) -> c_int,
    freealldevs: unsafe extern "C" fn(*mut PcapIf),
    open: unsafe extern "C" fn(
        *const c_char,
        c_int,
        c_int,
        c_int,
        *mut c_void,
        *mut c_char,
    ) -> *mut c_void,
    close: unsafe extern "C" fn(*mut c_void),
    setmintocopy: unsafe extern "C" fn(*mut c_void, c_int) -> c_int,
    setnonblock: unsafe extern "C" fn(*mut c_void, c_int, *mut c_char) -> c_int,
    getevent: unsafe extern "C" fn(*mut c_void) -> HANDLE,
    compile: unsafe extern "C" fn(*mut c_void, *mut BpfProgram, *const c_char, c_int, u32) -> c_int,
    setfilter: unsafe extern "C" fn(*mut c_void, *mut BpfProgram) -> c_int,
    freecode: unsafe extern "C" fn(*mut BpfProgram),
    sendpacket: unsafe extern "C" fn(*mut c_void, *const u8, c_int) -> c_int,
    next_ex: unsafe extern "C" fn(*mut c_void, *mut *const PacketHeader, *mut *const u8) -> c_int,
    geterr: unsafe extern "C" fn(*mut c_void) -> *const c_char,
}

impl Api {
    fn load() -> Result<Self, String> {
        unsafe {
            let size = GetSystemDirectoryW(null_mut(), 0);
            if size == 0 {
                return Err(format!(
                    "GetSystemDirectoryW: {}",
                    std::io::Error::last_os_error()
                ));
            }
            let mut path = vec![0u16; size as usize];
            let len = GetSystemDirectoryW(path.as_mut_ptr(), size);
            if len == 0 || len >= size {
                return Err(format!(
                    "GetSystemDirectoryW: {}",
                    std::io::Error::last_os_error()
                ));
            }
            path.truncate(len as usize);
            path.extend("\\Npcap\\wpcap.dll\0".encode_utf16());
            let module = LoadLibraryExW(
                path.as_ptr(),
                null_mut(),
                LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            );
            if module.is_null() {
                return Err(format!(
                    "LoadLibraryExW wpcap.dll: {}",
                    std::io::Error::last_os_error()
                ));
            }
            macro_rules! symbol {
                ($name:literal) => {{
                    match GetProcAddress(module, concat!($name, "\0").as_ptr()) {
                        Some(function) => std::mem::transmute(function),
                        None => {
                            let message = format!(
                                "GetProcAddress {}: {}",
                                $name,
                                std::io::Error::last_os_error()
                            );
                            FreeLibrary(module);
                            return Err(message);
                        }
                    }
                }};
            }
            Ok(Self {
                findalldevs: symbol!("pcap_findalldevs"),
                freealldevs: symbol!("pcap_freealldevs"),
                open: symbol!("pcap_open"),
                close: symbol!("pcap_close"),
                setmintocopy: symbol!("pcap_setmintocopy"),
                setnonblock: symbol!("pcap_setnonblock"),
                getevent: symbol!("pcap_getevent"),
                compile: symbol!("pcap_compile"),
                setfilter: symbol!("pcap_setfilter"),
                freecode: symbol!("pcap_freecode"),
                sendpacket: symbol!("pcap_sendpacket"),
                next_ex: symbol!("pcap_next_ex"),
                geterr: symbol!("pcap_geterr"),
            })
        }
    }

    fn error_text(&self, handle: *mut c_void) -> String {
        unsafe {
            let detail = (self.geterr)(handle);
            if detail.is_null() {
                String::new()
            } else {
                ansi(CStr::from_ptr(detail))
            }
        }
    }

    fn handle_error(&self, handle: *mut c_void) -> NpcapError {
        error(self.error_text(handle))
    }
}

fn api() -> Result<&'static Api, NpcapError> {
    static API: OnceLock<Result<Api, String>> = OnceLock::new();
    API.get_or_init(Api::load)
        .as_ref()
        .map_err(|message| NpcapError::Library(message.clone()))
}

pub struct Adapter {
    pub name: String,
    pub description: String,
    pub physical_ethernet: bool,
}

pub fn list_adapters() -> Result<Vec<Adapter>, NpcapError> {
    let api = api()?;
    let mut devices = null_mut();
    let mut errbuf = [0 as c_char; 256];
    unsafe {
        if (api.findalldevs)(&mut devices, errbuf.as_mut_ptr()) != 0 {
            return Err(error(ansi(CStr::from_ptr(errbuf.as_ptr()))));
        }
        let mut adapters = Vec::new();
        let mut device = devices;
        while !device.is_null() {
            let item = &*device;
            let name = ansi(CStr::from_ptr(item.name));
            let physical_ethernet = interface(&name).is_some_and(|row| {
                // HardwareInterface is bit 0 in MIB_IF_ROW2 (netioapi.h).
                row.Type == IF_TYPE_ETHERNET_CSMACD && row.InterfaceAndOperStatusFlags._bitfield & 1 != 0
            });
            adapters.push(Adapter {
                name,
                physical_ethernet,
                description: if item.description.is_null() {
                    String::new()
                } else {
                    ansi(CStr::from_ptr(item.description))
                },
            });
            device = item.next;
        }
        (api.freealldevs)(devices);
        Ok(adapters)
    }
}

pub struct Handle {
    api: &'static Api,
    handle: *mut c_void,
}

impl Handle {
    pub fn open(name: &str) -> Result<Self, NpcapError> {
        let api = api()?;
        let name = CString::new(name).map_err(|e| NpcapError::Other(e.to_string()))?;
        let mut errbuf = [0 as c_char; 256];
        unsafe {
            let handle = (api.open)(
                name.as_ptr(),
                65535,
                0x01 | 0x08 | 0x10,
                -1,
                null_mut(),
                errbuf.as_mut_ptr(),
            );
            if handle.is_null() {
                return Err(error(ansi(CStr::from_ptr(errbuf.as_ptr()))));
            }
            let result = Self { api, handle };
            if (api.setmintocopy)(handle, 0) != 0 {
                return Err(NpcapError::ImmediateReceive(api.error_text(handle)));
            }
            Ok(result)
        }
    }

    pub fn set_source_filter(&mut self, source: [u8; 6]) -> Result<(), NpcapError> {
        let expression = CString::new(format!(
            "ether proto 0x88a4 and ether src {:02x}:{:02x}:{:02x}:{:02x}:{:02x}:{:02x}",
            source[0], source[1], source[2], source[3], source[4], source[5]
        ))
        .unwrap();
        self.set_filter(&expression)
    }

    pub(crate) fn enable_ethercat_receive(&mut self) -> Result<HANDLE, NpcapError> {
        self.set_filter(c"ether proto 0x88a4")?;
        let mut errbuf = [0 as c_char; 256];
        unsafe {
            if (self.api.setnonblock)(self.handle, 1, errbuf.as_mut_ptr()) != 0 {
                return Err(NpcapError::ImmediateReceive(
                    ansi(CStr::from_ptr(errbuf.as_ptr())),
                ));
            }
            let event = (self.api.getevent)(self.handle);
            if event.is_null() || event == INVALID_HANDLE_VALUE {
                return Err(NpcapError::ImmediateReceive(self.api.error_text(self.handle)));
            }
            Ok(event)
        }
    }

    fn set_filter(&mut self, expression: &CStr) -> Result<(), NpcapError> {
        let mut program = BpfProgram {
            len: 0,
            insns: null_mut(),
        };
        unsafe {
            if (self.api.compile)(self.handle, &mut program, expression.as_ptr(), 1, u32::MAX) != 0
            {
                return Err(NpcapError::CompileFilter(self.api.error_text(self.handle)));
            }
            let result = (self.api.setfilter)(self.handle, &mut program);
            let failure = if result != 0 {
                Some(NpcapError::SetFilter(self.api.error_text(self.handle)))
            } else {
                None
            };
            (self.api.freecode)(&mut program);
            match failure {
                Some(err) => Err(err),
                None => Ok(()),
            }
        }
    }

    pub fn send(&mut self, frame: &[u8]) -> Result<(), NpcapError> {
        let len = c_int::try_from(frame.len()).map_err(|e| NpcapError::Other(e.to_string()))?;
        unsafe {
            if (self.api.sendpacket)(self.handle, frame.as_ptr(), len) != 0 {
                Err(self.api.handle_error(self.handle))
            } else {
                Ok(())
            }
        }
    }

    pub fn next_packet(&mut self) -> Result<Option<&[u8]>, NpcapError> {
        let mut header = null();
        let mut data = null();
        unsafe {
            match (self.api.next_ex)(self.handle, &mut header, &mut data) {
                0 => Ok(None),
                1 => Ok(Some(std::slice::from_raw_parts(
                    data,
                    (*header).caplen as usize,
                ))),
                _ => Err(self.api.handle_error(self.handle)),
            }
        }
    }
}

impl Drop for Handle {
    fn drop(&mut self) {
        unsafe { (self.api.close)(self.handle) }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::hash::{BuildHasher, Hasher};
    use std::time::{Duration, Instant};

    #[test]
    #[ignore]
    fn hardware_brd() {
        let adapter =
            std::env::var("BENCHCAT_TEST_ADAPTER").expect("BENCHCAT_TEST_ADAPTER is required");
        let random = std::collections::hash_map::RandomState::new()
            .build_hasher()
            .finish()
            .to_le_bytes();
        let source = [0x02, random[0], random[1], random[2], random[3], random[4]];
        let mut handle = Handle::open(&adapter).unwrap();
        handle.set_source_filter(source).unwrap();
        let mut request = vec![0xff; 6];
        request.extend_from_slice(&source);
        request.extend_from_slice(&[
            0x88, 0xa4, 0x0e, 0x10, 0x07, 0x10, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0,
        ]);
        request.resize(60, 0);
        let start = Instant::now();
        handle.send(&request).unwrap();
        while start.elapsed() < Duration::from_millis(60) {
            if let Some(packet) = handle.next_packet().unwrap() {
                if packet.len() >= 30 && packet[6..12] == source && packet != request {
                    let elapsed = start.elapsed();
                    let wkc = u16::from_le_bytes([packet[28], packet[29]]);
                    println!("WKC={wkc}, round trip={elapsed:?}");
                    assert_eq!(wkc, 3);
                    return;
                }
            }
        }
        panic!("no response within 60 ms");
    }
}
