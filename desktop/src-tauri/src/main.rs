#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager, State};

const COMMAND_REGISTRY: &str =
    include_str!("../../../src/ethercat_debug_tool/protocol/commands.json");
type PendingResult = Result<Value, Value>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Lifecycle {
    Starting,
    Ready,
    Busy,
    Stalled,
    Stopping,
    Exited,
}
impl Lifecycle {
    fn label(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Ready => "ready",
            Self::Busy => "busy",
            Self::Stalled => "stalled",
            Self::Stopping => "stopping",
            Self::Exited => "exited",
        }
    }
}

#[derive(Deserialize)]
struct Registry {
    protocol_version: u64,
    limits: Limits,
    commands: HashMap<String, CommandSpec>,
}
#[derive(Deserialize)]
struct Limits {
    max_frame_bytes: usize,
}
#[derive(Deserialize)]
struct CommandSpec {
    timeout_ms: u64,
    mutating: bool,
}

fn append_log(path: &Path, line: &str) {
    if path.metadata().is_ok_and(|m| m.len() >= 1_048_576) {
        let backup = path.with_file_name("python-bridge.log.1");
        let _ = fs::remove_file(&backup);
        let _ = fs::rename(path, backup);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
    }
}

fn bridge_error(code: &str, message: String, method: Option<&str>, unknown: bool) -> Value {
    json!({"code":code,"message":message,"category":"transport","recoverable":false,
        "session_invalidated":true,"operation_result":if unknown {"unknown"} else {"failed"},"method":method})
}

fn validate_bridge_ready(payload: &Value, protocol_version: u64) -> Result<(), String> {
    if payload.pointer("/data/protocol_version").and_then(Value::as_u64) != Some(protocol_version) {
        return Err("通信核心就绪消息与宿主协议不匹配".into());
    }
    Ok(())
}

fn wait_bridge_ready(receiver: &mpsc::Receiver<Result<(), String>>, deadline: Instant) -> Result<(), String> {
    receiver.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|error| format!("通信核心未完成就绪握手：{error}"))?
}

fn snapshot_with_generation(
    snapshot: &Value,
    session_id: u64,
    generation: u64,
) -> Result<Value, Value> {
    let mut snapshot = snapshot.as_object().cloned().ok_or_else(|| {
        bridge_error(
            "PROTOCOL",
            "桥接响应缺少完整 Master 快照".into(),
            None,
            false,
        )
    })?;
    let snapshot_session = snapshot
        .get("session_id")
        .and_then(Value::as_u64)
        .ok_or_else(|| {
            bridge_error(
                "PROTOCOL",
                "Master 快照缺少有效 session_id".into(),
                None,
                false,
            )
        })?;
    if snapshot_session != session_id {
        return Err(bridge_error(
            "PROTOCOL",
            "响应 session_id 与 Master 快照不一致".into(),
            None,
            false,
        ));
    }
    if snapshot.get("revision").and_then(Value::as_u64).is_none() {
        return Err(bridge_error(
            "PROTOCOL",
            "Master 快照缺少有效 revision".into(),
            None,
            false,
        ));
    }
    let complete = snapshot.get("phase").is_some_and(Value::is_string)
        && snapshot
            .get("adapter")
            .is_some_and(|value| value.is_null() || value.is_string())
        && snapshot.get("connected").is_some_and(Value::is_boolean)
        && snapshot.get("cycle_running").is_some_and(Value::is_boolean)
        && snapshot.get("slaves").is_some_and(Value::is_array)
        && snapshot
            .get("last_error")
            .is_some_and(|value| value.is_null() || value.is_string());
    if !complete {
        return Err(bridge_error(
            "PROTOCOL",
            "Master 快照字段不完整或类型无效".into(),
            None,
            false,
        ));
    }
    snapshot.insert("host_generation".into(), json!(generation));
    Ok(Value::Object(snapshot))
}

fn decode_bridge_response(message: &Value, generation: u64) -> PendingResult {
    if message.get("ok").and_then(Value::as_bool) == Some(true) {
        let session_id = message
            .get("session_id")
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                bridge_error(
                    "PROTOCOL",
                    "桥接响应缺少有效 session_id".into(),
                    None,
                    false,
                )
            })?;
        let snapshot = snapshot_with_generation(
            message.get("snapshot").unwrap_or(&Value::Null),
            session_id,
            generation,
        )?;
        Ok(json!({
            "result": message.get("result").cloned().unwrap_or(Value::Null),
            "host_generation": generation,
            "session_id": session_id,
            "snapshot": snapshot,
        }))
    } else {
        let mut error = message
            .get("error")
            .cloned()
            .unwrap_or_else(|| bridge_error("PROTOCOL", "未知桥接错误".into(), None, false));
        if let Some(object) = error.as_object_mut() {
            object.insert("host_generation".into(), json!(generation));
            if let Some(session_id) = object.get("session_id").and_then(Value::as_u64) {
                match snapshot_with_generation(
                    object.get("snapshot").unwrap_or(&Value::Null),
                    session_id,
                    generation,
                ) {
                    Ok(snapshot) => {
                        object.insert("snapshot".into(), snapshot);
                    }
                    Err(protocol_error) => return Err(protocol_error),
                }
            }
        }
        Err(error)
    }
}

#[derive(Clone, Debug)]
struct BridgeFault {
    generation: u64,
    reason: String,
}

fn generation_is_current(current: &AtomicU64, observed: u64) -> bool {
    current.load(Ordering::Acquire) == observed
}

fn activate_next_generation(next: &AtomicU64, current: &AtomicU64) -> u64 {
    let generation = next.fetch_add(1, Ordering::AcqRel);
    current.store(generation, Ordering::Release);
    generation
}

#[cfg(windows)]
struct SingleInstanceGuard(usize);

#[cfg(windows)]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0 as _);
        }
    }
}

#[cfg(windows)]
fn acquire_single_instance() -> Result<Option<SingleInstanceGuard>, String> {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;

    let name: Vec<u16> = "Local\\BenchCAT.com.benchcat.app"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe { CreateMutexW(std::ptr::null(), 0, name.as_ptr()) };
    if handle.is_null() {
        return Err(format!(
            "无法创建单实例互斥锁：{}",
            std::io::Error::last_os_error()
        ));
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        unsafe { CloseHandle(handle) };
        return Ok(None);
    }
    Ok(Some(SingleInstanceGuard(handle as usize)))
}

#[cfg(windows)]
fn bring_existing_instance_to_front() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, IsIconic, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    let title: Vec<u16> = "BenchCAT"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let window = unsafe { FindWindowW(std::ptr::null(), title.as_ptr()) };
    if window.is_null() {
        return false;
    }
    if unsafe { IsIconic(window) } != 0 {
        unsafe { ShowWindow(window, SW_RESTORE) };
    }
    unsafe { SetForegroundWindow(window) };
    true
}

#[cfg(not(windows))]
fn bring_existing_instance_to_front() -> bool {
    false
}

#[cfg(not(windows))]
struct SingleInstanceGuard;

#[cfg(not(windows))]
fn acquire_single_instance() -> Result<Option<SingleInstanceGuard>, String> {
    Ok(Some(SingleInstanceGuard))
}

fn acquire_single_instance_or_activate(
    path: Option<&str>,
) -> Result<Option<SingleInstanceGuard>, String> {
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        match acquire_single_instance()? {
            Some(guard) => return Ok(Some(guard)),
            None if path.map_or_else(bring_existing_instance_to_front, forward_eeprom_request) => {
                return Ok(None)
            }
            None if Instant::now() >= deadline => {
                return Err(if path.is_some() {
                    "无法将 XML 交给已运行的 BenchCAT，请关闭旧窗口后重试".into()
                } else {
                    "旧实例仍在退出且未能释放单实例锁，请稍后重试".into()
                })
            }
            None => std::thread::sleep(Duration::from_millis(100)),
        }
    }
}

fn eeprom_launch_path(args: &[String]) -> Result<Option<String>, String> {
    let Some(index) = args.iter().position(|arg| arg == "--quick-flash") else {
        return Ok(None);
    };
    let path = args
        .get(index + 1)
        .filter(|path| !path.is_empty())
        .ok_or("请为快速烧录指定一个 XML 文件")?;
    if !Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("xml"))
    {
        return Err("快速烧录入口只接受 XML 文件".into());
    }
    // Resolving a launch path does not read or parse the XML before showing the UI.
    let absolute =
        std::path::absolute(path).map_err(|error| format!("无法解析 XML 路径：{error}"))?;
    Ok(Some(absolute.to_string_lossy().into_owned()))
}

