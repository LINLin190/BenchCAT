mod draw;
mod window;

use std::cell::Cell;
use std::mem::{size_of, zeroed};
use std::ptr::{null, null_mut};
use std::sync::Mutex;
use windows_sys::{
    core::w,
    Win32::{
        Foundation::*,
        Globalization::lstrlenW,
        Graphics::{
            Gdi::*,
            GdiPlus::{
                GdipDisposeImage, GdipLoadImageFromFile, GdiplusShutdown, GdiplusStartup,
                GdiplusStartupInput, GpImage,
            },
        },
        System::LibraryLoader::*,
        UI::{
            Controls::*,
            HiDpi::*,
            Input::KeyboardAndMouse::*,
            Shell::{DefSubclassProc, SetWindowSubclass},
            WindowsAndMessaging::*,
        },
    },
};

// Only the leading fields up to exec_flags_t.abort are needed.
#[repr(C)]
struct ExecFlags {
    auto_close: i32,
    all_users: i32,
    error: i32,
    abort: i32,
}

#[repr(C)]
struct Extra {
    flags: *const ExecFlags,
    execute: usize,
    validate: usize,
    register: unsafe extern "system" fn(HMODULE, extern "C" fn(u32) -> usize) -> i32,
}

#[repr(C)]
struct Stack {
    next: *mut Stack,
    text: [u16; 1],
}

unsafe fn pop(top: *mut *mut Stack) -> String {
    if top.is_null() || (*top).is_null() {
        return String::new();
    }
    let item = *top;
    *top = (*item).next;
    let text = std::ptr::addr_of!((*item).text).cast::<u16>();
    let s = String::from_utf16_lossy(std::slice::from_raw_parts(text, lstrlenW(text) as usize));
    GlobalFree(item.cast());
    s
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

#[derive(Clone, Copy, Default)]
struct Ui {
    scale: f32,
    fonts: [[HFONT; 2]; 4], // [western, Chinese] for each text style
    icon: HICON,
    png: *mut GpImage,
    token: usize,
    footer: bool,
    failed: bool,
}

thread_local! {
    static UI: Cell<Ui> = Cell::new(Ui::default());
}

// The section thread only updates strings. HWNDs and drawing stay on the dialog thread.
static FAILURE: Mutex<[String; 4]> = Mutex::new([const { String::new() }; 4]);

fn px(n: i32) -> i32 {
    (n as f32 * UI.get().scale).round() as i32
}

extern "C" fn callback(msg: u32) -> usize {
    if msg == 1 {
        // NSPIM_GUIUNLOAD
        let ui = UI.take();
        unsafe {
            for font in ui.fonts.into_iter().flatten() {
                if !font.is_null() {
                    DeleteObject(font);
                }
            }
            if !ui.icon.is_null() {
                DestroyIcon(ui.icon);
            }
            if !ui.png.is_null() {
                GdipDisposeImage(ui.png);
            }
            if ui.token != 0 {
                GdiplusShutdown(ui.token);
            }
        }
    }
    0
}

#[no_mangle]
unsafe extern "C" fn Window(parent: HWND, _: i32, _: *mut u16, top: *mut *mut Stack, extra: *const Extra) {
    let path = pop(top);
    let mut module = null_mut();
    if !parent.is_null()
        && !extra.is_null()
        && GetModuleHandleExW(
            GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
            callback as *const u16,
            &mut module,
        ) != 0
        && ((*extra).register)(module, callback) >= 0
    {
        window::init(parent, &path);
    }
}

#[no_mangle]
unsafe extern "C" fn Header(parent: HWND, _: i32, _: *mut u16, top: *mut *mut Stack, _: *const Extra) {
    let title = pop(top);
    let subtitle = pop(top);
    if UI.get().scale > 0.0 {
        window::header(parent, &title, &subtitle);
    }
}

#[no_mangle]
unsafe extern "C" fn Buttons(parent: HWND, _: i32, _: *mut u16, top: *mut *mut Stack, _: *const Extra) {
    let main = pop(top);
    let other = pop(top);
    if UI.get().scale > 0.0 {
        window::buttons(parent, &main, &other);
    }
}

#[no_mangle]
unsafe extern "C" fn Place(_: HWND, _: i32, _: *mut u16, top: *mut *mut Stack, _: *const Extra) {
    let hwnd = pop(top).parse::<isize>().unwrap_or_default() as HWND;
    let role = pop(top);
    let rect = std::array::from_fn(|_| pop(top).parse().unwrap_or_default());
    if UI.get().scale > 0.0 && !hwnd.is_null() {
        window::place(hwnd, &role, rect);
    }
}

#[no_mangle]
unsafe extern "C" fn Progress(parent: HWND, _: i32, _: *mut u16, top: *mut *mut Stack, extra: *const Extra) {
    let labels = std::array::from_fn(|_| pop(top));
    if let Ok(mut msg) = FAILURE.lock() {
        *msg = labels;
    }
    if UI.get().scale > 0.0 && !extra.is_null() {
        window::progress(parent, (*extra).flags);
    }
}

#[no_mangle]
unsafe extern "C" fn Fail(parent: HWND, _: i32, _: *mut u16, top: *mut *mut Stack, _: *const Extra) {
    let label = pop(top);
    let reason = pop(top);
    let tip = pop(top);
    if parent.is_null() {
        return;
    }
    if let Ok(mut msg) = FAILURE.lock() {
        msg[1] = label;
        msg[2] = reason;
        msg[3] = tip;
    }
}
