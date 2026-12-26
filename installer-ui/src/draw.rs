use super::*;
use windows_sys::Win32::Graphics::GdiPlus::*;

pub const PAGE: u32 = 0xfcfcfb;
pub const TEXT: u32 = 0x1a1b1e;
const FOOT: u32 = 0xf8f7f6;
const INK: u32 = 0x1c1d20;
const BORDER: u32 = 0xd6d5d2;
const BLUE: u32 = 0x005fb8;
const WHITE: u32 = 0xffffff;

pub const OUTER: usize = 1;
pub const INNER: usize = 2;
pub const FACE: usize = 3;
pub const FRAME: usize = 4;
pub const PRIMARY: usize = 5;
pub const SECONDARY: usize = 6;
pub const BUTTON: usize = 7;
pub const CHECK: usize = 8;
pub const EDIT: usize = 9;
pub const TITLE: usize = 10;
pub const KEY: usize = 11;
pub const VALUE: usize = 12;
pub const NOTE: usize = 13;
pub const WARN: usize = 14;
pub const HINT: usize = 15;
pub const BAR: usize = 16;
pub const PERCENT: usize = 17;
pub const ERROR_TEXT: usize = 18;
pub const LABEL: usize = 19;
pub const STATUS: usize = 20;

pub fn bgr(rgb: u32) -> u32 {
    rgb.swap_bytes() >> 8
}

// The same choices as the app's font stack in desktop/src/theme.ts.
pub unsafe fn fonts(h: HWND) -> [[HFONT; 2]; 4] {
    let create = |size: i32, families: &[(&str, i32)]| {
        let dc = GetDC(h);
        let mut font = null_mut();
        for &(family, weight) in families {
            DeleteObject(font);
            let name = wide(family);
            font = CreateFontW(
                -px(size),
                0,
                0,
                0,
                weight,
                0,
                0,
                0,
                DEFAULT_CHARSET as u32,
                0,
                0,
                CLEARTYPE_NATURAL_QUALITY,
                0,
                name.as_ptr(),
            );
            let old = SelectObject(dc, font);
            let mut face = [0u16; 32];
            GetTextFaceW(dc, 32, face.as_mut_ptr());
            SelectObject(dc, old);
            if face.starts_with(&name) {
                break;
            }
        }
        ReleaseDC(h, dc);
        font
    };
    let regular = [("Segoe UI Variable Text", 400), ("Segoe UI", 400)];
    let bold = [("Segoe UI Variable Text Semibold", 600), ("Segoe UI Semibold", 600)];
    let chinese = [("Microsoft YaHei UI", 400), ("Microsoft YaHei", 400)];
    // Not every computer has the semibold file; the browser then takes the bold one too.
    let chinese_bold =
        [("Microsoft YaHei UI Semibold", 600), ("Microsoft YaHei UI", 700), ("Microsoft YaHei", 700)];
    [
        [create(13, &regular), create(13, &chinese)],
        [create(12, &regular), create(12, &chinese)],
        [create(13, &bold), create(13, &chinese_bold)],
        [create(19, &bold), create(19, &chinese_bold)],
    ]
}

// Calls `each` with the start, length, width and font of every run: the western font
// where it has the glyph, otherwise the Chinese one, as a browser does.
unsafe fn runs(dc: HDC, style: usize, s: &[u16], mut each: impl FnMut(usize, usize, i32, HFONT)) {
    let fonts = UI.get().fonts[style];
    let mut glyphs = vec![0u16; s.len()];
    SelectObject(dc, fonts[0]);
    GetGlyphIndicesW(dc, s.as_ptr(), s.len() as i32, glyphs.as_mut_ptr(), GGI_MARK_NONEXISTING_GLYPHS);
    let mut start = 0;
    while start < s.len() {
        let missing = glyphs[start] == 0xffff;
        let len = glyphs[start..].iter().take_while(|&&g| (g == 0xffff) == missing).count();
        let font = fonts[missing as usize];
        let mut size = zeroed();
        SelectObject(dc, font);
        GetTextExtentPoint32W(dc, s[start..].as_ptr(), len as i32, &mut size);
        each(start, len, size.cx, font);
        start += len;
    }
}

