use serde::{Deserialize, Serialize};
use windows::core::{w, Interface, GUID, PWSTR};
use windows::Win32::{
    Foundation::{S_FALSE, S_OK},
    NetworkManagement::NetManagement::*,
    System::Com::*,
};

const NET_CFG: GUID = GUID::from_u128(0x5b035261_40f9_11d1_aaec_00805fc1270e);
const NET_CLASS: GUID = GUID::from_u128(0x4d36e972_e325_11ce_bfc1_08002be10318);
const READ: &str = "无法读取网卡协议";
const WRITE: &str = "无法更改网卡协议";
const COMPONENTS: [&str; 6] = [
    "ms_tcpip", "ms_tcpip6", "ms_lldp", "ms_lltdio", "ms_rspndr", "vmware_bridge",
];

#[derive(Debug, Serialize, Deserialize, PartialEq, Clone)]
pub struct Binding {
    pub component: String,
    pub token: String,
    pub enabled: bool,
}

fn selected(id: &str) -> bool {
    COMPONENTS.iter().any(|item| item.eq_ignore_ascii_case(id))
}

fn text(raw: PWSTR) -> Result<String, String> {
    if raw.is_null() { return Err(READ.into()) }
    unsafe {
        let result = raw.to_string();
        CoTaskMemFree(Some(raw.0.cast()));
        result.map_err(|_| READ.into())
    }
}

type Path = (Binding, INetCfgBindingPath);

unsafe fn enumerate(cfg: &INetCfg, guid: &str) -> Result<Vec<Path>, String> {
    let mut adapters = None;
    cfg.EnumComponents(&NET_CLASS, Some(&mut adapters)).map_err(|_| READ)?;
    let adapters = adapters.ok_or(READ)?;
    let bindings: INetCfgComponentBindings = loop {
        let mut item = [None];
        adapters.Next(&mut item, None).map_err(|_| READ)?;
        let component = item[0].take().ok_or("找不到网卡，请重新连接")?;
        let mut id = GUID::zeroed();
        component.GetInstanceGuid(Some(&mut id)).map_err(|_| READ)?;
        if format!("{{{id:?}}}") == guid {
            break component.cast().map_err(|_| READ)?;
        }
    };
    let mut paths = None;
    bindings.EnumBindingPaths(EBP_ABOVE.0 as u32, Some(&mut paths)).map_err(|_| READ)?;
    let paths = paths.ok_or(READ)?;
    let mut result = Vec::new();
    loop {
        let mut item = [None];
        paths.Next(&mut item, None).map_err(|_| READ)?;
        let Some(path) = item[0].take() else { break };
        let mut owner = None;
        path.GetOwner(Some(&mut owner)).map_err(|_| READ)?;
        let mut id = PWSTR::null();
        owner.ok_or(READ)?.GetId(Some(&mut id)).map_err(|_| READ)?;
        let component = text(id)?.to_ascii_lowercase();
        if !selected(&component) { continue }
        let mut token = PWSTR::null();
        path.GetPathToken(Some(&mut token)).map_err(|_| READ)?;
        let token = text(token)?;
        // windows-rs converts both S_OK and S_FALSE to Ok(()).
        let enabled = match (path.vtable().IsEnabled)(path.as_raw()) {
            S_OK => true,
            S_FALSE => false,
            _ => return Err(READ.into()),
        };
        result.push((Binding { component, token, enabled }, path));
    }
    Ok(result)
}

fn configure<T>(guid: &str, write: bool, action: impl FnOnce(&INetCfg, Vec<Path>) -> Result<T, String>) -> Result<T, String> {
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED).ok().map_err(|_| READ)?;
        let result = (|| {
            let cfg: INetCfg = CoCreateInstance(&NET_CFG, None, CLSCTX_INPROC_SERVER).map_err(|_| READ)?;
            let lock = if write {
                let lock: INetCfgLock = cfg.cast().map_err(|_| WRITE)?;
                let hr = (lock.vtable().AcquireWriteLock)(lock.as_raw(), 5000, w!("BenchCAT"), std::ptr::null_mut());
                match hr {
                    S_OK => Some(lock),
                    S_FALSE => return Err("其他程序正在更改网卡设置".into()),
                    _ => return Err(WRITE.into()),
                }
            } else { None };
            let result = if cfg.Initialize(None).is_ok() {
                let result = enumerate(&cfg, guid).and_then(|paths| action(&cfg, paths));
                let cleanup = cfg.Uninitialize();
                cleanup.map_err(|_| READ.to_owned()).and(result)
            } else { Err(READ.into()) };
            if let Some(lock) = lock { lock.ReleaseWriteLock().map_err(|_| WRITE)?; }
            result
        })();
        CoUninitialize();
        result
    }
}

pub fn enabled(guid: &str) -> Result<bool, String> {
    configure(guid, false, |_, paths| Ok(paths.iter().any(|(item, _)| item.enabled)))
}

pub fn change(guid: &str, restore: Option<&[Binding]>, prepare: impl FnOnce(Vec<Binding>) -> Result<(), String>) -> Result<(), String> {
    configure(guid, true, |cfg, paths| {
        if let Some(original) = restore {
            if !original.iter().all(|item| paths.iter().any(|(now, _)| now.token == item.token && now.component == item.component)) {
                return Err("网卡协议已变化，请检查网卡设置".into());
            }
        } else {
            prepare(paths.iter().filter(|(item, _)| item.enabled).map(|(item, _)| item.clone()).collect())?;
        }
        let mut changed = false;
        for (item, path) in paths {
            let target = match restore {
                Some(original) => {
                    if !original.iter().any(|old| old.enabled && old.token == item.token && old.component == item.component) { continue }
                    true
                }
                None => false,
            };
            if item.enabled == target { continue }
            unsafe { path.Enable(target) }.map_err(|_| WRITE)?;
            changed = true;
        }
        if changed {
            match unsafe { (cfg.vtable().Apply)(cfg.as_raw()) } {
                S_OK => (),
                NETCFG_S_REBOOT => return Err("网卡设置需要重启电脑才能生效".into()),
                _ => return Err(WRITE.into()),
            }
        }
        Ok(())
    })?;
    // Reopen the configuration so the check observes committed state.
    configure(guid, false, |_, paths| {
        let matches = match restore {
            Some(original) => original.iter().all(|item| paths.iter().any(|(now, _)| item == now)),
            None => paths.iter().all(|(item, _)| !item.enabled),
        };
        if matches { Ok(()) } else { Err("网卡协议设置未生效".into()) }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_listed_components() {
        assert!(selected("MS_TCPIP6") && selected("vmware_bridge"));
        for name in ["ms_tcpip2", "ms_msclient", "ms_server", "INSECURE_NPCAP", "tcrtefilter", "ms_pacer"] {
            assert!(!selected(name));
        }
    }
}