#[cfg(windows)]
fn eeprom_open_pipe_name() -> String {
    use windows_sys::Win32::System::RemoteDesktop::ProcessIdToSessionId;
    let mut session = 0;
    unsafe { ProcessIdToSessionId(std::process::id(), &mut session) };
    format!(r"\\.\pipe\BenchCAT.com.benchcat.app.eeprom.{session}")
}

#[cfg(windows)]
fn forward_eeprom_request(path: &str) -> bool {
    let Ok(mut pipe) = OpenOptions::new().write(true).open(eeprom_open_pipe_name()) else {
        return false;
    };
    let Ok(frame) = encode_frame(&json!({ "path": path }), 131_072) else {
        return false;
    };
    if write_encoded_frame(&mut pipe, &frame).is_err() {
        return false;
    }
    bring_existing_instance_to_front();
    true
}

#[cfg(not(windows))]
fn forward_eeprom_request(_path: &str) -> bool {
    false
}

#[derive(Default)]
struct EepromOpenRequests(Mutex<Vec<String>>);

#[tauri::command]
fn take_eeprom_open_requests(state: State<'_, EepromOpenRequests>) -> Vec<String> {
    std::mem::take(&mut *state.0.lock().unwrap())
}

#[tauri::command]
async fn network_isolation_status(
    adapter: String,
) -> Result<benchcat_nethelper::Status, String> {
    tauri::async_runtime::spawn_blocking(move || benchcat_nethelper::status(&adapter))
        .await
        .map_err(|error| format!("网卡状态查询失败（{error}）"))?
}

#[tauri::command]
async fn authorize_network_isolation(
    app: tauri::AppHandle,
    adapter: String,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let guid = benchcat_nethelper::adapter_guid(&adapter)
            .ok_or_else(|| "无法识别网卡".to_string())?;
        let sid = benchcat_nethelper::user_sid()?;
        let executable = network_helper_path(&app)?;
        run_network_helper_as_admin(&executable, &format!("authorize {guid} {sid}"))
    })
    .await
    .map_err(|error| format!("网卡授权失败（{error}）"))?
}

fn network_helper_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    {
        let _ = app;
        Ok(PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../nethelper/target/release/benchcat-nethelper.exe"))
    }
    #[cfg(not(debug_assertions))]
    {
        app.path()
            .resolve("bridge/benchcat-nethelper.exe", tauri::path::BaseDirectory::Resource)
            .map_err(|error| format!("找不到网卡隔离服务的程序：{error}"))
    }
}

#[cfg(windows)]
fn run_network_helper_as_admin(executable: &Path, arguments: &str) -> Result<bool, String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_CANCELLED};
    use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE};
    use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};

    let verb: Vec<u16> = "runas".encode_utf16().chain(Some(0)).collect();
    let file: Vec<u16> = executable.as_os_str().encode_wide().chain(Some(0)).collect();
    let params: Vec<u16> = arguments.encode_utf16().chain(Some(0)).collect();
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.lpParameters = params.as_ptr();
    info.nShow = 0;
    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        let error = unsafe { GetLastError() };
        if error == ERROR_CANCELLED {
            return Ok(false);
        }
        return Err(format!("无法启动网卡隔离服务的安装（错误码 {error}）"));
    }
    if info.hProcess.is_null() {
        return Err("无法等待网卡隔离授权完成".into());
    }
    let waited = unsafe { WaitForSingleObject(info.hProcess, INFINITE) };
    let mut exit_code = 1;
    let queried = unsafe { GetExitCodeProcess(info.hProcess, &mut exit_code) };
    unsafe { CloseHandle(info.hProcess) };
    if waited != 0 || queried == 0 || exit_code != 0 {
        if waited == 0 && queried != 0 && exit_code == 1 {
            return Err("网卡隔离服务未完成授权，请检查服务状态".into());
        }
        return Err(format!(
            "网卡隔离授权失败（等待结果 {waited}，查询结果 {queried}，退出码 {exit_code}）"
        ));
    }
    Ok(true)
}

#[cfg(not(windows))]
fn run_network_helper_as_admin(_executable: &Path, _arguments: &str) -> Result<bool, String> {
    Err("网卡助手仅支持 Windows".into())
}

#[cfg(windows)]
fn create_eeprom_open_pipe() -> Result<File, String> {
    use std::os::windows::io::FromRawHandle;
    let handle = create_pipe(&eeprom_open_pipe_name(), PipeDirection::HostReads)?;
    Ok(unsafe { File::from_raw_handle(handle as _) })
}

#[cfg(windows)]
fn listen_eeprom_open_requests(mut pipe: File, app: tauri::AppHandle) {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_PIPE_CONNECTED};
    use windows_sys::Win32::System::Pipes::{ConnectNamedPipe, DisconnectNamedPipe};
    std::thread::spawn(move || loop {
        let handle = pipe.as_raw_handle() as _;
        let connected = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) };
        if connected == 0 && unsafe { GetLastError() } != ERROR_PIPE_CONNECTED {
            break;
        }
        let request = read_frame(&mut pipe, 131_072);
        unsafe { DisconnectNamedPipe(handle) };
        if let Ok(request) = request {
            if let Some(path) = request.get("path").and_then(Value::as_str) {
                if let Ok(Some(path)) = eeprom_launch_path(&["--quick-flash".into(), path.into()]) {
                    app.state::<EepromOpenRequests>()
                        .0
                        .lock()
                        .unwrap()
                        .push(path);
                    // The queued request survives until React has subscribed to the event.
                    let _ = app.emit("eeprom-open-request", ());
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.unminimize();
                        let _ = window.set_focus();
                    }
                }
            }
        }
    });
}

#[cfg(windows)]
fn show_startup_error(message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

    let title: Vec<u16> = "BenchCAT"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let message: Vec<u16> = message.encode_utf16().chain(std::iter::once(0)).collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        )
    };
}

#[cfg(not(windows))]
fn show_startup_error(message: &str) {
    eprintln!("{message}");
}

// Resolve the original manuals in both development and installed applications.
fn bundled_manual_directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    {
        let _ = app;
        Ok(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/manuals"))
    }
    #[cfg(not(debug_assertions))]
    {
        app.path()
            .resolve("manuals", tauri::path::BaseDirectory::Resource)
            .map_err(|error| format!("无法定位离线手册：{error}"))
    }
}

// Return allowlisted PDF bytes without serializing large files into JSON or using the bridge.
#[tauri::command]
async fn read_register_manual(
    app: tauri::AppHandle,
    filename: String,
) -> Result<tauri::ipc::Response, String> {
    if !matches!(
        filename.as_str(),
        "beckhoff_esc_register_en.pdf"
            | "beckhoff_et1100_datasheet_en.pdf"
            | "microchip_lan9252_register_zh.pdf"
            | "microchip_lan9252_register_en.pdf"
            | "microchip_lan9253_register_en.pdf"
    ) {
        return Err("未知的寄存器手册".into());
    }
    let path = bundled_manual_directory(&app)?.join(filename);
    let bytes = tauri::async_runtime::spawn_blocking(move || fs::read(path))
        .await
        .map_err(|error| format!("无法读取离线手册：{error}"))?
        .map_err(|error| format!("无法读取离线手册，请重新安装完整应用：{error}"))?;
    Ok(tauri::ipc::Response::new(bytes))
}

fn bridge_process_command(_app: &tauri::AppHandle) -> Result<Command, String> {
    if let Some(executable) = std::env::var_os("BENCHCAT_BRIDGE_EXECUTABLE") {
        let executable = PathBuf::from(executable);
        if !executable.is_file() {
            return Err(format!("指定的通信核心不存在：{}", executable.display()));
        }
        return Ok(Command::new(executable));
    }

    #[cfg(debug_assertions)]
    {
        let python = std::env::var("BENCHCAT_PYTHON").unwrap_or_else(|_| "python".into());
        let mut command = Command::new(python);
        let mut paths = vec![PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src")];
        if let Some(existing) = std::env::var_os("PYTHONPATH") {
            paths.extend(std::env::split_paths(&existing));
        }
        let python_path = std::env::join_paths(paths).map_err(|error| error.to_string())?;
        command
            .env("PYTHONPATH", python_path)
            .args(["-u", "-m", "ethercat_debug_tool.bridge"]);
        return Ok(command);
    }

    #[cfg(not(debug_assertions))]
    {
        let executable = _app
            .path()
            .resolve(
                "bridge/benchcat-bridge.exe",
                tauri::path::BaseDirectory::Resource,
            )
            .map_err(|error| format!("无法定位随包通信核心：{error}"))?;
        if !executable.is_file() {
            return Err(format!(
                "安装不完整：缺少通信核心 {}。请重新安装完整安装包",
                executable.display()
            ));
        }
        Ok(Command::new(executable))
    }
}

fn terminate_and_reap(child: &Arc<Mutex<Child>>) {
    if let Ok(mut process) = child.lock() {
        if process.try_wait().ok().flatten().is_none() {
            let _ = process.kill();
        }
        let _ = process.wait();
    }
}

#[cfg(windows)]
struct JobHandle(usize);

#[cfg(windows)]
impl Drop for JobHandle {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0 as _);
        }
    }
}