unsafe fn width(dc: HDC, style: usize, s: &[u16]) -> i32 {
    let mut total = 0;
    runs(dc, style, s, |_, _, w, _| total += w);
    total
}

pub unsafe fn text_width(h: HWND, s: &str) -> i32 {
    let dc = GetDC(h);
    let s: Vec<u16> = s.encode_utf16().collect();
    let total = width(dc, 2, &s);
    ReleaseDC(h, dc);
    total
}

pub unsafe fn font_height(h: HWND) -> i32 {
    let dc = GetDC(h);
    SelectObject(dc, UI.get().fonts[0][0]);
    let mut metrics = zeroed();
    GetTextMetricsW(dc, &mut metrics);
    ReleaseDC(h, dc);
    metrics.tmHeight
}

// Shortens text that is too wide: a path keeps its file name, other text loses its end.
// The first `keep` characters always stay.
unsafe fn shorten(dc: HDC, style: usize, s: Vec<u16>, max: i32, keep: usize) -> Vec<u16> {
    if width(dc, style, &s) <= max {
        return s;
    }
    let tail = s.iter().rposition(|&c| c == b'\\' as u16).unwrap_or(s.len()).max(keep);
    let join = |head: usize, tail: usize| [&s[..head], &[0x2026], &s[tail..]].concat();
    let fits = |head: &usize| width(dc, style, &join(*head, tail)) <= max;
    if let Some(head) = (keep..tail).rev().find(fits) {
        return join(head, tail);
    }
    let head = (keep..s.len()).rev().find(|&head| width(dc, style, &join(head, s.len())) <= max);
    join(head.unwrap_or(keep), s.len())
}

unsafe fn fill(dc: HDC, rect: RECT, color: u32) {
    SetDCBrushColor(dc, bgr(color));
    FillRect(dc, &rect, GetStockObject(DC_BRUSH));
}

unsafe fn rounded(dc: HDC, r: RECT, radius: i32, color: u32) {
    let (x, y, w, h) = (r.left, r.top, r.right - r.left, r.bottom - r.top);
    let d = (2 * radius).min(w).min(h);
    if d <= 0 {
        return;
    }
    let mut g = null_mut();
    let mut path = null_mut();
    let mut brush = null_mut();
    if GdipCreateFromHDC(dc, &mut g) != 0 {
        return;
    }
    GdipSetSmoothingMode(g, SmoothingModeAntiAlias8x8);
    GdipSetPixelOffsetMode(g, PixelOffsetModeHalf);
    if GdipCreatePath(FillModeWinding, &mut path) == 0 {
        for (a, b, angle) in
            [(x, y, 180.), (x + w - d, y, 270.), (x + w - d, y + h - d, 0.), (x, y + h - d, 90.)]
        {
            GdipAddPathArcI(path, a, b, d, d, angle, 90.);
        }
        GdipClosePathFigure(path);
        if GdipCreateSolidFill(0xff000000 | color, &mut brush) == 0 {
            GdipFillPath(g, brush.cast(), path);
            GdipDeleteBrush(brush.cast());
        }
        GdipDeletePath(path);
    }
    GdipDeleteGraphics(g);
}

unsafe fn box_fill(dc: HDC, mut r: RECT, radius: i32, border: u32, bg: u32) {
    if border != bg {
        rounded(dc, r, radius, border);
        let edge = px(1).max(1);
        InflateRect(&mut r, -edge, -edge);
        rounded(dc, r, radius - edge, bg);
    } else {
        rounded(dc, r, radius, bg);
    }
}

