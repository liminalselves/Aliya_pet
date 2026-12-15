//! 透明区域鼠标穿透命中掩码与 Windows 光标轮询线程。

use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager};

/// 前端上报的像素占用掩码：透明区域鼠标穿透的命中表。
/// 前端随掩码捎带参考矩形（物理像素）；Windows 命中优先使用当前原生矩形。
/// pet 上报角色剪影；chat 上报面板/输入框矩形，各自独立判定。
/// 内部按 1 bit/格紧缩存储（LSB-first），相对 1 byte/格节省 8× 内存与传输开销。
pub struct HitMask {
    cols: u32,
    rows: u32,
    /// 位打包像素掩码：第 idx 格对应 `(bits[idx >> 3] >> (idx & 7)) & 1`。
    bits: Vec<u8>,
    /// 指针按下期间（拖动/抚摸）强制可交互，防止穿透打断事件流。
    interacting: bool,
    /// 持久覆盖仅供 pet；不受动态掩码更新、手势锁或 TTL 影响。
    full_click_through: bool,
    /// 关闭覆盖后若没有新鲜剪影，安全穿透直到下一份真实 Alpha 掩码到达。
    awaiting_alpha: bool,
    /// 聊天入口的归一化客户区矩形，与人物 Alpha 分离；完全穿透时仅此按钮可点击。
    launcher_rect: Option<[f64; 4]>,
    /// 静态界面（chat）：掩码长期有效，不做陈旧回退；动态剪影（pet）陈旧即回退可交互。
    sticky: bool,
    win_x: i32,
    win_y: i32,
    win_w: i32,
    win_h: i32,
    /// 掩码覆盖的客户区内矩形（物理 px，(x, y, w, h)）；None = 整个窗口。
    /// 区域外一律穿透，掩码陈旧时也只把区域内回退为可交互，透明大窗不吞点击。
    region: Option<(i32, i32, i32, i32)>,
    /// 最近一次收到有效上报的时刻；None 表示尚未上报（即视为陈旧），
    /// 避免在 Windows 冷启动 <1 小时内对 `Instant::now()` 做减法触发下溢 panic。
    updated: Option<std::time::Instant>,
}

impl Default for HitMask {
    fn default() -> Self {
        Self {
            cols: 0,
            rows: 0,
            bits: Vec::new(),
            interacting: false,
            full_click_through: false,
            awaiting_alpha: false,
            launcher_rect: None,
            sticky: false,
            win_x: 0,
            win_y: 0,
            win_w: 0,
            win_h: 0,
            region: None,
            updated: None,
        }
    }
}

/// 按窗口标签区分的命中掩码表（pet / chat）。
pub type HitMaskState = Arc<Mutex<HashMap<String, HitMask>>>;

/// 掩码与穿透状态的单调变更序号：轮询线程据此跳过无变化帧的加锁与重复判定。
static HIT_MASK_REV: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub fn bump_hit_mask_rev() {
    HIT_MASK_REV.fetch_add(1, std::sync::atomic::Ordering::Release);
}

fn pack_mask_bytes(cells: &[u8]) -> Vec<u8> {
    let mut bits = vec![0u8; cells.len().div_ceil(8)];
    for (i, &v) in cells.iter().enumerate() {
        if v != 0 {
            bits[i >> 3] |= 1u8 << (i & 7);
        }
    }
    bits
}

fn decode_base64(input: &str) -> Option<Vec<u8>> {
    let bytes = input.as_bytes();
    if bytes.is_empty() {
        return Some(Vec::new());
    }
    if bytes.len() % 4 != 0 {
        return None;
    }
    let val = |b: u8| -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    let last_chunk_idx = bytes.len() / 4 - 1;
    for (idx, chunk) in bytes.chunks_exact(4).enumerate() {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            } else if idx != last_chunk_idx {
                return None;
            }
        } else if chunk[3] != b'=' || idx != last_chunk_idx {
            return None;
        }
    }
    Some(out)
}

const MAX_MASK_DIM: u32 = 4096;

fn expected_bits_len_for(cols: u32, rows: u32) -> Option<usize> {
    if cols == 0 || rows == 0 || cols > MAX_MASK_DIM || rows > MAX_MASK_DIM {
        return None;
    }
    let cells = (cols as usize).checked_mul(rows as usize)?;
    Some(cells.div_ceil(8))
}