#[cfg(windows)]
fn assign_kill_on_close_job(child: &Child) -> Result<JobHandle, String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
    if job.is_null() {
        return Err(format!(
            "无法创建桥接进程 Job Object：{}",
            std::io::Error::last_os_error()
        ));
    }
    let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    let configured = unsafe {
        SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    };
    let assigned = configured != 0
        && unsafe { AssignProcessToJobObject(job, child.as_raw_handle() as _) } != 0;
    if !assigned {
        let error = std::io::Error::last_os_error();
        unsafe { CloseHandle(job) };
        return Err(format!("无法监管 Python 桥接子进程：{error}"));
    }
    Ok(JobHandle(job as usize))
}

#[cfg(any(test, windows))]
fn read_frame(reader: &mut File, max: usize) -> std::io::Result<Value> {
    let mut raw = [0_u8; 4];
    reader.read_exact(&mut raw)?;
    let size = u32::from_le_bytes(raw) as usize;
    if size > max {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "bridge frame too large",
        ));
    }
    let mut payload = vec![0; size];
    reader.read_exact(&mut payload)?;
    serde_json::from_slice(&payload).map_err(std::io::Error::other)
}

fn encode_frame(value: &Value, max: usize) -> std::io::Result<Vec<u8>> {
    let payload = serde_json::to_vec(value).map_err(std::io::Error::other)?;
    if payload.len() > max {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "bridge frame too large",
        ));
    }
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    frame.extend_from_slice(&payload);
    Ok(frame)
}

fn write_encoded_frame(writer: &mut File, frame: &[u8]) -> std::io::Result<()> {
    writer.write_all(frame)?;
    writer.flush()
}

#[cfg(test)]
fn write_frame(writer: &mut File, value: &Value, max: usize) -> std::io::Result<()> {
    write_encoded_frame(writer, &encode_frame(value, max)?)
}

struct IncrementalFrameReader {
    buffer: Vec<u8>,
    frames: VecDeque<Value>,
    max: usize,
}

impl IncrementalFrameReader {
    fn new(max: usize) -> Self {
        Self {
            buffer: Vec::new(),
            frames: VecDeque::new(),
            max,
        }
    }

    fn feed(&mut self, bytes: &[u8]) -> std::io::Result<()> {
        self.buffer.extend_from_slice(bytes);
        loop {
            if self.buffer.len() < 4 {
                return Ok(());
            }
            let size = u32::from_le_bytes(self.buffer[..4].try_into().unwrap()) as usize;
            if size > self.max {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "bridge frame too large",
                ));
            }
            let frame_size = 4 + size;
            if self.buffer.len() < frame_size {
                return Ok(());
            }
            let value = serde_json::from_slice(&self.buffer[4..frame_size])
                .map_err(std::io::Error::other)?;
            self.buffer.drain(..frame_size);
            self.frames.push_back(value);
        }
    }

    fn read_next(&mut self, reader: &mut File) -> std::io::Result<Value> {
        if let Some(frame) = self.frames.pop_front() {
            return Ok(frame);
        }
        let mut chunk = [0_u8; 65_536];
        loop {
            let count = match reader.read(&mut chunk) {
                Ok(0) if !self.buffer.is_empty() => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        "bridge closed with a truncated frame",
                    ));
                }
                Ok(0) => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        "bridge pipe closed while reading a frame",
                    ));
                }
                Ok(count) => count,
                Err(error) if !self.buffer.is_empty() => {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::UnexpectedEof,
                        format!("bridge closed with a truncated frame: {error}"),
                    ));
                }
                Err(error) => return Err(error),
            };
            self.feed(&chunk[..count])?;
            if let Some(frame) = self.frames.pop_front() {
                return Ok(frame);
            }
        }
    }
}

fn spawn_log_reader<R: Read + Send + 'static>(
    source: R,
    label: &'static str,
    tail: Arc<Mutex<VecDeque<String>>>,
    path: Option<PathBuf>,
    app: tauri::AppHandle,
    generation: u64,
    generation_gate: Arc<AtomicU64>,
) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(source);
        let mut bytes = Vec::new();
        // A line that is not valid UTF-8 is logged lossily instead of ending the reader.
        while reader.read_until(b'\n', &mut bytes).is_ok_and(|read| read > 0) {
            let line = String::from_utf8_lossy(&bytes).trim_end_matches(['\r', '\n']).to_string();
            bytes.clear();
            if label == "stderr" {
                if let Ok(mut lines) = tail.lock() {
                    if lines.len() == 40 {
                        lines.pop_front();
                    }
                    lines.push_back(line.clone());
                }
            }
            if let Some(path) = &path {
                append_log(path, &format!("{label}: {line}"));
            }
            if generation_is_current(&generation_gate, generation) {
                let _ = app.emit("bridge-log", format!("{label}: {line}"));
            }
        }
    });
}

#[cfg(windows)]
#[derive(Clone, Copy)]
enum PipeDirection {
    HostWrites,
    HostReads,
}