unsafe fn tick(dc: HDC, r: RECT) {
    let mut g = null_mut();
    if GdipCreateFromHDC(dc, &mut g) != 0 {
        return;
    }
    GdipSetSmoothingMode(g, SmoothingModeAntiAlias);
    let mut pen = null_mut();
    let scale = (r.right - r.left) as f32 / 16.;
    if GdipCreatePen1(0xffffffff, 1.8 * scale, UnitPixel, &mut pen) == 0 {
        GdipSetPenLineCap197819(pen, LineCapRound, LineCapRound, DashCapRound);
        GdipSetPenLineJoin(pen, LineJoinRound);
        let points = [(4.2, 8.3), (6.8, 10.9), (11.8, 5.3)]
            .map(|(x, y)| PointF { X: r.left as f32 + x * scale - 0.5, Y: r.top as f32 + y * scale - 0.5 });
        GdipDrawLines(g, pen, points.as_ptr(), 3);
        GdipDeletePen(pen);
    }
    GdipDeleteGraphics(g);
}

unsafe fn text(dc: HDC, h: HWND, r: RECT, kind: usize, color: u32) {
    let mut s = vec![0u16; GetWindowTextLengthW(h) as usize + 1];
    let n = GetWindowTextW(h, s.as_mut_ptr(), s.len() as i32);
    s.truncate(n.max(0) as usize);
    let style = match kind {
        TITLE => 3,
        BUTTON | PRIMARY | SECONDARY | ERROR_TEXT => 2,
        NOTE | WARN => 1,
        _ => 0,
    };
    // Keep the verb in front of the file name.
    let keep = if kind == STATUS { s.iter().position(|&c| c == 32).map_or(0, |i| i + 1) } else { 0 };
    let s = shorten(dc, style, s, r.right - r.left, keep);
    let space = r.right - r.left - width(dc, style, &s);
    let mut x = r.left
        + match kind {
            BUTTON | PRIMARY | SECONDARY => space / 2,
            PERCENT => space,
            _ => 0,
        };
    // Both fonts share the baseline of the western one.
    let mut metrics = zeroed();
    SelectObject(dc, UI.get().fonts[style][0]);
    GetTextMetricsW(dc, &mut metrics);
    let baseline = r.top + (r.bottom - r.top - metrics.tmHeight) / 2 + metrics.tmAscent;
    SetBkMode(dc, TRANSPARENT as i32);
    SetTextColor(dc, bgr(color));
    SetTextAlign(dc, TA_BASELINE);
    runs(dc, style, &s, |start, len, w, font| {
        SelectObject(dc, font);
        TextOutW(dc, x, baseline, s[start..].as_ptr(), len as i32);
        x += w;
    });
}

unsafe fn face(dc: HDC, h: HWND, mut r: RECT, kind: usize) {
    let enabled = IsWindowEnabled(h) != 0;
    let disabled_text = 0xa9acb1;
    if kind == CHECK {
        let side = px(16);
        let y = (r.bottom - side) / 2;
        let b = RECT { left: 0, top: y, right: side, bottom: y + side };
        let checked = SendMessageW(h, BM_GETCHECK, 0, 0) != 0;
        if checked {
            rounded(dc, b, px(4), if enabled { INK } else { disabled_text });
            tick(dc, b);
        } else {
            box_fill(dc, b, px(4), 0x8a8e95, WHITE);
        }
        r.left = px(24);
        text(dc, h, r, kind, if enabled { TEXT } else { disabled_text });
        return;
    }
    let mut pt = zeroed();
    GetCursorPos(&mut pt);
    ScreenToClient(h, &mut pt);
    let hover = PtInRect(&r, pt) != 0;
    let down = SendMessageW(h, BM_GETSTATE, 0, 0) & BST_PUSHED as isize != 0;
    let (bg, border, fg) = if !enabled && kind == PRIMARY {
        (0xefeeec, 0xefeeec, disabled_text)
    } else if !enabled {
        (WHITE, 0xe8e7e5, disabled_text)
    } else if kind == PRIMARY {
        let c = if down {
            0x0e0f11
        } else if hover {
            0x34363b
        } else {
            INK
        };
        (c, c, WHITE)
    } else if down {
        (0xebeae8, 0xbdbdb7, TEXT)
    } else if hover {
        (0xf5f4f2, 0xbdbdb7, TEXT)
    } else {
        (WHITE, BORDER, TEXT)
    };
    box_fill(dc, r, px(8), border, bg);
    text(dc, h, r, kind, fg);
}

