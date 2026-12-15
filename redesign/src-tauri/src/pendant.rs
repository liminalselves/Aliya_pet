//! Windows 鼠标吊坠：光标尾部锚点检测与跨显示器跟随。

#[cfg(windows)]
use serde_json::json;
#[cfg(windows)]
use std::collections::HashMap;
#[cfg(windows)]
use tauri::{Emitter, Manager};

/// 当前光标「尾部」相对热点的偏移（物理 px）：光标位图里最下面一行可见像素的中点。
/// 箭头是箭杆末端，I 形是底端；随光标形状、系统光标大小和 DPI 自动适配。
/// 结果按光标句柄 LRU 缓存；读取失败返回 (0, 0)，即挂在热点上。
#[cfg(windows)]
fn cursor_tail_offset(
    cache: &mut HashMap<isize, ((i32, i32), u64)>,
    tick: &mut u64,
) -> (i32, i32) {
    use windows_sys::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO,
        BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetCursorInfo, GetIconInfo, CURSORINFO, CURSOR_SHOWING, ICONINFO,
    };
    let mut ci: CURSORINFO = unsafe { std::mem::zeroed() };
    ci.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
    if unsafe { GetCursorInfo(&mut ci) } == 0
        || ci.flags & CURSOR_SHOWING == 0
        || ci.hCursor.is_null()
    {
        return (0, 0);
    }
    let key = ci.hCursor as isize;
    *tick = tick.wrapping_add(1);
    if let Some((v, last_used)) = cache.get_mut(&key) {
        *last_used = *tick;
        return *v;
    }
    let mut info: ICONINFO = unsafe { std::mem::zeroed() };
    if unsafe { GetIconInfo(ci.hCursor, &mut info) } == 0 {
        return (0, 0);
    }
    let read = |bmp: HBITMAP| -> Option<(i32, i32, Vec<u8>)> {
        if bmp.is_null() {
            return None;
        }
        let mut b: BITMAP = unsafe { std::mem::zeroed() };
        if unsafe {
            GetObjectW(
                bmp as _,
                std::mem::size_of::<BITMAP>() as i32,
                (&mut b as *mut BITMAP).cast(),
            )
        } == 0
        {
            return None;
        }
        let (w, h) = (b.bmWidth, b.bmHeight);
        if w <= 0 || h <= 0 || w > 1024 || h > 2048 {
            return None;
        }
        let mut bmi: BITMAPINFO = unsafe { std::mem::zeroed() };
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w,
            biHeight: -h,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB,
            ..unsafe { std::mem::zeroed() }
        };
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let dc = unsafe { GetDC(std::ptr::null_mut()) };
        let lines = unsafe {
            GetDIBits(
                dc,
                bmp,
                0,
                h as u32,
                buf.as_mut_ptr().cast(),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        };
        unsafe { ReleaseDC(std::ptr::null_mut(), dc) };
        (lines == h).then_some((w, h, buf))
    };
    let mask = read(info.hbmMask);
    let color = read(info.hbmColor);
    unsafe {
        if !info.hbmMask.is_null() {
            DeleteObject(info.hbmMask as _);
        }
        if !info.hbmColor.is_null() {
            DeleteObject(info.hbmColor as _);
        }
    }
    let Some((mw, mh, mbuf)) = mask else {
        return (0, 0);
    };
    // 零拷贝扫描：直接从底行向上找首个和最后一个可见像素，避免位图克隆与逐行 Vec 分配。
    let mut result = (0, 0);
    match &color {
        Some((cw, ch, cbuf)) => {
            let (cw, ch) = (*cw, *ch);
            let has_alpha = cbuf.chunks_exact(4).any(|p| p[3] != 0);
            for y in (0..ch).rev() {
                let mut first = None;
                let mut last = 0;
                for x in 0..cw {
                    let vis = if has_alpha {
                        cbuf[((y * cw + x) * 4 + 3) as usize] > 16
                    } else {
                        y < mh && x < mw && mbuf[((y * mw + x) * 4) as usize] == 0
                    };
                    if vis {
                        if first.is_none() {
                            first = Some(x);
                        }
                        last = x;
                    }
                }
                if let Some(fx) = first {
                    result = (
                        (fx + last) / 2 - info.xHotspot as i32,
                        y - info.yHotspot as i32,
                    );
                    break;
                }
            }
        }
        None => {
            let h = mh / 2;
            for y in (0..h).rev() {
                let mut first = None;
                let mut last = 0;
                for x in 0..mw {
                    let and = mbuf[((y * mw + x) * 4) as usize];
                    let xor = mbuf[(((y + h) * mw + x) * 4) as usize];
                    if and == 0 || xor != 0 {
                        if first.is_none() {
                            first = Some(x);
                        }
                        last = x;
                    }
                }
                if let Some(fx) = first {
                    result = (
                        (fx + last) / 2 - info.xHotspot as i32,
                        y - info.yHotspot as i32,
                    );
                    break;
                }
            }
        }
    }
    // 动画光标会不断换句柄：超限时仅淘汰最久未用的一条（LRU），不整表清空导致尖峰。
    if cache.len() >= 128 {
        if let Some(&oldest) = cache
            .iter()
            .min_by_key(|(_, &(_, t))| t)
            .map(|(k, _)| k)
        {
            cache.remove(&oldest);
        }
    }
    cache.insert(key, (result, *tick));
    result
}

