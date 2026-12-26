use super::*;
use draw::*;
use windows_sys::Win32::{
    Graphics::Dwm::*,
    System::{
        Registry::*,
        SystemServices::{SS_NOPREFIX, SS_PATHELLIPSIS},
    },
};

const TITLE_ID: i32 = 4100;
const SUB_ID: i32 = 4101;
const PERCENT_ID: i32 = 4102;
pub(super) const FACE_ID: i32 = 4103;
const INSTPROC_DONE: u32 = WM_USER + 4;
const CUSTOM_READY: u32 = WM_USER + 13;

unsafe fn position(h: HWND, [x, y, w, height]: [i32; 4]) {
    SetWindowPos(
        h,
        null_mut(),
        px(x),
        px(y),
        px(x + w) - px(x),
        px(y + height) - px(y),
        SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED,
    );
}

unsafe fn style(h: HWND, add: u32, remove: u32) {
    let old = GetWindowLongW(h, GWL_STYLE) as u32;
    SetWindowLongW(h, GWL_STYLE, ((old & !remove) | add) as i32);
}

unsafe fn label(parent: HWND, id: i32, kind: usize, text: &str, rect: [i32; 4]) -> HWND {
    let h = CreateWindowExW(
        0,
        w!("STATIC"),
        wide(text).as_ptr(),
        WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | SS_NOPREFIX,
        0,
        0,
        0,
        0,
        parent,
        id as HMENU,
        GetModuleHandleW(null()),
        null(),
    );
    if !h.is_null() {
        SetWindowSubclass(h, Some(surface), kind, 0);
        position(h, rect);
    }
    h
}

pub(super) unsafe fn init(parent: HWND, path: &str) {
    let mut work: MONITORINFO = zeroed();
    work.cbSize = size_of::<MONITORINFO>() as u32;
    let mut client = zeroed();
    let mut rect = zeroed();
    if GetMonitorInfoW(MonitorFromWindow(parent, MONITOR_DEFAULTTONEAREST), &mut work) == 0
        || GetWindowRect(parent, &mut rect) == 0
        || GetClientRect(parent, &mut client) == 0
    {
        return;
    }
    let work = work.rcWork;
    let width = work.right - work.left;
    let height = work.bottom - work.top;
    let dx = rect.right - rect.left - client.right;
    let dy = rect.bottom - rect.top - client.bottom;
    let mut factor = 100u32;
    let mut len = 4;
    if RegGetValueW(
        HKEY_CURRENT_USER,
        w!("Software\\Microsoft\\Accessibility"),
        w!("TextScaleFactor"),
        RRF_RT_REG_DWORD,
        null_mut(),
        (&mut factor as *mut u32).cast(),
        &mut len,
    ) != 0
    {
        factor = 100;
    }
    let scale = (GetDpiForWindow(parent) as f32 * factor as f32 / 9600.0)
        .min((width - dx) as f32 / 520.0)
        .min((height - dy) as f32 / 252.0);
    let mut input: GdiplusStartupInput = zeroed();
    input.GdiplusVersion = 1;
    let mut ui = Ui { scale, ..Ui::default() };
    if scale <= 0.0 || GdiplusStartup(&mut ui.token, &input, null_mut()) != 0 {
        return;
    }
    UI.set(ui);
    ui.fonts = fonts(parent);
    if path.is_empty() || GdipLoadImageFromFile(wide(path).as_ptr(), &mut ui.png) != 0 {
        ui.png = null_mut();
        LoadIconWithScaleDown(GetModuleHandleW(null()), 103 as *const u16, px(48), px(48), &mut ui.icon);
    }
    UI.set(ui);
    if ui.fonts.iter().flatten().any(|f| f.is_null()) || SetWindowSubclass(parent, Some(surface), OUTER, 0) == 0 {
        callback(1);
        return;
    }
    SetDialogDpiChangeBehavior(parent, DDC_DISABLE_ALL, DDC_DISABLE_ALL);
    style(parent, WS_CLIPCHILDREN, WS_MAXIMIZEBOX | WS_MINIMIZEBOX);
    let color = bgr(PAGE);
    DwmSetWindowAttribute(parent, DWMWA_CAPTION_COLOR as u32, (&color as *const u32).cast(), 4);
    let mask = WTNCA_NODRAWCAPTION | WTNCA_NODRAWICON;
    let attrs = WTA_OPTIONS { dwFlags: mask, dwMask: mask };
    SetWindowThemeAttribute(
        parent,
        WTA_NONCLIENT,
        (&attrs as *const WTA_OPTIONS).cast(),
        size_of::<WTA_OPTIONS>() as u32,
    );
    let w = px(520) + dx;
    let h = px(252) + dy;
    SetWindowPos(
        parent,
        null_mut(),
        work.left + (width - w) / 2,
        work.top + (height - h) / 2,
        w,
        h,
        SWP_NOACTIVATE | SWP_NOZORDER | SWP_FRAMECHANGED,
    );

    let mut child = GetWindow(parent, GW_CHILD);
    while !child.is_null() {
        let id = GetDlgCtrlID(child);
        if id != 1 && id != 2 {
            ShowWindow(child, SW_HIDE);
            if id == 3 {
                SetWindowSubclass(child, Some(hide_back), 0, 0);
            }
        }
        child = GetWindow(child, GW_HWNDNEXT);
    }
    position(GetDlgItem(parent, 1018), [0, 72, 520, 125]);
    label(parent, TITLE_ID, TITLE, "", [92, 9, 400, 26]);
    label(parent, SUB_ID, KEY, "", [92, 35, 400, 20]);
    SendMessageW(parent, WM_CHANGEUISTATE, (UIS_SET | UISF_HIDEFOCUS << 16) as usize, 0);
}