unsafe fn focus_ring(dc: HDC, parent: HWND, outer: bool) {
    let focus = GetFocus();
    if focus.is_null()
        || GetParent(focus) != parent
        || GetDlgItem(focus, window::FACE_ID).is_null()
        || SendMessageW(focus, WM_QUERYUISTATE, 0, 0) & UISF_HIDEFOCUS as isize != 0
    {
        return;
    }
    let mut r = zeroed();
    GetWindowRect(focus, &mut r);
    MapWindowPoints(null_mut(), parent, (&mut r as *mut RECT).cast(), 2);
    let check = GetWindowLongW(focus, GWL_STYLE) & BS_TYPEMASK == BS_AUTOCHECKBOX;
    let radius = if check { 4 } else { 8 };
    InflateRect(&mut r, px(4), px(4));
    rounded(dc, r, px(radius + 4), BLUE);
    InflateRect(&mut r, -px(2), -px(2));
    rounded(dc, r, px(radius + 2), if outer { FOOT } else { PAGE });
}

pub unsafe fn paint(h: HWND, target: HDC, kind: usize, data: usize) {
    let mut r = zeroed();
    if target.is_null() || GetClientRect(h, &mut r) == 0 || r.right <= 0 || r.bottom <= 0 {
        return;
    }
    let dc = CreateCompatibleDC(target);
    let bitmap = CreateCompatibleBitmap(target, r.right, r.bottom);
    if dc.is_null() || bitmap.is_null() {
        DeleteDC(dc);
        DeleteObject(bitmap);
        return;
    }
    let old = SelectObject(dc, bitmap);
    let footer = kind == FACE && matches!(data, PRIMARY | SECONDARY);
    fill(dc, r, if footer { FOOT } else { PAGE });
    match kind {
        OUTER => {
            let ui = UI.get();
            if !ui.png.is_null() {
                let mut g = null_mut();
                if GdipCreateFromHDC(dc, &mut g) == 0 {
                    GdipSetInterpolationMode(g, InterpolationModeHighQualityBicubic);
                    GdipSetPixelOffsetMode(g, PixelOffsetModeHalf);
                    GdipDrawImageRectI(g, ui.png, px(28), px(8), px(48), px(48));
                    GdipDeleteGraphics(g);
                }
            } else if !ui.icon.is_null() {
                DrawIconEx(dc, px(28), px(8), ui.icon, px(48), px(48), 0, null_mut(), DI_NORMAL);
            }
            if ui.footer {
                let mut foot = r;
                foot.top = px(197);
                fill(dc, foot, FOOT);
                foot.bottom = foot.top + px(1);
                fill(dc, foot, 0xf1f0ee);
                focus_ring(dc, h, true);
            }
        }
        INNER => focus_ring(dc, h, false),
        FRAME => {
            let focused = GetFocus() == data as HWND;
            box_fill(dc, r, px(8), if focused { BLUE } else { BORDER }, WHITE);
        }
        FACE => face(dc, GetParent(h), r, data),
        BAR => {
            rounded(dc, r, px(2), 0xefeeec);
            let mut done = r;
            done.right = (r.right as f32 * window::fraction(h)).round() as i32;
            rounded(dc, done, px(2), INK);
        }
        _ => {
            let mut area = r;
            let color = match kind {
                KEY | PERCENT | STATUS => 0x666a70,
                NOTE => 0x7b7f86,
                WARN => 0x905300,
                HINT => 0x3c3f45,
                ERROR_TEXT => {
                    let dot = RECT { left: 0, top: px(6), right: px(8), bottom: px(14) };
                    rounded(dc, dot, px(4), 0xe5483a);
                    area.left = px(16);
                    0xc42b1c
                }
                _ => TEXT,
            };
            text(dc, h, area, kind, color);
        }
    }
    BitBlt(target, 0, 0, r.right, r.bottom, dc, 0, 0, SRCCOPY);
    SelectObject(dc, old);
    DeleteObject(bitmap);
    DeleteDC(dc);
}