impl HitMask {
    fn expected_bits_len(&self) -> Option<usize> {
        expected_bits_len_for(self.cols, self.rows)
    }

    fn apply_bits(&mut self, cols: u32, rows: u32, bits: Vec<u8>) -> bool {
        if expected_bits_len_for(cols, rows).is_some_and(|need| bits.len() == need) {
            self.cols = cols;
            self.rows = rows;
            self.bits = bits;
            true
        } else {
            false
        }
    }

    fn has_valid_mask(&self) -> bool {
        self.expected_bits_len()
            .is_some_and(|need| self.bits.len() == need)
    }

    fn is_stale(&self) -> bool {
        self.updated
            .is_none_or(|t| t.elapsed() > std::time::Duration::from_millis(1500))
    }

    fn cell_opaque(&self, idx: usize) -> Option<bool> {
        let byte_idx = idx >> 3;
        self.bits
            .get(byte_idx)
            .map(|&b| ((b >> (idx & 7)) & 1) != 0)
    }

    fn set_full_click_through(&mut self, enabled: bool) {
        if !enabled && self.full_click_through {
            self.awaiting_alpha = !self.has_valid_mask() || self.is_stale();
        }
        self.full_click_through = enabled;
        if enabled {
            self.interacting = false;
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn update_hit_mask(
    state: tauri::State<HitMaskState>,
    cols: Option<u32>,
    rows: Option<u32>,
    data: Option<Vec<u8>>,
    data_bits: Option<String>,
    interacting: bool,
    win_x: i32,
    win_y: i32,
    win_w: i32,
    win_h: i32,
    label: Option<String>,
    sticky: Option<bool>,
    region_x: Option<i32>,
    region_y: Option<i32>,
    region_w: Option<i32>,
    region_h: Option<i32>,
    launcher_rect: Option<[f64; 4]>,
) {
    if let Ok(mut map) = state.lock() {
        let m = map
            .entry(label.unwrap_or_else(|| "pet".to_string()))
            .or_default();
        let has_mask_payload =
            cols.is_some() || rows.is_some() || data.is_some() || data_bits.is_some();
        if has_mask_payload {
            let applied = match (cols, rows) {
                (Some(c), Some(r)) => {
                    if let Some(encoded) = data_bits {
                        decode_base64(&encoded)
                            .is_some_and(|decoded| m.apply_bits(c, r, decoded))
                    } else if let Some(cells) = data {
                        expected_bits_len_for(c, r).is_some()
                            && (c as usize).checked_mul(r as usize) == Some(cells.len())
                            && m.apply_bits(c, r, pack_mask_bytes(&cells))
                    } else {
                        false
                    }
                }
                _ => false,
            };
            // 畸形掩码包直接拒绝，不覆写已有 region / updated 或提前解除 awaiting_alpha。
            if !applied {
                return;
            }
        }
        m.interacting = interacting;
        m.launcher_rect =
            launcher_rect.filter(|r| r.iter().all(|v| v.is_finite()) && r[2] > 0.0 && r[3] > 0.0);
        m.sticky = sticky.unwrap_or(false);
        m.win_x = win_x;
        m.win_y = win_y;
        m.win_w = win_w;
        m.win_h = win_h;
        m.region = match (region_x, region_y, region_w, region_h) {
            (Some(x), Some(y), Some(w), Some(h)) if w > 0 && h > 0 => Some((x, y, w, h)),
            _ => None,
        };
        m.updated = Some(std::time::Instant::now());
        if m.has_valid_mask() {
            m.awaiting_alpha = false;
        }
        bump_hit_mask_rev();
    }
}

/// 仅人物窗口的持久覆盖。关闭时不调用 set_ignore_cursor_events(false)：
/// 由原来的 Alpha 命中线程决定光标处状态，绝不恢复为整个 Canvas 矩形命中。
#[tauri::command]
pub fn set_pet_click_through(state: tauri::State<HitMaskState>, enabled: bool) -> Result<(), String> {
    let mut map = state.lock().map_err(|e| e.to_string())?;
    let pet = map.entry("pet".to_string()).or_default();
    pet.set_full_click_through(enabled);
    bump_hit_mask_rev();
    Ok(())
}

/// 单个窗口在光标处的期望穿透状态；光标在窗口外返回 None（保持现状）。
#[cfg(windows)]
fn want_ignore_at(
    mask: Option<&HitMask>,
    pt: (i32, i32),
    rect: Option<(i32, i32, i32, i32)>,
) -> Option<bool> {
    let m = mask?;
    let (x, y, w, h) = rect.unwrap_or((m.win_x, m.win_y, m.win_w, m.win_h));
    if m.full_click_through || m.awaiting_alpha {
        // 原生仍仅放行聊天按钮，绝不把人物剪影或 Canvas 矩形恢复为命中区。
        // 归一化边界跟随当前原生窗口移动、缩放和 DPI，不依赖旧 IPC 屏幕坐标。
        let lx = (pt.0 as i64 - x as i64) as f64;
        let ly = (pt.1 as i64 - y as i64) as f64;
        let over_launcher = w > 0
            && h > 0
            && lx >= 0.0
            && ly >= 0.0
            && lx < w as f64
            && ly < h as f64
            && m.launcher_rect.is_some_and(|[rx, ry, rw, rh]| {
                let (bw, bh) = (rw * w as f64, rh * h as f64);
                let (px, py) = (lx - rx * w as f64, ly - ry * h as f64);
                if px < 0.0 || py < 0.0 || px >= bw || py >= bh {
                    return false;
                }
                // chat-launcher 是胶囊按钮；透明圆角也不拦截后方应用。
                let radius = bw.min(bh) / 2.0;
                let dx = px - px.clamp(radius, bw - radius);
                let dy = py - py.clamp(radius, bh - radius);
                dx * dx + dy * dy <= radius * radius
            });
        return Some(!over_launcher);
    }
    let stale = !m.sticky && m.is_stale();
    // 指针按下期间整窗接收，拖动/抚摸的事件流不被穿透打断。
    if m.interacting {
        return Some(false);
    }
    if w <= 0 || h <= 0 {
        return Some(false);
    }
    let lx = pt.0 as i64 - x as i64;
    let ly = pt.1 as i64 - y as i64;
    if lx < 0 || ly < 0 || lx >= w as i64 || ly >= h as i64 {
        return None; // 光标在窗口外：保持当前状态
    }
    // 掩码区域外（固定容量外窗的透明部分）一律穿透，陈旧时也不回退。
    let (rx, ry, rw, rh) = m.region.unwrap_or((0, 0, w, h));
    let (lx, ly) = (lx - rx as i64, ly - ry as i64);
    if lx < 0 || ly < 0 || lx >= rw as i64 || ly >= rh as i64 {
        return Some(true);
    }
    if stale || m.cols == 0 || m.rows == 0 {
        return Some(false);
    }
    let gx = ((lx as u64 * m.cols as u64) / rw as u64).min((m.cols - 1) as u64) as usize;
    let gy = ((ly as u64 * m.rows as u64) / rh as u64).min((m.rows - 1) as u64) as usize;
    let idx = gy.saturating_mul(m.cols as usize).saturating_add(gx);
    Some(!m.cell_opaque(idx).unwrap_or(true))
}

/// Windows：16ms 轮询全局光标，命中不透明像素→窗口接收事件，
/// 落在透明区域→set_ignore_cursor_events(true) 穿透到下层窗口。
/// pet 与 chat 各自独立判定；pet 掩码陈旧（>1.5s，渲染暂停等）时回退可交互，
/// chat 掩码为静态界面矩形，长期有效。
/// 同一轮询捎带向 pet 窗口广播光标位置（~33ms 节流）：
/// 视线跟随不再要求光标悬在窗口上。
#[cfg(windows)]
pub fn spawn_click_through(app: tauri::AppHandle, state: HitMaskState) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetWindowRect, IsWindowVisible};
    std::thread::spawn(move || {
        let mut ignoring: HashMap<&str, bool> = Default::default();
        let mut last_emit = (i32::MIN, i32::MIN);
        let mut last_emit_at = std::time::Instant::now();
        // 缓存窗口对象与句柄：避免 60Hz 循环内反复走 HashMap 查询或主线程往返。
        let mut windows: HashMap<&str, tauri::WebviewWindow> = Default::default();
        let mut handles: HashMap<&str, isize> = Default::default();
        let mut last_checked: HashMap<
            &str,
            ((i32, i32), Option<(i32, i32, i32, i32)>, u64, std::time::Instant),
        > = Default::default();
        let mut pendant_last: Option<(i32, i32)> = None;
        let mut cursor_tails: HashMap<isize, ((i32, i32), u64)> = Default::default();
        let mut tail_tick: u64 = 0;
        let mut sleep_ms: u64 = 16;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(sleep_ms));
            let mut pt = windows_sys::Win32::Foundation::POINT { x: 0, y: 0 };
            if unsafe { GetCursorPos(&mut pt) } == 0 {
                sleep_ms = 100;
                continue;
            }
            let pendant_visible = crate::pendant::follow_pendant(
                &app,
                &mut handles,
                &mut pendant_last,
                &mut cursor_tails,
                &mut tail_tick,
                pt,
            );
            let mut any_visible = pendant_visible;
            let rev = HIT_MASK_REV.load(std::sync::atomic::Ordering::Acquire);
            let now = std::time::Instant::now();
            for label in ["pet", "chat"] {
                let win = match windows.get(label) {
                    Some(w) => w,
                    None => match app.get_webview_window(label) {
                        Some(w) => {
                            windows.insert(label, w);
                            windows.get(label).unwrap()
                        }
                        None => continue,
                    },
                };
                let hwnd = match handles.get(label) {
                    Some(&h) => h,
                    None => match win.hwnd() {
                        Ok(h) => {
                            handles.insert(label, h.0 as isize);
                            h.0 as isize
                        }
                        Err(_) => continue,
                    },
                };
                if unsafe { IsWindowVisible(hwnd as _) } == 0 {
                    last_checked.remove(label);
                    if ignoring.insert(label, false).unwrap_or(false) {
                        let _ = win.set_ignore_cursor_events(false);
                    }
                    continue;
                }
                any_visible = true;
                if label == "pet" {
                    // 位置变化广播节流到 ~30Hz（视线不需要更高频率，每次 emit 都是一次 WebView2 IPC）；
                    // 静止时每秒补发，确保页面重载/恢复不会丢失目标。节流只延后，不丢最终位置。
                    let moved = pt.x != last_emit.0 || pt.y != last_emit.1;
                    let since = now.saturating_duration_since(last_emit_at);
                    if (moved && since >= std::time::Duration::from_millis(32))
                        || since >= std::time::Duration::from_secs(1)
                    {
                        last_emit = (pt.x, pt.y);
                        last_emit_at = now;
                        let _ = win.emit("global-mouse", json!({ "x": pt.x, "y": pt.y }));
                    }
                }
                // pet/chat 均无边框；一次原生快照避免拖动、DPI 切换时依赖过期 IPC 坐标。
                let rect = {
                    let mut r = windows_sys::Win32::Foundation::RECT {
                        left: 0,
                        top: 0,
                        right: 0,
                        bottom: 0,
                    };
                    (unsafe { GetWindowRect(hwnd as _, &mut r) } != 0)
                        .then_some((r.left, r.top, r.right - r.left, r.bottom - r.top))
                };
                // 光标、窗口几何、掩码版本号都未变化且未到 TTL 复检间隔时，跳过加锁与重复命中计算。
                if let Some(&(prev_pt, prev_rect, prev_rev, prev_at)) = last_checked.get(label) {
                    if prev_pt == (pt.x, pt.y)
                        && prev_rect == rect
                        && prev_rev == rev
                        && now.saturating_duration_since(prev_at)
                            < std::time::Duration::from_millis(400)
                    {
                        continue;
                    }
                }
                let want = if crate::hotkey::game_mode() {
                    Some(true)
                } else {
                    let Ok(map) = state.lock() else { continue };
                    want_ignore_at(map.get(label), (pt.x, pt.y), rect)
                };
                let Some(want) = want else {
                    last_checked.insert(label, ((pt.x, pt.y), rect, rev, now));
                    continue; // 光标在窗口外：保持当前状态
                };
                if ignoring.get(label).copied().unwrap_or(false) != want {
                    if win.set_ignore_cursor_events(want).is_err() {
                        continue;
                    }
                    ignoring.insert(label, want);
                    #[cfg(debug_assertions)]
                    println!("[{label}] click-through ignore = {want}");
                }
                last_checked.insert(label, ((pt.x, pt.y), rect, rev, now));
            }
            // 所有受管透明窗口均隐藏时退到 100ms 低频检测，空闲时不 60Hz 空转。
            sleep_ms = if any_visible { 16 } else { 100 };
        }
    });
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn mask() -> HitMask {
        HitMask {
            cols: 2,
            rows: 2,
            bits: pack_mask_bytes(&[0, 1, 1, 0]),
            win_x: 10,
            win_y: 20,
            win_w: 100,
            win_h: 100,
            updated: Some(std::time::Instant::now()),
            ..HitMask::default()
        }
    }

    #[test]
    fn live_geometry_follows_move_resize_and_dpi() {
        let m = mask();
        let rect = Some((321, -123, 200, 100));
        assert_eq!(want_ignore_at(Some(&m), (331, -113), rect), Some(true));
        assert_eq!(want_ignore_at(Some(&m), (431, -113), rect), Some(false));
        assert_eq!(want_ignore_at(Some(&m), (331, -33), rect), Some(false));
        assert_eq!(want_ignore_at(Some(&m), (431, -33), rect), Some(true));
        assert_eq!(want_ignore_at(Some(&m), (20, 30), rect), None);
    }

    #[test]
    fn gesture_lock_and_heartbeat_preserve_pixel_hit_policy() {
        let mut m = mask();
        m.interacting = true;
        assert_eq!(want_ignore_at(Some(&m), (20, 30), None), Some(false));
        assert_eq!(want_ignore_at(Some(&m), (-500, -500), None), Some(false));
        m.interacting = false;
        assert_eq!(want_ignore_at(Some(&m), (20, 30), None), Some(true));
        m.updated = None;
        assert_eq!(want_ignore_at(Some(&m), (20, 30), None), Some(false));
        m.updated = Some(std::time::Instant::now());
        assert_eq!(want_ignore_at(Some(&m), (20, 30), None), Some(true));
    }

    #[test]
    fn region_limits_mask_and_stale_fallback() {
        let mut m = mask();
        // 区域 = 客户区 (50,50) 起 50x50；掩码 2x2 铺在区域内。
        m.region = Some((50, 50, 50, 50));
        assert_eq!(want_ignore_at(Some(&m), (20, 30), None), Some(true), "区域外穿透");
        assert_eq!(want_ignore_at(Some(&m), (60, 70), None), Some(true), "区域内透明格");
        assert_eq!(want_ignore_at(Some(&m), (90, 70), None), Some(false), "区域内不透明格");
        m.updated = None;
        assert_eq!(want_ignore_at(Some(&m), (20, 30), None), Some(true), "陈旧时区域外仍穿透");
        assert_eq!(want_ignore_at(Some(&m), (60, 70), None), Some(false), "陈旧时区域内回退可交互");
        m.interacting = true;
        assert_eq!(want_ignore_at(Some(&m), (20, 30), None), Some(false), "按下期间整窗接收");
    }

    #[test]
    fn full_override_survives_stale_gesture_and_restores_same_alpha() {
        let mut pet = mask();
        let chat = mask();
        pet.updated = None;
        pet.interacting = true;
        pet.set_full_click_through(true);
        assert_eq!(want_ignore_at(Some(&pet), (70, 30), None), Some(true));
        assert_eq!(want_ignore_at(Some(&pet), (-500, -500), None), Some(true));
        assert_eq!(want_ignore_at(Some(&chat), (70, 30), None), Some(false));
        assert!(!pet.interacting);
        pet.set_full_click_through(false);
        pet.set_full_click_through(false);
        assert_eq!(want_ignore_at(Some(&pet), (70, 30), None), Some(true), "陈旧剪影不得恢复矩形拦截");
        pet.updated = Some(std::time::Instant::now());
        pet.awaiting_alpha = false; // update_hit_mask 收到有效真实剪影后解除等待
        assert_eq!(want_ignore_at(Some(&pet), (20, 30), None), Some(true));
        assert_eq!(want_ignore_at(Some(&pet), (70, 30), None), Some(false));
    }

    #[test]
    fn full_override_keeps_only_chat_launcher_clickable_across_dpi_and_restore() {
        let mut pet = mask();
        pet.launcher_rect = Some([0.2, 0.6, 0.6, 0.2]);
        pet.set_full_click_through(true);
        for (x, y, size) in [(10, 20, 100), (321, -123, 200)] {
            let rect = Some((x, y, size, size));
            assert_eq!(want_ignore_at(Some(&pet), (x + size / 2, y + size * 7 / 10), rect), Some(false), "按钮中心可点击");
            assert_eq!(want_ignore_at(Some(&pet), (x + size / 5, y + size * 6 / 10), rect), Some(true), "按钮透明圆角穿透");
            assert_eq!(want_ignore_at(Some(&pet), (x + size * 7 / 10, y + size / 10), rect), Some(true), "人物本体仍穿透");
            assert_eq!(want_ignore_at(Some(&pet), (x + size / 10, y + size / 10), rect), Some(true), "原透明区仍穿透");
        }
        pet.updated = None;
        pet.set_full_click_through(false);
        assert!(pet.awaiting_alpha);
        assert_eq!(want_ignore_at(Some(&pet), (60, 90), None), Some(false), "等候真实剪影时按钮不失效");
        assert_eq!(want_ignore_at(Some(&pet), (80, 30), None), Some(true));
        pet.launcher_rect = None;
        assert_eq!(want_ignore_at(Some(&pet), (60, 90), None), Some(true), "隐藏后不保留不可见命中区");
    }

    #[test]
    fn full_override_before_first_mask_stays_safe_on_restore() {
        let mut pet = HitMask::default();
        pet.set_full_click_through(true);
        assert_eq!(want_ignore_at(Some(&pet), (0, 0), None), Some(true));
        pet.set_full_click_through(false);
        assert!(pet.awaiting_alpha);
        assert_eq!(want_ignore_at(Some(&pet), (0, 0), None), Some(true));
    }

    #[test]
    fn missing_cells_are_opaque_and_outside_keeps_state() {
        let mut m = mask();
        m.bits.clear();
        assert_eq!(want_ignore_at(Some(&m), (20, 30), None), Some(false));
        assert_eq!(want_ignore_at(Some(&m), (110, 30), None), None);
        assert_eq!(want_ignore_at(None, (20, 30), None), None);
    }

    #[test]
    fn bit_packed_base64_and_default_cold_boot_safety() {
        let def = HitMask::default();
        assert!(def.is_stale());
        assert!(!def.has_valid_mask());
        // 8 个像素：0,1,0,1,1,0,0,1 -> 0b1001_1010 = 0x9A -> base64 "mg=="
        let raw = vec![0, 1, 0, 1, 1, 0, 0, 1];
        let packed = pack_mask_bytes(&raw);
        assert_eq!(packed, vec![0x9A]);
        let decoded = decode_base64("mg==").expect("valid base64");
        assert_eq!(decoded, packed);
        assert!(decode_base64("bad!").is_none());
        assert!(decode_base64("abc").is_none());
        let m = HitMask {
            cols: 4,
            rows: 2,
            bits: decoded,
            win_x: 0,
            win_y: 0,
            win_w: 40,
            win_h: 20,
            updated: Some(std::time::Instant::now()),
            ..HitMask::default()
        };
        assert!(m.has_valid_mask());
        for (i, &expected) in raw.iter().enumerate() {
            assert_eq!(m.cell_opaque(i), Some(expected != 0));
        }
        assert_eq!(decode_base64("AQID"), Some(vec![0x01, 0x02, 0x03]));
        // '=' 填充只允许出现在最后一个 4 字节块
        assert!(decode_base64("mg==AQID").is_none());
        assert!(decode_base64("AAA=AQID").is_none());
        assert!(decode_base64("mg=A").is_none());
        assert_eq!(decode_base64("AQE="), Some(vec![0x01, 0x01]));
        // 长度与 cols*rows 不匹配或维度超限时拒绝覆写原有合法掩码
        let mut guard = m;
        assert!(!guard.apply_bits(8, 8, vec![0xFF]));
        assert!(!guard.apply_bits(MAX_MASK_DIM + 1, 1, vec![0xFF; (MAX_MASK_DIM as usize + 1).div_ceil(8)]));
        assert_eq!((guard.cols, guard.rows, guard.bits.len()), (4, 2, 1));
        // 大坐标与最大合法维度组合下不溢出
        let big = HitMask {
            cols: MAX_MASK_DIM,
            rows: 1,
            bits: vec![0xFF; (MAX_MASK_DIM as usize).div_ceil(8)],
            win_x: -100_000,
            win_y: -100_000,
            win_w: 200_000,
            win_h: 200_000,
            updated: Some(std::time::Instant::now()),
            ..HitMask::default()
        };
        assert_eq!(want_ignore_at(Some(&big), (50_000, 0), None), Some(false));
    }
}