/// 鼠标吊坠：窗口铺满光标所在的显示器，只在换屏时移动；页面按光标屏幕坐标自行绘制。
/// 返回吊坠窗口当前是否可见，供轮询线程决定空闲退避。
#[cfg(windows)]
pub fn follow_pendant(
    app: &tauri::AppHandle,
    handles: &mut HashMap<&'static str, isize>,
    last: &mut Option<(i32, i32)>,
    tails: &mut HashMap<isize, ((i32, i32), u64)>,
    tail_tick: &mut u64,
    pt: windows_sys::Win32::Foundation::POINT,
) -> bool {
    use windows_sys::Win32::Graphics::Gdi::{
        GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsWindowVisible, SetWindowPos, SWP_NOACTIVATE, SWP_NOOWNERZORDER,
        SWP_NOZORDER,
    };
    let hwnd = match handles.get("pendant") {
        Some(&h) => h,
        None => {
            let Some(win) = app.get_webview_window("pendant") else {
                return false;
            };
            let Ok(h) = win.hwnd() else { return false };
            handles.insert("pendant", h.0 as isize);
            h.0 as isize
        }
    };
    if unsafe { IsWindowVisible(hwnd as _) } == 0 {
        *last = None;
        return false;
    }
    let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
    let monitor = unsafe { MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST) };
    if unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 {
        return true;
    }
    let m = info.rcMonitor;
    let (x, y, w, h) = (m.left, m.top, m.right - m.left, m.bottom - m.top);
    let mut r = windows_sys::Win32::Foundation::RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    if unsafe { GetWindowRect(hwnd as _, &mut r) } == 0 {
        return true;
    }
    if (r.left, r.top, r.right - r.left, r.bottom - r.top) != (x, y, w, h) {
        unsafe {
            SetWindowPos(
                hwnd as _,
                std::ptr::null_mut(),
                x,
                y,
                w,
                h,
                SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER,
            );
        }
        *last = None; // 换屏后必须重发，页面据新原点复位
    }
    // 绳子挂在光标尾部；与窗口原点一起发出（物理 px），页面据此把人物画回屏幕坐标。
    let (ox, oy) = cursor_tail_offset(tails, tail_tick);
    let anchor = (pt.x + ox, pt.y + oy);
    if *last != Some(anchor) {
        *last = Some(anchor);
        let _ = app.emit_to(
            "pendant",
            "pendant-cursor",
            json!({ "x": anchor.0, "y": anchor.1, "wx": x, "wy": y }),
        );
    }
    true
}