#[cfg(windows)]
fn create_pipe(
    name: &str,
    direction: PipeDirection,
) -> Result<windows_sys::Win32::Foundation::HANDLE, String> {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_INBOUND, PIPE_ACCESS_OUTBOUND,
    };
    use windows_sys::Win32::System::Pipes::{
        CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE, PIPE_WAIT,
    };
    let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
    let handle = unsafe {
        CreateNamedPipeW(
            wide.as_ptr(),
            match direction {
                PipeDirection::HostWrites => PIPE_ACCESS_OUTBOUND,
                PipeDirection::HostReads => PIPE_ACCESS_INBOUND,
            } | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            1,
            65_536,
            65_536,
            0,
            std::ptr::null(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        Err(format!(
            "无法创建桥接 Named Pipe：{}",
            std::io::Error::last_os_error()
        ))
    } else {
        Ok(handle)
    }
}

enum WriterCommand {
    Frame(Vec<u8>),
    Stop,
}

struct PendingRequest {
    sender: mpsc::SyncSender<PendingResult>,
    method: String,
    mutating: bool,
}

struct Bridge {
    generation: u64,
    child: Arc<Mutex<Child>>,
    request_tx: mpsc::SyncSender<WriterCommand>,
    pending: Arc<Mutex<HashMap<u64, PendingRequest>>>,
    lifecycle: Arc<Mutex<Lifecycle>>,
    last_request: Arc<Mutex<Option<(u64, String, bool)>>>,
    registry: Registry,
    next_id: AtomicU64,
    #[cfg(windows)]
    _job: JobHandle,
}

impl Bridge {
    // Start the isolated communication core and connect its IPC channels.
    fn spawn(
        app: tauri::AppHandle,
        generation: u64,
        fault_tx: mpsc::Sender<BridgeFault>,
        generation_gate: Arc<AtomicU64>,
    ) -> Result<Arc<Self>, String> {
        let registry: Registry =
            serde_json::from_str(COMMAND_REGISTRY).map_err(|e| format!("命令注册表无效：{e}"))?;
        #[cfg(not(windows))]
        {
            let _ = app;
            Err("Named Pipe transport requires Windows".into())
        }
        #[cfg(windows)]
        {
            use std::os::windows::io::FromRawHandle;
            use windows_sys::Win32::Foundation::{
                CloseHandle, GetLastError, ERROR_PIPE_CONNECTED, HANDLE,
            };
            use windows_sys::Win32::System::Pipes::ConnectNamedPipe;
            let nonce = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            let request_pipe_name = format!(
                r"\\.\pipe\benchcat-request-{}-{nonce}",
                std::process::id()
            );
            let response_pipe_name = format!(
                r"\\.\pipe\benchcat-response-{}-{nonce}",
                std::process::id()
            );
            let mut command = bridge_process_command(&app)?;
            // The log reader expects UTF-8; the console code page would garble Chinese messages.
            command.env("PYTHONIOENCODING", "utf-8");
            let request_handle = create_pipe(&request_pipe_name, PipeDirection::HostWrites)?;
            let response_handle = match create_pipe(&response_pipe_name, PipeDirection::HostReads) {
                Ok(handle) => handle,
                Err(error) => {
                    unsafe { CloseHandle(request_handle) };
                    return Err(error);
                }
            };
            command
                .env("BENCHCAT_REQUEST_PIPE", &request_pipe_name)
                .env("BENCHCAT_RESPONSE_PIPE", &response_pipe_name)
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped());
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::{
                ABOVE_NORMAL_PRIORITY_CLASS, CREATE_NO_WINDOW,
            };
            // Favor the communication core under CPU load without using real-time priority.
            command.creation_flags(CREATE_NO_WINDOW | ABOVE_NORMAL_PRIORITY_CLASS);
            let mut child = match command.spawn() {
                Ok(child) => child,
                Err(error) => {
                    unsafe {
                        CloseHandle(request_handle);
                        CloseHandle(response_handle);
                    }
                    return Err(format!("无法启动 Python EtherCAT 桥接进程：{error}"));
                }
            };
            let job = match assign_kill_on_close_job(&child) {
                Ok(job) => job,
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    unsafe {
                        CloseHandle(request_handle);
                        CloseHandle(response_handle);
                    }
                    return Err(error);
                }
            };
            let Some(stdout) = child.stdout.take() else {
                let _ = child.kill();
                let _ = child.wait();
                unsafe {
                    CloseHandle(request_handle);
                    CloseHandle(response_handle);
                }
                return Err("无法读取桥接 stdout 日志".into());
            };
            let Some(mut stderr) = child.stderr.take() else {
                let _ = child.kill();
                let _ = child.wait();
                unsafe {
                    CloseHandle(request_handle);
                    CloseHandle(response_handle);
                }
                return Err("无法读取桥接 stderr 日志".into());
            };
            let (connect_tx, connect_rx) = mpsc::sync_channel(2);
            for raw_handle in [request_handle as usize, response_handle as usize] {
                let connect_tx = connect_tx.clone();
                std::thread::spawn(move || {
                    let handle = raw_handle as HANDLE;
                    let connected = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) };
                    let result =
                        connected != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED;
                    let _ = connect_tx.send(result);
                });
            }
            drop(connect_tx);
            let connect_deadline = Instant::now() + Duration::from_secs(10);
            let mut connected_count = 0;
            let mut connect_error = None;
            while connected_count < 2 && Instant::now() < connect_deadline {
                match child.try_wait() {
                    Ok(Some(status)) => {
                        let mut detail = String::new();
                        let _ = stderr.read_to_string(&mut detail);
                        let detail = detail.trim();
                        connect_error = Some(if detail.is_empty() {
                            format!("通信核心在连接 Named Pipe 前已退出（{status}）")
                        } else {
                            format!("通信核心在连接 Named Pipe 前已退出（{status}）：{detail}")
                        });
                        break;
                    }
                    Ok(None) => {}
                    Err(error) => {
                        connect_error = Some(format!("无法检查通信核心启动状态：{error}"));
                        break;
                    }
                }
                let remaining = connect_deadline.saturating_duration_since(Instant::now());
                match connect_rx.recv_timeout(remaining.min(Duration::from_millis(50))) {
                    Ok(true) => connected_count += 1,
                    Ok(false) => {
                        connect_error = Some("通信核心连接 Named Pipe 失败".into());
                        break;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        connect_error = Some("通信核心 Named Pipe 连接线程意外结束".into());
                        break;
                    }
                }
            }
            if connected_count != 2 {
                if child.try_wait().ok().flatten().is_none() {
                    let _ = child.kill();
                }
                let _ = child.wait();
                unsafe {
                    CloseHandle(request_handle);
                    CloseHandle(response_handle);
                }
                return Err(connect_error
                    .unwrap_or_else(|| "通信核心未在 10 秒内连接两条 Named Pipe".into()));
            }
            let request_pipe = unsafe { File::from_raw_handle(request_handle as _) };
            let response_pipe = unsafe { File::from_raw_handle(response_handle as _) };
            let child = Arc::new(Mutex::new(child));
            let pending: Arc<Mutex<HashMap<u64, PendingRequest>>> =
                Arc::new(Mutex::new(HashMap::new()));
            let lifecycle = Arc::new(Mutex::new(Lifecycle::Starting));
            let last_request: Arc<Mutex<Option<(u64, String, bool)>>> = Arc::new(Mutex::new(None));
            let stderr_tail = Arc::new(Mutex::new(VecDeque::<String>::with_capacity(40)));
            let log_path = app.path().app_log_dir().ok().map(|dir| {
                let _ = fs::create_dir_all(&dir);
                dir.join("python-bridge.log")
            });

            let (request_tx, request_rx) = mpsc::sync_channel::<WriterCommand>(64);
            let writer_fault_tx = fault_tx.clone();
            std::thread::spawn(move || {
                let mut writer = request_pipe;
                while let Ok(command) = request_rx.recv() {
                    match command {
                        WriterCommand::Frame(frame) => {
                            if let Err(error) = write_encoded_frame(&mut writer, &frame) {
                                let _ = writer_fault_tx.send(BridgeFault {
                                    generation,
                                    reason: format!("Named Pipe 请求写入失败：{error}"),
                                });
                                break;
                            }
                        }
                        WriterCommand::Stop => break,
                    }
                }
            });

            let rp = Arc::clone(&pending);
            let rl = Arc::clone(&lifecycle);
            let rr = Arc::clone(&last_request);
            let rc = Arc::clone(&child);
            let rt = Arc::clone(&stderr_tail);
            let ra = app.clone();
            let rlog = log_path.clone();
            let max = registry.limits.max_frame_bytes;
            let reader_fault_tx = fault_tx.clone();
            let reader_generation_gate = Arc::clone(&generation_gate);
            let (ready_tx, ready_rx) = mpsc::sync_channel(1);
            let protocol_version = registry.protocol_version;
            std::thread::spawn(move || {
                let mut ready_tx = Some(ready_tx);
                let mut reader = response_pipe;
                let mut frame_reader = IncrementalFrameReader::new(max);
                // Bridge exit or force_terminate closes the sole peer handle and wakes this read.
                let reason = loop {
                    match frame_reader.read_next(&mut reader) {
                        Ok(msg) => match msg.get("type").and_then(Value::as_str) {
                            Some("accepted") => {
                                if let Ok(mut s) = rl.lock() {
                                    *s = Lifecycle::Busy
                                }
                            }
                            Some("response") => {
                                let id = msg.get("id").and_then(Value::as_u64).unwrap_or(0);
                                let (tx, still_busy) = rp
                                    .lock()
                                    .map(|mut p| {
                                        let request = p.remove(&id);
                                        (request, !p.is_empty())
                                    })
                                    .unwrap_or((None, false));
                                if let Some(pending_request) = tx {
                                    let result = decode_bridge_response(&msg, generation);
                                    let protocol_fault = result
                                        .as_ref()
                                        .err()
                                        .filter(|error| {
                                            error.get("code").and_then(Value::as_str)
                                                == Some("PROTOCOL")
                                        })
                                        .and_then(|error| error.get("message"))
                                        .and_then(Value::as_str)
                                        .map(str::to_owned);
                                    let _ = pending_request.sender.send(result);
                                    if let Some(reason) = protocol_fault {
                                        let _ = reader_fault_tx
                                            .send(BridgeFault { generation, reason });
                                    }
                                }
                                if let Ok(mut s) = rl.lock() {
                                    if *s != Lifecycle::Stalled {
                                        *s = if still_busy {
                                            Lifecycle::Busy
                                        } else {
                                            Lifecycle::Ready
                                        }
                                    }
                                }
                            }
                            Some("event") => {
                                let mut payload =
                                    msg.get("payload").cloned().unwrap_or(Value::Null);
                                if let Some(object) = payload.as_object_mut() {
                                    object.insert("host_generation".into(), json!(generation));
                                    if object.get("kind").and_then(Value::as_str)
                                        == Some("bus_snapshot")
                                    {
                                        if let Some(snapshot) =
                                            object.get_mut("data").and_then(Value::as_object_mut)
                                        {
                                            snapshot.insert(
                                                "host_generation".into(),
                                                json!(generation),
                                            );
                                        }
                                    }
                                }
                                let kind = payload.get("kind").and_then(Value::as_str);
                                // Heartbeat is telemetry only. It cannot prove that
                                // the native-call Worker is making progress.
                                if kind == Some("ready") {
                                    if let Err(error) = validate_bridge_ready(&payload, protocol_version) {
                                        break error;
                                    }
                                    if let Ok(mut s) = rl.lock() {
                                        if *s == Lifecycle::Starting {
                                            *s = Lifecycle::Ready
                                        }
                                    }
                                    if let Some(sender) = ready_tx.take() {
                                        let _ = sender.send(Ok(()));
                                    }
                                    // Only the supervisor may announce an admitted core to the UI.
                                    continue;
                                }
                                if kind == Some("worker_stalled") {
                                    if let Ok(mut s) = rl.lock() {
                                        *s = Lifecycle::Stalled
                                    }
                                    let reason = payload
                                        .get("data")
                                        .and_then(|data| data.get("reason"))
                                        .and_then(Value::as_str)
                                        .filter(|value| !value.is_empty())
                                        .unwrap_or("Python Worker 报告不可取消的原生调用超时")
                                        .to_owned();
                                    let _ =
                                        reader_fault_tx.send(BridgeFault { generation, reason });
                                }
                                if generation_is_current(&reader_generation_gate, generation) {
                                    let _ = ra.emit("bridge-event", payload);
                                }
                            }
                            _ if generation_is_current(&reader_generation_gate, generation) => {
                                let _ = ra.emit("bridge-log", msg);
                            }
                            _ => {}
                        },
                        Err(e) => break format!("Named Pipe 读取失败：{e}"),
                    }
                };
                if let Ok(mut s) = rl.lock() {
                    *s = Lifecycle::Exited
                }
                if let Some(sender) = ready_tx.take() {
                    let _ = sender.send(Err(format!("通信核心在就绪前退出：{reason}")));
                }
                let code = rc
                    .lock()
                    .ok()
                    .and_then(|mut c| c.try_wait().ok().flatten())
                    .and_then(|s| s.code());
                let last = rr.lock().ok().and_then(|v| v.clone());
                let tail = rt
                    .lock()
                    .map(|v| v.iter().cloned().collect::<Vec<_>>().join("\n"))
                    .unwrap_or_default();
                let message = code.map_or_else(
                    || format!("Python EtherCAT 通信核心已断开：{reason}"),
                    |c| format!("Python EtherCAT 通信核心已退出（退出码 {c}）"),
                );
                if let Some(path) = &rlog {
                    append_log(path, &format!("BRIDGE EXIT: {message}; last={last:?}"))
                }
                if let Ok(mut p) = rp.lock() {
                    for (_, request) in p.drain() {
                        let _ = request.sender.send(Err(bridge_error(
                            "PROCESS_EXITED",
                            message.clone(),
                            Some(&request.method),
                            request.mutating,
                        )));
                    }
                }
                if generation_is_current(&reader_generation_gate, generation) {
                    let _=ra.emit("bridge-exited",json!({"message":message,"reason":reason,"exit_code":code,"stderr_tail":tail,"log_path":rlog.map(|p|p.display().to_string()),"last_request_id":last.as_ref().map(|v|v.0),"last_method":last.as_ref().map(|v|v.1.clone()),"host_generation":generation}));
                }
                let _ = reader_fault_tx.send(BridgeFault {
                    generation,
                    reason: message,
                });
            });
            spawn_log_reader(
                stdout,
                "stdout",
                Arc::clone(&stderr_tail),
                log_path.clone(),
                app.clone(),
                generation,
                Arc::clone(&generation_gate),
            );
            spawn_log_reader(
                stderr,
                "stderr",
                Arc::clone(&stderr_tail),
                log_path.clone(),
                app.clone(),
                generation,
                Arc::clone(&generation_gate),
            );
            let bridge = Arc::new(Self {
                generation,
                child,
                request_tx,
                pending,
                lifecycle,
                last_request,
                registry,
                next_id: AtomicU64::new(1),
                _job: job,
            });
            // Pipe connection and Python initialization share the existing startup deadline.
            if let Err(error) = wait_bridge_ready(&ready_rx, connect_deadline) {
                bridge.force_terminate(&error);
                return Err(error);
            }
            if bridge.lifecycle.lock().map(|state| *state != Lifecycle::Ready).unwrap_or(true) {
                bridge.force_terminate("通信核心在发布就绪状态前退出");
                return Err("通信核心在发布就绪状态前退出".into());
            }
            Ok(bridge)
        }
    }

    fn request(&self, method: String, params: Value, session_id: Option<u64>) -> PendingResult {
        self.request_with_deadline(method, params, session_id, None, 2_000)
    }

    fn request_with_deadline(
        &self,
        method: String,
        params: Value,
        session_id: Option<u64>,
        timeout_override_ms: Option<u64>,
        host_grace_ms: u64,
    ) -> PendingResult {
        let (registered_timeout_ms, mutating) = self
            .registry
            .commands
            .get(&method)
            .map(|spec| (spec.timeout_ms, spec.mutating))
            .ok_or_else(|| {
                bridge_error(
                    "VALIDATION",
                    format!("未注册命令：{method}"),
                    Some(&method),
                    false,
                )
            })?;
        let timeout_ms = timeout_override_ms.unwrap_or(registered_timeout_ms);
        let created_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        let deadline_at_ms = created_at_ms.saturating_add(timeout_ms);
        let state = self
            .lifecycle
            .lock()
            .map(|v| *v)
            .unwrap_or(Lifecycle::Exited);
        if matches!(
            state,
            Lifecycle::Starting | Lifecycle::Exited | Lifecycle::Stopping | Lifecycle::Stalled
        ) {
            return Err(bridge_error(
                "BRIDGE_UNAVAILABLE",
                format!("通信核心状态：{}", state.label()),
                Some(&method),
                mutating,
            ));
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::sync_channel(1);
        let request = json!({"protocol":self.registry.protocol_version,"type":"request","id":id,"method":method,"params":params,"deadline_ms":timeout_ms,"deadline_at_ms":deadline_at_ms,"session_id":session_id});
        let frame =
            encode_frame(&request, self.registry.limits.max_frame_bytes).map_err(|error| {
                bridge_error(
                    "TRANSPORT_WRITE",
                    format!("无法编码桥接请求：{error}"),
                    Some(&method),
                    mutating,
                )
            })?;
        self.pending
            .lock()
            .map_err(|_| bridge_error("INTERNAL", "请求表损坏".into(), Some(&method), mutating))?
            .insert(
                id,
                PendingRequest {
                    sender: tx,
                    method: method.clone(),
                    mutating,
                },
            );
        if let Ok(mut last) = self.last_request.lock() {
            *last = Some((id, method.clone(), mutating))
        }
        if let Err(error) = self.request_tx.try_send(WriterCommand::Frame(frame)) {
            if let Ok(mut p) = self.pending.lock() {
                p.remove(&id);
            }
            self.force_terminate("桥接请求无法进入发送队列");
            return Err(bridge_error(
                "REQUEST_QUEUE",
                format!("桥接请求无法进入发送队列：{error}"),
                Some(&method),
                mutating,
            ));
        }
        let host_deadline_ms = deadline_at_ms.saturating_add(host_grace_ms);
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        match rx.recv_timeout(Duration::from_millis(
            host_deadline_ms.saturating_sub(now_ms),
        )) {
            Ok(v) => v,
            Err(e) => {
                if let Ok(mut p) = self.pending.lock() {
                    p.remove(&id);
                }
                self.force_terminate(&format!("命令 {method} 超过 Host deadline"));
                Err(bridge_error(
                    "HOST_TIMEOUT",
                    format!("桥接请求超时：{e}"),
                    Some(&method),
                    mutating,
                ))
            }
        }
    }

    fn force_terminate(&self, reason: &str) {
        if let Ok(mut state) = self.lifecycle.lock() {
            if !matches!(*state, Lifecycle::Exited | Lifecycle::Stopping) {
                *state = Lifecycle::Stalled;
            }
        }
        if let Ok(mut pending) = self.pending.lock() {
            for (_, request) in pending.drain() {
                let _ = request.sender.send(Err(bridge_error(
                    "PROCESS_TERMINATED",
                    reason.to_owned(),
                    Some(&request.method),
                    request.mutating,
                )));
            }
        }
        terminate_and_reap(&self.child);
        let _ = self.request_tx.try_send(WriterCommand::Stop);
    }

    fn shutdown(&self) {
        let state = self
            .lifecycle
            .lock()
            .map(|v| *v)
            .unwrap_or(Lifecycle::Exited);
        if !matches!(state, Lifecycle::Exited | Lifecycle::Stalled) {
            let _ = self.request_with_deadline(
                "shutdown".into(),
                Value::Object(Default::default()),
                None,
                Some(5_000),
                0,
            );
        }
        if let Ok(mut s) = self.lifecycle.lock() {
            *s = Lifecycle::Stopping
        }
        for _ in 0..100 {
            if self
                .child
                .lock()
                .ok()
                .and_then(|mut c| c.try_wait().ok().flatten())
                .is_some()
            {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        self.force_terminate("应用退出时通信核心未能安全停止");
    }
}

struct BridgeSupervisor {
    app: tauri::AppHandle,
    current: Mutex<Option<Arc<Bridge>>>,
    next_generation: AtomicU64,
    current_generation: Arc<AtomicU64>,
    fault_tx: mpsc::Sender<BridgeFault>,
    restart_lock: Mutex<()>,
    last_spawn_error: Mutex<Option<String>>,
    stopped: AtomicBool,
}

impl BridgeSupervisor {
    fn new(app: tauri::AppHandle) -> Arc<Self> {
        let (fault_tx, fault_rx) = mpsc::channel();
        // Generation zero means no Python process has been admitted yet.  In
        // particular, constructing the Tauri application never waits for
        // Python, Npcap, or a Named Pipe handshake.
        let current_generation = Arc::new(AtomicU64::new(0));
        let supervisor = Arc::new(Self {
            app,
            current: Mutex::new(None),
            next_generation: AtomicU64::new(1),
            current_generation,
            fault_tx,
            restart_lock: Mutex::new(()),
            last_spawn_error: Mutex::new(None),
            stopped: AtomicBool::new(false),
        });
        let weak: Weak<Self> = Arc::downgrade(&supervisor);
        std::thread::spawn(move || loop {
            let Some(supervisor) = weak.upgrade() else {
                break;
            };
            if supervisor.stopped.load(Ordering::Acquire) {
                break;
            }
            supervisor.ensure_bridge("通信核心后台启动/重试");
            match fault_rx.recv_timeout(Duration::from_secs(2)) {
                Ok(fault) => {
                    supervisor.restart_generation(fault.generation, &fault.reason);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        });
        supervisor
    }

    fn bridge(&self) -> Option<Arc<Bridge>> {
        self.current
            .lock()
            .ok()
            .and_then(|bridge| bridge.as_ref().map(Arc::clone))
    }

    fn readiness(&self) -> Value {
        let generation = self.current_generation.load(Ordering::Acquire);
        if let Some(bridge) = self.bridge().filter(|bridge| bridge.generation == generation) {
            let state = bridge.lifecycle.lock().map(|state| *state).unwrap_or(Lifecycle::Exited);
            let ready = matches!(state, Lifecycle::Ready | Lifecycle::Busy);
            return json!({"state": if ready { "ready" } else { "unavailable" },
                "host_generation": generation,
                "message": if ready { None } else { Some(format!("通信核心状态：{}", state.label())) }});
        }
        let failure = self.last_spawn_error.lock().ok().and_then(|error| error.clone());
        json!({"state": if failure.is_some() { "failed" } else { "starting" },
            "host_generation": generation, "message": failure})
    }

    fn ensure_bridge(&self, reason: &str) {
        if self.stopped.load(Ordering::Acquire) || self.bridge().is_some() {
            return;
        }
        self.spawn_replacement(None, reason);
    }

    fn restart_generation(&self, failed_generation: u64, reason: &str) {
        if self.stopped.load(Ordering::Acquire) {
            return;
        }
        let Some(old) = self.bridge() else {
            return;
        };
        if old.generation != failed_generation {
            return;
        }
        self.spawn_replacement(Some(old), reason);
    }

    fn spawn_replacement(&self, old: Option<Arc<Bridge>>, reason: &str) {
        let Ok(_restart) = self.restart_lock.lock() else {
            return;
        };
        if self.stopped.load(Ordering::Acquire) {
            return;
        }
        let previous_generation = old.as_ref().map(|bridge| bridge.generation);
        if let Some(expected) = previous_generation {
            if self.bridge().as_ref().map(|bridge| bridge.generation) != Some(expected) {
                return;
            }
        } else if self.bridge().is_some() {
            return;
        }
        // This wait is the single-Master invariant: a replacement is never
        // spawned until the previous process has been terminated and reaped.
        if let Some(old) = old {
            old.force_terminate(reason);
            if let Ok(mut current) = self.current.lock() {
                if current.as_ref().map(|bridge| bridge.generation) == Some(old.generation) {
                    *current = None;
                }
            }
        }
        let generation = activate_next_generation(&self.next_generation, &self.current_generation);
        match Bridge::spawn(
            self.app.clone(),
            generation,
            self.fault_tx.clone(),
            Arc::clone(&self.current_generation),
        ) {
            Ok(replacement) => {
                if self.stopped.load(Ordering::Acquire) {
                    replacement.force_terminate("应用已退出，放弃后台启动的通信核心");
                    return;
                }
                *self
                    .current
                    .lock()
                    .expect("bridge supervisor lock poisoned") = Some(replacement);
                if let Ok(mut last_error) = self.last_spawn_error.lock() {
                    *last_error = None;
                }
                let _ = self.app.emit(
                    "bridge-restarted",
                    json!({
                        "previous_generation": previous_generation,
                        "host_generation": generation,
                        "reason": reason,
                    }),
                );
            }
            Err(error) => {
                if let Ok(mut last_error) = self.last_spawn_error.lock() {
                    *last_error = Some(error.clone());
                }
                if let Ok(log_dir) = self.app.path().app_log_dir() {
                    let _ = fs::create_dir_all(&log_dir);
                    append_log(
                        &log_dir.join("python-bridge.log"),
                        &format!("BRIDGE START FAILED: {error}"),
                    );
                }
                let _ = self.app.emit(
                    "bridge-restart-failed",
                    json!({
                        "previous_generation": previous_generation,
                        "host_generation": generation,
                        "reason": reason,
                        "message": error,
                    }),
                );
            }
        }
    }

    fn request(&self, method: String, params: Value, session_id: Option<u64>) -> PendingResult {
        let Some(bridge) = self.bridge() else {
            let failure = self
                .last_spawn_error
                .lock()
                .ok()
                .and_then(|error| error.clone());
            let message = failure.as_ref().map(|error| format!("通信核心启动失败：{error}"))
                .unwrap_or_else(|| "通信核心正在初始化，请等待就绪".into());
            return Err(json!({"code": if failure.is_some() { "BRIDGE_START_FAILED" } else { "BRIDGE_STARTING" },
                "message": message, "user_message": message, "method": method,
                "category": "transport", "session_invalidated": failure.is_some(), "operation_result": "failed"}));
        };
        let unavailable = bridge
            .lifecycle
            .lock()
            .map(|state| matches!(*state, Lifecycle::Exited | Lifecycle::Stalled))
            .unwrap_or(true);
        if unavailable {
            let _ = self.fault_tx.send(BridgeFault {
                generation: bridge.generation,
                reason: "请求到达时旧通信核心不可用".into(),
            });
            return Err(bridge_error(
                "BRIDGE_UNAVAILABLE",
                "通信核心不可用，监督器正在后台重建".into(),
                Some(&method),
                false,
            ));
        }
        let result = bridge.request(method.clone(), params, session_id);
        let timed_out = result
            .as_ref()
            .err()
            .and_then(|error| error.get("code"))
            .and_then(Value::as_str)
            == Some("HOST_TIMEOUT");
        if timed_out {
            // Bridge::request has already terminated and reaped the process.
            // Its pipe reader reports BridgeFault to the supervisor thread,
            // allowing this caller to receive the terminal timeout without
            // waiting for the replacement process handshake.
            return result;
        }
        if result.is_ok()
            && self.bridge().as_ref().map(|current| current.generation) != Some(bridge.generation)
        {
            let mutating = bridge
                .registry
                .commands
                .get(&method)
                .is_some_and(|spec| spec.mutating);
            return Err(bridge_error(
                "GENERATION_SUPERSEDED",
                "旧通信核心的迟到结果已丢弃".into(),
                Some(&method),
                mutating,
            ));
        }
        result
    }

    /// Closing in the middle of a write leaves a half-written EEPROM.
    fn writing_eeprom(&self) -> bool {
        self.bridge().is_some_and(|bridge| {
            bridge.pending.lock().is_ok_and(|pending| {
                pending.values().any(|request| {
                    matches!(request.method.as_str(), "eeprom_flash" | "eeprom_restore")
                })
            })
        })
    }

    /// Returns false when an earlier call is already stopping the bridge.
    fn shutdown(&self) -> bool {
        if self.stopped.swap(true, Ordering::AcqRel) {
            return false;
        }
        if let Ok(_restart) = self.restart_lock.lock() {
            if let Some(bridge) = self.bridge() {
                bridge.shutdown();
            }
        }
        true
    }
}

struct BridgeState(Arc<BridgeSupervisor>);
#[tauri::command]
fn bridge_host_state(state: State<'_, BridgeState>) -> Value {
    state.0.readiness()
}
#[tauri::command]
async fn bridge_request(
    state: State<'_, BridgeState>,
    method: String,
    params: Value,
    session_id: Option<u64>,
) -> Result<Value, Value> {
    let supervisor = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || supervisor.request(method, params, session_id))
        .await
        .map_err(|e| bridge_error("HOST_TASK", format!("桥接任务失败：{e}"), None, false))?
}

#[tauri::command]
// Quote the selected path separately from Explorer's switch to preserve spaces and commas.
fn reveal_path(path: String) -> Result<(), String> {
    let target = std::path::absolute(&path).map_err(|e| format!("无法解析路径：{e}"))?;
    if !target.exists() {
        return Err(format!("路径不存在：{path}"));
    }
    let mut command = Command::new("explorer.exe");
    if target.is_file() {
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.raw_arg(format!("/select,\"{}\"", target.display()));
        }
        #[cfg(not(windows))]
        command.arg(format!("/select,{}", target.display()));
    } else {
        command.arg(&target);
    }
    command
        .spawn()
        .map_err(|e| format!("无法打开资源管理器：{e}"))?;
    Ok(())
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    const ALLOWED: [&str; 3] = [
        "https://github.com/LINLin190/BenchCAT",
        "https://github.com/LINLin190/BenchCAT/issues",
        "https://github.com/LINLin190/BenchCAT/releases/latest",
    ];
    if !ALLOWED.contains(&url.as_str()) {
        return Err("不允许打开该外部链接".into());
    }
    Command::new("rundll32.exe")
        .arg("url.dll,FileProtocolHandler")
        .arg(&url)
        .spawn()
        .map_err(|e| format!("无法打开外部链接：{e}"))?;
    Ok(())
}

fn preferred_window_size(
    screen_width: f64,
    screen_height: f64,
    work_width: f64,
    work_height: f64,
) -> tauri::LogicalSize<f64> {
    const REFERENCE_SCREEN_WIDTH: f64 = 2560.0;
    const REFERENCE_SCREEN_HEIGHT: f64 = 1440.0;
    const REFERENCE_WINDOW_WIDTH: f64 = 1400.0;
    const REFERENCE_WINDOW_HEIGHT: f64 = 1050.0;
    const MIN_WIDTH: f64 = 960.0;
    const MIN_HEIGHT: f64 = 600.0;
    const EDGE_MARGIN: f64 = 32.0;

    let screen_scale =
        (screen_width / REFERENCE_SCREEN_WIDTH).min(screen_height / REFERENCE_SCREEN_HEIGHT);
    let preferred_width = REFERENCE_WINDOW_WIDTH * screen_scale;
    let preferred_height = REFERENCE_WINDOW_HEIGHT * screen_scale;
    let available_width = (work_width - EDGE_MARGIN).max(MIN_WIDTH).min(work_width);
    let available_height = (work_height - EDGE_MARGIN).max(MIN_HEIGHT).min(work_height);
    tauri::LogicalSize::new(
        preferred_width.max(MIN_WIDTH).min(available_width),
        preferred_height.max(MIN_HEIGHT).min(available_height),
    )
}

fn configure_main_window(app: &tauri::App) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let window_icon = tauri::image::Image::from_bytes(include_bytes!("../icons/window-icon.png"))
        .expect("invalid BenchCAT window icon");
    window
        .set_icon(window_icon)
        .expect("failed to set BenchCAT window icon");
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    if let Some(monitor) = monitor {
        let scale_factor = monitor.scale_factor();
        let work_area = monitor.work_area();
        let logical_screen = monitor.size().to_logical::<f64>(scale_factor);
        let logical_work_area = work_area.size.to_logical::<f64>(scale_factor);
        let size = preferred_window_size(
            logical_screen.width,
            logical_screen.height,
            logical_work_area.width,
            logical_work_area.height,
        );
        let physical_size = size.to_physical::<u32>(scale_factor);
        let x = work_area.position.x
            + ((work_area.size.width.saturating_sub(physical_size.width)) / 2) as i32;
        let y = work_area.position.y
            + ((work_area.size.height.saturating_sub(physical_size.height)) / 2) as i32;
        let _ = window.set_min_size(Some(tauri::LogicalSize::new(
            960.0_f64.min(size.width),
            600.0_f64.min(size.height),
        )));
        let _ = window.set_size(size);
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    }
    let _ = window.show();
}

fn main() {
    let launch_path = match eeprom_launch_path(&std::env::args().skip(1).collect::<Vec<_>>()) {
        Ok(path) => path,
        Err(error) => {
            show_startup_error(&error);
            return;
        }
    };
    let _single_instance = match acquire_single_instance_or_activate(launch_path.as_deref()) {
        Ok(Some(guard)) => guard,
        Ok(None) => {
            return;
        }
        Err(error) => {
            show_startup_error(&error);
            return;
        }
    };
    // Publish the pipe before WebView startup so a second launch can hand off immediately.
    #[cfg(windows)]
    let open_pipe = match create_eeprom_open_pipe() {
        Ok(pipe) => pipe,
        Err(error) => {
            show_startup_error(&error);
            return;
        }
    };
    let launch_script = format!("window.__BENCHCAT_EEPROM_PATH__ = {};", json!(launch_path));
    tauri::Builder::default()
        .append_invoke_initialization_script(launch_script)
        .manage(EepromOpenRequests::default())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(move |app| {
            let supervisor = BridgeSupervisor::new(app.handle().clone());
            app.manage(BridgeState(supervisor));
            #[cfg(windows)]
            listen_eeprom_open_requests(open_pipe, app.handle().clone());
            configure_main_window(app);
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let app = window.app_handle().clone();
                let supervisor = window
                    .try_state::<BridgeState>()
                    .map(|state| Arc::clone(&state.0));
                if supervisor.as_ref().is_some_and(|supervisor| supervisor.writing_eeprom()) {
                    let _ = window.emit("close-blocked", ());
                    return;
                }
                std::thread::spawn(move || {
                    // A second click must not exit while the first is still leaving OP.
                    if supervisor.is_none_or(|supervisor| supervisor.shutdown()) {
                        app.exit(0);
                    }
                });
            }
        })
        .invoke_handler(tauri::generate_handler![
            bridge_request,
            bridge_host_state,
            network_isolation_status,
            authorize_network_isolation,
            reveal_path,
            open_external,
            read_register_manual,
            take_eeprom_open_requests,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build BenchCAT")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                if let Some(state) = app.try_state::<BridgeState>() {
                    state.0.shutdown();
                }
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn startup_handshake_requires_matching_protocol_and_complete_core_readiness() {
        assert!(validate_bridge_ready(&json!({"data": {"protocol_version": 1}}), 1).is_ok());
        assert!(validate_bridge_ready(&json!({"data": null}), 1).is_err());
        assert!(validate_bridge_ready(&json!({"data": {"protocol_version": 2}}), 1).is_err());
        let (sender, receiver) = mpsc::sync_channel(1);
        assert!(wait_bridge_ready(&receiver, Instant::now()).is_err());
        sender.send(Ok(())).unwrap();
        assert!(wait_bridge_ready(&receiver, Instant::now() + Duration::from_secs(1)).is_ok());
        sender.send(Err("core exited during startup".into())).unwrap();
        assert_eq!(wait_bridge_ready(&receiver, Instant::now() + Duration::from_secs(1)).unwrap_err(), "core exited during startup");
    }
    #[test]
    fn quick_flash_launch_accepts_unicode_spaces_and_missing_xml_without_reading_it() {
        let path = std::env::temp_dir().join("BenchCAT 未创建文件 1.XML");
        assert_eq!(
            eeprom_launch_path(&["--quick-flash".into(), path.to_string_lossy().into_owned()])
                .unwrap(),
            Some(path.to_string_lossy().into_owned())
        );
    }

    #[test]
    fn quick_flash_launch_rejects_missing_paths_and_other_file_types() {
        assert!(eeprom_launch_path(&["--quick-flash".into()]).is_err());
        assert!(eeprom_launch_path(&["--quick-flash".into(), "".into()]).is_err());
        assert!(eeprom_launch_path(&["--quick-flash".into(), "image.bin".into()]).is_err());
        assert_eq!(eeprom_launch_path(&[]).unwrap(), None);
    }

    #[test]
    fn frame_round_trip() {
        let path = std::env::temp_dir().join(format!("ec-frame-{}.bin", std::process::id()));
        let mut w = File::create(&path).unwrap();
        write_frame(&mut w, &json!({"type":"heartbeat"}), 1024).unwrap();
        drop(w);
        let mut r = File::open(&path).unwrap();
        assert_eq!(read_frame(&mut r, 1024).unwrap()["type"], "heartbeat");
        let _ = fs::remove_file(path);
    }

    #[test]
    fn preferred_window_size_uses_target_when_work_area_is_large_enough() {
        assert_eq!(
            preferred_window_size(2560.0, 1440.0, 2560.0, 1400.0),
            tauri::LogicalSize::new(1400.0, 1050.0)
        );
    }

    #[test]
    fn preferred_window_size_scales_for_a_1k_screen() {
        assert_eq!(
            preferred_window_size(1920.0, 1080.0, 1920.0, 1040.0),
            tauri::LogicalSize::new(1050.0, 787.5)
        );
    }

    #[test]
    fn preferred_window_size_never_exceeds_a_tiny_work_area() {
        assert_eq!(
            preferred_window_size(800.0, 480.0, 800.0, 480.0),
            tauri::LogicalSize::new(800.0, 480.0)
        );
    }

    #[test]
    fn truncated_frame_is_a_transport_failure() {
        let path = std::env::temp_dir().join(format!("ec-truncated-{}.bin", std::process::id()));
        fs::write(&path, [10_u8, 0, 0, 0, b'{']).unwrap();
        let mut reader = File::open(&path).unwrap();
        assert_eq!(
            read_frame(&mut reader, 1024).unwrap_err().kind(),
            std::io::ErrorKind::UnexpectedEof
        );
        let _ = fs::remove_file(path);
    }

    #[test]
    fn incremental_reader_waits_for_a_complete_frame_and_keeps_following_frames() {
        let first = encode_frame(&json!({"id": 1}), 1024).unwrap();
        let second = encode_frame(&json!({"id": 2}), 1024).unwrap();
        let mut reader = IncrementalFrameReader::new(1024);

        reader.feed(&first[..3]).unwrap();
        assert!(reader.frames.is_empty());
        reader.feed(&first[3..]).unwrap();
        reader.feed(&second).unwrap();

        assert_eq!(reader.frames.pop_front().unwrap()["id"], 1);
        assert_eq!(reader.frames.pop_front().unwrap()["id"], 2);
    }

    #[test]
    fn transport_exit_marks_only_writes_unknown() {
        let read = bridge_error(
            "PROCESS_EXITED",
            "lost".into(),
            Some("register_read"),
            false,
        );
        let write = bridge_error("PROCESS_EXITED", "lost".into(), Some("eeprom_flash"), true);
        assert_eq!(read["operation_result"], "failed");
        assert_eq!(write["operation_result"], "unknown");
    }

    #[test]
    fn successful_bridge_response_preserves_atomic_snapshot_envelope() {
        let message = json!({
            "type": "response",
            "ok": true,
            "result": {"connected": true},
            "session_id": 4,
            "snapshot": {
                "phase": "adapter_open",
                "adapter": "npcap0",
                "connected": true,
                "cycle_running": false,
                "session_id": 4,
                "revision": 7,
                "slaves": [],
                "last_error": null
            }
        });

        let envelope = decode_bridge_response(&message, 9).unwrap();

        assert_eq!(envelope["result"]["connected"], true);
        assert_eq!(envelope["host_generation"], 9);
        assert_eq!(envelope["session_id"], 4);
        assert_eq!(envelope["snapshot"]["host_generation"], 9);
        assert_eq!(envelope["snapshot"]["revision"], 7);
    }

    #[test]
    fn bridge_response_rejects_a_mismatched_snapshot_session() {
        let message = json!({
            "type": "response",
            "ok": true,
            "result": {},
            "session_id": 4,
            "snapshot": {
                "phase": "adapter_open",
                "adapter": "npcap0",
                "connected": true,
                "cycle_running": false,
                "slaves": [],
                "session_id": 3,
                "revision": 7,
                "last_error": null
            }
        });

        let error = decode_bridge_response(&message, 9).unwrap_err();

        assert_eq!(error["code"], "PROTOCOL");
        assert!(error["message"].as_str().unwrap().contains("不一致"));
    }

    #[test]
    fn mutating_deadline_timeout_remains_unknown() {
        let timeout = bridge_error(
            "HOST_TIMEOUT",
            "deadline".into(),
            Some("eeprom_flash"),
            true,
        );
        assert_eq!(timeout["operation_result"], "unknown");
    }

    #[test]
    fn generation_gate_suppresses_old_engine_events() {
        let generation = AtomicU64::new(4);
        assert!(generation_is_current(&generation, 4));
        generation.store(5, Ordering::Release);
        assert!(!generation_is_current(&generation, 4));
        assert!(generation_is_current(&generation, 5));
    }

    #[test]
    fn automatic_rebuild_activates_a_new_host_generation() {
        let next = AtomicU64::new(2);
        let current = AtomicU64::new(1);
        assert_eq!(activate_next_generation(&next, &current), 2);
        assert_eq!(current.load(Ordering::Acquire), 2);
        assert_eq!(next.load(Ordering::Acquire), 3);
        assert!(!generation_is_current(&current, 1));
    }

    #[test]
    fn deadline_termination_prevents_late_child_side_effect() {
        let sentinel = std::env::temp_dir().join(format!("ec-late-{}.txt", std::process::id()));
        let _ = fs::remove_file(&sentinel);
        let child = Command::new("python")
            .args([
                "-c",
                "import os,pathlib,time;time.sleep(.4);pathlib.Path(os.environ['SENTINEL']).write_text('late')",
            ])
            .env("SENTINEL", &sentinel)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let child = Arc::new(Mutex::new(child));
        terminate_and_reap(&child);
        std::thread::sleep(Duration::from_millis(500));
        assert!(
            !sentinel.exists(),
            "terminated generation performed a late side effect"
        );
    }

    #[cfg(windows)]
    #[test]
    fn closing_job_object_terminates_owned_python_child() {
        let mut child = Command::new("python")
            .args(["-c", "import time; time.sleep(30)"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let job = assign_kill_on_close_job(&child).unwrap();
        drop(job);
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline && child.try_wait().unwrap().is_none() {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(child.try_wait().unwrap().is_some());
    }

    #[cfg(windows)]
    #[test]
    fn python_and_rust_exchange_a_named_pipe_frame() {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_PIPE_CONNECTED};
        use windows_sys::Win32::System::Pipes::ConnectNamedPipe;

        let name = format!(r"\\.\pipe\ec-frame-test-{}", std::process::id());
        let handle = create_pipe(&name, PipeDirection::HostReads).unwrap();
        let script = "import json,os,struct; p=open(os.environ['PIPE'],'wb',buffering=0); b=json.dumps({'type':'heartbeat'}).encode(); p.write(struct.pack('<I',len(b))+b); p.close()";
        let mut child = Command::new("python")
            .args(["-c", script])
            .env("PIPE", &name)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let connected = unsafe { ConnectNamedPipe(handle, std::ptr::null_mut()) };
        assert!(connected != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED);
        let mut pipe = unsafe { File::from_raw_handle(handle as _) };
        assert_eq!(read_frame(&mut pipe, 1024).unwrap()["type"], "heartbeat");
        assert!(child.wait().unwrap().success());
    }

    #[cfg(windows)]
    #[test]
    fn separate_request_and_response_pipes_exchange_a_frame() {
        use std::os::windows::io::FromRawHandle;
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_PIPE_CONNECTED};
        use windows_sys::Win32::System::Pipes::ConnectNamedPipe;

        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let request_name = format!(r"\\.\pipe\ec-request-test-{}-{nonce}", std::process::id());
        let response_name = format!(r"\\.\pipe\ec-response-test-{}-{nonce}", std::process::id());
        let request_handle = create_pipe(&request_name, PipeDirection::HostWrites).unwrap();
        let response_handle = create_pipe(&response_name, PipeDirection::HostReads).unwrap();
        let script = r#"
import os
from ethercat_debug_tool.framing import IncrementalFrameReader, WindowsPipeReader, write_frame

reader = WindowsPipeReader(os.environ["REQUEST"])
with open(os.environ["RESPONSE"], "wb", buffering=0) as writer:
    request = IncrementalFrameReader(1024).read(reader)
    write_frame(writer, {"type": "response", "id": request["id"]}, 1024)
    writer.write(b"\x08\x00")
reader.close()
"#;
        let mut child = Command::new("python")
            .args(["-c", script])
            .env("PYTHONPATH", Path::new(env!("CARGO_MANIFEST_DIR")).join("../../src"))
            .env("REQUEST", &request_name)
            .env("RESPONSE", &response_name)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let connected = unsafe { ConnectNamedPipe(request_handle, std::ptr::null_mut()) };
        assert!(connected != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED);
        let connected = unsafe { ConnectNamedPipe(response_handle, std::ptr::null_mut()) };
        assert!(connected != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED);
        let mut request_pipe = unsafe { File::from_raw_handle(request_handle as _) };
        let mut response_pipe = unsafe { File::from_raw_handle(response_handle as _) };
        write_frame(&mut request_pipe, &json!({"type":"request","id":7}), 1024).unwrap();
        let mut reader = IncrementalFrameReader::new(1024);
        let response = reader.read_next(&mut response_pipe).unwrap();
        assert_eq!(response["id"], 7);
        let error = reader.read_next(&mut response_pipe).unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::UnexpectedEof);
        assert!(error.to_string().contains("truncated frame"));
        assert!(child.wait().unwrap().success());
    }
}