unsafe extern "system" fn hide_back(h: HWND, m: u32, w: usize, l: isize, _: usize, _: usize) -> isize {
    if m == WM_WINDOWPOSCHANGING {
        (*(l as *mut WINDOWPOS)).flags &= !SWP_SHOWWINDOW;
    }
    DefSubclassProc(h, m, w, l)
}

pub(super) unsafe fn header(parent: HWND, title: &str, sub: &str) {
    SetDlgItemTextW(parent, TITLE_ID, wide(title).as_ptr());
    SetDlgItemTextW(parent, SUB_ID, wide(sub).as_ptr());
}

pub(super) unsafe fn buttons(parent: HWND, main: &str, other: &str) {
    let footer = !main.is_empty() || !other.is_empty();
    UI.set(Ui { footer, ..UI.get() });
    let mut right = px(492);
    for (id, text) in [(1, main), (2, other)] {
        let h = GetDlgItem(parent, id);
        if text.is_empty() {
            ShowWindow(h, SW_HIDE);
            continue;
        }
        EnableWindow(h, 1);
        SetWindowTextW(h, wide(text).as_ptr());
        let width = text_width(h, text) + px(30);
        SetWindowPos(
            h,
            null_mut(),
            right - width,
            px(210),
            width,
            px(240) - px(210),
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
        button(h, if id == 1 || UI.get().failed { PRIMARY } else { SECONDARY });
        ShowWindow(h, SW_SHOWNA);
        right -= width + px(8);
    }
    if footer {
        // The default dialog proc routes the title-bar Close command through IDCANCEL.
        EnableWindow(GetDlgItem(parent, 2), 1);
        EnableMenuItem(GetSystemMenu(parent, 0), SC_CLOSE, MF_BYCOMMAND | MF_ENABLED);
    }
    InvalidateRect(parent, null(), 0);
}

unsafe fn page(h: HWND, flags: *const ExecFlags) {
    SetDialogDpiChangeBehavior(h, DDC_DISABLE_ALL, DDC_DISABLE_ALL);
    style(h, WS_CLIPCHILDREN, 0);
    SetWindowSubclass(h, Some(surface), INNER, flags as usize);
    position(h, [0, 72, 520, 125]);
}

pub(super) unsafe fn place(h: HWND, role: &str, rect: [i32; 4]) {
    let kind = match role {
        "key" => KEY,
        "value" => VALUE,
        "note" => NOTE,
        "warn" => WARN,
        "hint" => HINT,
        "button" => BUTTON,
        "check" => CHECK,
        "edit" => EDIT,
        _ => return,
    };
    let ex = GetWindowLongW(h, GWL_EXSTYLE) as u32;
    SetWindowLongW(h, GWL_EXSTYLE, (ex & !(WS_EX_TRANSPARENT | WS_EX_CLIENTEDGE | WS_EX_WINDOWEDGE)) as i32);
    if kind == EDIT {
        let frame = label(GetParent(h), 0, FRAME, "", rect);
        if frame.is_null() {
            return;
        }
        SetWindowSubclass(frame, Some(surface), FRAME, h as usize);
        SetWindowSubclass(h, Some(control), EDIT, frame as usize);
        style(h, WS_TABSTOP | WS_CLIPSIBLINGS, WS_BORDER);
        edit_font(h);
        SendMessageW(h, EM_SETMARGINS, (EC_LEFTMARGIN | EC_RIGHTMARGIN) as usize, 0);
        let [x, y, w, height] = rect;
        let ht = font_height(h);
        SetWindowPos(
            h,
            HWND_TOP,
            px(x + 10),
            px(y) + (px(height) - ht) / 2,
            px(w - 20),
            ht,
            SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
    } else {
        position(h, rect);
        if kind == BUTTON || kind == CHECK {
            button(h, kind);
        } else {
            style(h, SS_NOPREFIX, 0);
            SetWindowSubclass(h, Some(surface), LABEL, kind);
            InvalidateRect(h, null(), 0);
        }
    }
}

// An EDIT control has a single font, so a path with Chinese uses the Chinese one.
unsafe fn edit_font(h: HWND) {
    let mut s = vec![0u16; GetWindowTextLengthW(h) as usize + 1];
    GetWindowTextW(h, s.as_mut_ptr(), s.len() as i32);
    let font = UI.get().fonts[0][s.iter().any(|&c| c > 0x2e00) as usize];
    if SendMessageW(h, WM_GETFONT, 0, 0) != font as isize {
        SendMessageW(h, WM_SETFONT, font as usize, 1);
    }
}

// Clip all direct v6 BUTTON drawing, including BM_SETSTATE and focus transitions.
// A disabled child covers its client area without taking input or a tab stop.
unsafe fn button(h: HWND, kind: usize) {
    let mut face = GetDlgItem(h, FACE_ID);
    if face.is_null() {
        face = CreateWindowExW(
            0,
            w!("STATIC"),
            null(),
            WS_CHILD | WS_VISIBLE | WS_DISABLED,
            0,
            0,
            0,
            0,
            h,
            FACE_ID as HMENU,
            GetModuleHandleW(null()),
            null(),
        );
        if face.is_null() {
            return;
        }
        if SetWindowSubclass(face, Some(surface), FACE, kind) == 0
            || SetWindowSubclass(h, Some(control), BUTTON, face as usize) == 0
        {
            DestroyWindow(face);
            return;
        }
        style(h, WS_TABSTOP | WS_CLIPCHILDREN, 0);
    } else {
        SetWindowSubclass(face, Some(surface), FACE, kind);
    }
    let mut rect = zeroed();
    GetClientRect(h, &mut rect);
    MoveWindow(face, 0, 0, rect.right, rect.bottom, 1);
    InvalidateRect(face, null(), 0);
}

unsafe extern "system" fn control(h: HWND, m: u32, w: usize, l: isize, kind: usize, child: usize) -> isize {
    let face = child as HWND;
    if m == WM_LBUTTONDOWN {
        SendMessageW(GetAncestor(h, GA_ROOT), WM_CHANGEUISTATE, (UIS_SET | UISF_HIDEFOCUS << 16) as usize, 0);
    }
    if m == WM_GETDLGCODE && w == VK_RETURN as usize {
        return DefSubclassProc(h, m, w, l) | DLGC_WANTMESSAGE as isize;
    }
    if m == WM_KEYDOWN && w == VK_RETURN as usize {
        // Enter presses the focused push button; in the edit and check box it presses the main button.
        let root = GetAncestor(h, GA_ROOT);
        let check = GetWindowLongW(h, GWL_STYLE) & BS_TYPEMASK == BS_AUTOCHECKBOX;
        let target = if kind == BUTTON && !check { h } else { GetDlgItem(root, if UI.get().failed { 2 } else { 1 }) };
        if IsWindowVisible(target) != 0 && IsWindowEnabled(target) != 0 {
            PostMessageW(GetParent(target), WM_COMMAND, GetDlgCtrlID(target) as usize, target as isize);
        }
        return 0;
    }
    if m == WM_CHAR && w == VK_RETURN as usize {
        return 0;
    }
    if m == WM_MOUSEMOVE && kind == BUTTON {
        let mut t = TRACKMOUSEEVENT {
            cbSize: size_of::<TRACKMOUSEEVENT>() as u32,
            dwFlags: TME_LEAVE,
            hwndTrack: h,
            dwHoverTime: 0,
        };
        TrackMouseEvent(&mut t);
    }
    let result = DefSubclassProc(h, m, w, l);
    if kind == EDIT && matches!(m, WM_SETTEXT | WM_CHAR | WM_PASTE) {
        edit_font(h);
    }
    if matches!(m, WM_SETFOCUS | WM_KILLFOCUS | WM_UPDATEUISTATE) {
        let parent = GetParent(h);
        if !parent.is_null() {
            InvalidateRect(parent, null(), 0);
        }
    }
    if matches!(
        m,
        WM_SETFOCUS
            | WM_KILLFOCUS
            | WM_ENABLE
            | WM_UPDATEUISTATE
            | WM_SETTEXT
            | BM_SETCHECK
            | BM_SETSTATE
            | BM_SETSTYLE
            | WM_MOUSEMOVE
            | WM_MOUSELEAVE
            | WM_LBUTTONDOWN
            | WM_LBUTTONUP
            | WM_CAPTURECHANGED
    ) {
        InvalidateRect(face, null(), 0);
    }
    result
}

pub(super) unsafe fn progress(parent: HWND, flags: *const ExecFlags) {
    let inner = FindWindowExW(parent, null_mut(), w!("#32770"), null());
    let bar = GetDlgItem(inner, 1004);
    let status = GetDlgItem(inner, 1006);
    if bar.is_null() || status.is_null() {
        return;
    }
    page(inner, flags);
    for id in [1016, 1027, 1031] {
        ShowWindow(GetDlgItem(inner, id), SW_HIDE);
    }
    let pct = label(inner, PERCENT_ID, PERCENT, "0%", [442, 30, 50, 20]);
    SetWindowSubclass(bar, Some(surface), BAR, pct as usize);
    style(status, SS_NOPREFIX | SS_PATHELLIPSIS, 0);
    SetWindowSubclass(status, Some(surface), STATUS, 0);
    position(bar, [92, 16, 400, 4]);
    position(status, [92, 30, 350, 20]);
    buttons(parent, "", "");
}

unsafe fn failure(inner: HWND) {
    let Ok(labels) = FAILURE.lock().map(|s| s.clone()) else { return };
    let parent = GetParent(inner);
    UI.set(Ui { failed: true, ..UI.get() });
    SetDlgItemTextW(parent, TITLE_ID, wide(&labels[0]).as_ptr());
    for id in [1004, 1006, PERCENT_ID] {
        ShowWindow(GetDlgItem(inner, id), SW_HIDE);
    }
    label(inner, 0, KEY, &labels[1], [28, 8, 64, 20]);
    label(inner, 0, ERROR_TEXT, &labels[2], [92, 8, 400, 20]);
    label(inner, 0, HINT, &labels[3], [92, 30, 400, 20]);
    // NSIS routes IDCANCEL through .onInstFailed and returns 2 on abort.
    buttons(parent, "", "关闭");
    SetFocus(GetDlgItem(parent, 2));
}

pub(super) unsafe fn fraction(h: HWND) -> f32 {
    let pos = SendMessageW(h, PBM_GETPOS, 0, 0);
    let max = SendMessageW(h, PBM_GETRANGE, 0, 0);
    (pos as f32 / max.max(1) as f32).clamp(0.0, 1.0)
}

// NSIS appends a per-file percentage while extracting large files.
fn strip_file_percent(text: &[u16]) -> Option<Vec<u16>> {
    let body = text.strip_suffix(&[b'%' as u16])?;
    let digits = body.iter().rev().take_while(|&&c| (48..=57).contains(&c)).count();
    if digits == 0 {
        return None;
    }
    let prefix = body[..body.len() - digits].strip_suffix(&b"... ".map(u16::from))?;
    Some(prefix.iter().copied().chain([0]).collect())
}

unsafe extern "system" fn surface(h: HWND, m: u32, w: usize, l: isize, kind: usize, data: usize) -> isize {
    match m {
        WM_ERASEBKGND => return 1,
        WM_PAINT | WM_PRINTCLIENT => {
            let mut ps = zeroed();
            let dc = if m == WM_PAINT { BeginPaint(h, &mut ps) } else { w as HDC };
            paint(h, dc, if kind == LABEL { data } else { kind }, data);
            if m == WM_PAINT {
                EndPaint(h, &ps);
            }
            return 0;
        }
        WM_CTLCOLOREDIT if kind == INNER => {
            SetBkColor(w as HDC, 0xffffff);
            SetTextColor(w as HDC, bgr(TEXT));
            return GetStockObject(WHITE_BRUSH) as isize;
        }
        CUSTOM_READY if kind == OUTER => page(w as HWND, null()),
        INSTPROC_DONE if kind == INNER && data != 0 => {
            let result = DefSubclassProc(h, m, w, l);
            if (*(data as *const ExecFlags)).abort != 0 && IsWindow(h) != 0 {
                failure(h);
            }
            return result;
        }
        PBM_SETPOS | PBM_DELTAPOS | PBM_STEPIT | PBM_SETRANGE | PBM_SETRANGE32 if kind == BAR => {
            let result = DefSubclassProc(h, m, w, l);
            let pct = (fraction(h) * 100.0).round() as i32;
            SetWindowTextW(data as HWND, wide(&format!("{pct}%")).as_ptr());
            InvalidateRect(h, null(), 0);
            return result;
        }
        WM_SETTEXT if kind != OUTER && kind != INNER => {
            // STATIC may draw synchronously on WM_SETTEXT. Store the text and coalesce paints.
            let value = if kind == STATUS && l != 0 {
                let ptr = l as *const u16;
                let s = std::slice::from_raw_parts(ptr, lstrlenW(ptr) as usize);
                strip_file_percent(s)
            } else {
                None
            };
            let result = DefWindowProcW(h, m, w, value.as_ref().map_or(l, |v| v.as_ptr() as isize));
            InvalidateRect(h, null(), 0);
            return result;
        }
        _ => {}
    }
    DefSubclassProc(h, m, w, l)
}
