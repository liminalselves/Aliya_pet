//! Aliya Pet 重写版：Tauri 透明桌宠壳。
//!
//! 透明无边框窗口 + 置顶 + 跳过任务栏 + 托盘菜单 + 设置窗口，
//! 全部由 Tauri/系统组件实现；窗口拖动/贴边吸附在前端手动实现
//! （原生 startDragging 的模态循环会吞掉快速拖动反应链需要的指针事件）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod chat_window;
mod screen_capture;
mod miauth;
mod window_anim;

use serde_json::json;
use std::sync::{Arc, Mutex};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager, WindowEvent,
};

/// 前端上报的像素占用掩码：透明区域鼠标穿透的命中表。
/// 前端随掩码捎带参考矩形（物理像素）；Windows 命中优先使用当前原生矩形。
/// pet 上报角色剪影；chat 上报面板/输入框矩形，各自独立判定。
/// 内部按 1 bit/格紧缩存储（LSB-first），相对 1 byte/格节省 8× 内存与传输开销。
struct HitMask {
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

/// 掩码与穿透状态的单调变更序号：轮询线程据此跳过无变化帧的加锁与重复判定。
static HIT_MASK_REV: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn bump_hit_mask_rev() {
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
    for chunk in bytes.chunks_exact(4) {
        let a = val(chunk[0])?;
        let b = val(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = val(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = val(chunk[3])?;
                out.push((c << 6) | d);
            }
        } else if chunk[3] != b'=' {
            return None;
        }
    }
    Some(out)
}

/// 按窗口标签区分的命中掩码表（pet / chat）。
/// 托盘「置顶显示」勾选项；与穿透项同为 CheckMenuItem，需包一层才能分别注册为 managed state。
struct TopMenuItem(tauri::menu::CheckMenuItem<tauri::Wry>);

type HitMaskState = Arc<Mutex<std::collections::HashMap<String, HitMask>>>;

/// 游戏模式：pet 与 chat 整窗穿透、chat 收起，桌宠不再接收任何鼠标点击，
/// 也就不会被激活抢走游戏的键盘焦点。由托盘勾选项或全局快捷键切换。
static GAME_MODE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 托盘「游戏模式」勾选项。
struct GameModeMenuItem(tauri::menu::CheckMenuItem<tauri::Wry>);

fn game_mode() -> bool {
    GAME_MODE.load(std::sync::atomic::Ordering::Relaxed)
}

/// 切换游戏模式并同步托盘勾选；开启时收起 chat，释放其持有的键盘焦点。
fn set_game_mode(app: &tauri::AppHandle, on: bool) {
    GAME_MODE.store(on, std::sync::atomic::Ordering::Relaxed);
    bump_hit_mask_rev();
    if let Some(item) = app.try_state::<GameModeMenuItem>() {
        let _ = item.0.set_checked(on);
    }
    if on {
        let _ = chat_window::hide_chat(app.clone(), app.state());
    }
    let _ = app.emit("game-mode-changed", json!({ "enabled": on }));
    #[cfg(debug_assertions)]
    println!("[game-mode] {on}");
}

#[tauri::command]
fn get_game_mode() -> bool {
    game_mode()
}

#[tauri::command]
fn set_game_mode_enabled(app: tauri::AppHandle, enabled: bool) {
    set_game_mode(&app, enabled);
}

/// 默认游戏模式快捷键；设置页可改（前端 `gameModeHotkey` 与此同值）。
const DEFAULT_GAME_MODE_HOTKEY: &str = "Ctrl+Alt+G";
/// 默认弹球模式快捷键；设置页可改（前端 `pinballModeHotkey` 与此同值）。
const DEFAULT_PINBALL_MODE_HOTKEY: &str = "Ctrl+Alt+B";

const HOTKEY_GAME_MODE: i32 = 1;
const HOTKEY_PINBALL_MODE: i32 = 2;

/// 解析快捷键文本（如 "Ctrl+Shift+F9"）为 RegisterHotKey 的 (修饰键, 虚拟键码)。
/// 主键支持 A–Z、0–9、F1–F24；字母和数字必须带修饰键，避免吞掉游戏里的普通按键。
/// 返回规范化文本供菜单显示和前端回写。
fn parse_hotkey(text: &str) -> Result<(u32, u32, String), String> {
    const MOD_ALT: u32 = 0x1;
    const MOD_CONTROL: u32 = 0x2;
    const MOD_SHIFT: u32 = 0x4;
    const MOD_WIN: u32 = 0x8;
    let parts: Vec<&str> = text.split('+').map(str::trim).collect();
    let (key, mods) = parts.split_last().filter(|(k, _)| !k.is_empty()).ok_or("快捷键为空")?;
    let mut flags = 0;
    for m in mods {
        flags |= match m.to_ascii_lowercase().as_str() {
            "ctrl" | "control" => MOD_CONTROL,
            "alt" => MOD_ALT,
            "shift" => MOD_SHIFT,
            "win" | "super" | "meta" => MOD_WIN,
            _ => return Err(format!("不支持的修饰键：{m}")),
        };
    }
    let upper = key.to_ascii_uppercase();
    let (vk, function_key) = match upper.as_bytes() {
        [c @ (b'A'..=b'Z' | b'0'..=b'9')] => (*c as u32, false),
        [b'F', digits @ ..] => match std::str::from_utf8(digits).ok().and_then(|d| d.parse::<u32>().ok()) {
            Some(n @ 1..=24) if !digits.starts_with(b"0") => (0x70 + n - 1, true), // VK_F1 = 0x70
            _ => return Err(format!("不支持的按键：{key}")),
        },
        _ => return Err(format!("不支持的按键：{key}")),
    };
    if flags == 0 && !function_key {
        return Err("字母和数字键需要搭配 Ctrl / Alt / Shift / Win".into());
    }
    let mut label = String::new();
    for (bit, name) in [(MOD_CONTROL, "Ctrl"), (MOD_ALT, "Alt"), (MOD_SHIFT, "Shift"), (MOD_WIN, "Win")] {
        if flags & bit != 0 { label.push_str(name); label.push('+'); }
    }
    label.push_str(&upper);
    Ok((flags, vk, label))
}

/// 快捷键注册线程的句柄：RegisterHotKey 与线程绑定，改键请求经通道交给该线程执行。
#[cfg(windows)]
struct HotkeyThread {
    thread_id: u32,
    requests: std::sync::mpsc::Sender<(i32, Option<(u32, u32)>, std::sync::mpsc::Sender<Result<(), String>>)>,
}

#[cfg(windows)]
const WM_HOTKEY_REQUEST: u32 = windows_sys::Win32::UI::WindowsAndMessaging::WM_APP + 1;

/// 全局快捷键线程：持有应用全局热键注册，收到 WM_HOTKEY 在主线程或向前端派发切换；
/// 收到 WM_HOTKEY_REQUEST 时按 id 先注销旧键再注册新键，结果经回执通道返回。
#[cfg(windows)]
fn spawn_hotkey_thread(app: tauri::AppHandle) -> Result<HotkeyThread, String> {
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{RegisterHotKey, UnregisterHotKey, MOD_NOREPEAT};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetMessageW, PeekMessageW, MSG, PM_NOREMOVE, WM_HOTKEY, WM_USER};
    let (req_tx, req_rx) = std::sync::mpsc::channel::<(i32, Option<(u32, u32)>, std::sync::mpsc::Sender<Result<(), String>>)>();
    let (id_tx, id_rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut msg: MSG = unsafe { std::mem::zeroed() };
        // 先建消息队列，PostThreadMessageW 才不会因队列不存在而失败。
        unsafe { PeekMessageW(&mut msg, std::ptr::null_mut(), WM_USER, WM_USER, PM_NOREMOVE) };
        let _ = id_tx.send(unsafe { GetCurrentThreadId() });
        let mut registered = std::collections::HashSet::<i32>::new();
        while unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) } > 0 {
            if msg.message == WM_HOTKEY {
                let id = msg.wParam as i32;
                let handle = app.clone();
                if id == HOTKEY_GAME_MODE {
                    let _ = app.run_on_main_thread(move || set_game_mode(&handle, !game_mode()));
                } else if id == HOTKEY_PINBALL_MODE {
                    let _ = app.emit_to("pet", "tray-action", json!({ "action": "toggle-pinball-mode" }));
                }
            } else if msg.message == WM_HOTKEY_REQUEST {
                while let Ok((id, key, reply)) = req_rx.try_recv() {
                    if registered.remove(&id) {
                        unsafe { UnregisterHotKey(std::ptr::null_mut(), id) };
                    }
                    let result = match key {
                        None => Ok(()),
                        Some((mods, vk)) => {
                            if unsafe { RegisterHotKey(std::ptr::null_mut(), id, mods | MOD_NOREPEAT, vk) } != 0 {
                                registered.insert(id);
                                Ok(())
                            } else {
                                Err(format!("快捷键已被其他程序占用（{}）", std::io::Error::last_os_error()))
                            }
                        }
                    };
                    let _ = reply.send(result);
                }
            }
        }
    });
    let thread_id = id_rx.recv_timeout(std::time::Duration::from_secs(2)).map_err(|e| e.to_string())?;
    Ok(HotkeyThread { thread_id, requests: req_tx })
}

/// 在热键线程上替换指定 ID 的注册；None 表示只注销。
#[cfg(windows)]
fn register_hotkey(thread: &HotkeyThread, id: i32, key: Option<(u32, u32)>) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::PostThreadMessageW;
    let (tx, rx) = std::sync::mpsc::channel();
    thread.requests.send((id, key, tx)).map_err(|_| "快捷键线程已退出".to_string())?;
    if unsafe { PostThreadMessageW(thread.thread_id, WM_HOTKEY_REQUEST, 0, 0) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    rx.recv_timeout(std::time::Duration::from_secs(2)).map_err(|_| "快捷键线程无响应".to_string())?
}

/// 当前生效的全局快捷键配置（单一互斥锁统一管理，避免双锁检查的 TOCTOU 竞态与互换半途失锁）。
#[derive(Default, Clone, Debug, PartialEq, Eq)]
struct HotkeyConfig {
    game: String,
    pinball: String,
}

#[derive(Default)]
struct HotkeyState(Mutex<HotkeyConfig>);
/// 托盘「弹球模式」勾选项。
struct PinballModeMenuItem(tauri::menu::CheckMenuItem<tauri::Wry>);

fn sync_hotkey_menu_label(app: &tauri::AppHandle, hotkey_id: i32, label: &str) {
    if hotkey_id == HOTKEY_GAME_MODE {
        if let Some(item) = app.try_state::<GameModeMenuItem>() {
            let _ = item.0.set_text(hotkey_menu_text("游戏模式", label));
        }
    } else if hotkey_id == HOTKEY_PINBALL_MODE {
        if let Some(item) = app.try_state::<PinballModeMenuItem>() {
            let _ = item.0.set_text(hotkey_menu_text("弹球模式", label));
        }
    }
}

fn apply_hotkey_locked(
    app: &tauri::AppHandle,
    cfg: &mut HotkeyConfig,
    hotkey_id: i32,
    hotkey: &str,
) -> Result<String, String> {
    let parsed = if hotkey.trim().is_empty() { None } else { Some(parse_hotkey(hotkey)?) };
    let label = parsed.as_ref().map(|p| p.2.clone()).unwrap_or_default();
    let other_label = if hotkey_id == HOTKEY_GAME_MODE { &cfg.pinball } else { &cfg.game };
    if !label.is_empty() && other_label == &label {
        return Err("快捷键与另一个模式冲突，请换一个组合".into());
    }
    let current = if hotkey_id == HOTKEY_GAME_MODE { &mut cfg.game } else { &mut cfg.pinball };
    if *current == label {
        return Ok(label);
    }
    #[cfg(windows)]
    {
        let thread = app.try_state::<HotkeyThread>().ok_or("快捷键线程未启动")?;
        if let Err(error) = register_hotkey(&thread, hotkey_id, parsed.as_ref().map(|p| (p.0, p.1))) {
            // 恢复原快捷键，失败的改动不让旧键也失效。
            let old = (!current.is_empty()).then(|| parse_hotkey(current).ok()).flatten();
            let _ = register_hotkey(&thread, hotkey_id, old.map(|p| (p.0, p.1)));
            return Err(error);
        }
    }
    *current = label.clone();
    sync_hotkey_menu_label(app, hotkey_id, &label);
    Ok(label)
}

/// 设置游戏模式快捷键（空串 = 不使用快捷键）。注册失败时保留原快捷键并返回错误；
/// 成功返回规范化文本，同步托盘菜单文字。值未变时不重复注册。
#[tauri::command]
fn set_game_mode_hotkey(app: tauri::AppHandle, hotkey: String) -> Result<String, String> {
    let state = app.state::<HotkeyState>();
    let mut cfg = state.0.lock().map_err(|e| e.to_string())?;
    apply_hotkey_locked(&app, &mut cfg, HOTKEY_GAME_MODE, &hotkey)
}

/// 设置弹球模式快捷键（空串 = 不使用快捷键）。
#[tauri::command]
fn set_pinball_mode_hotkey(app: tauri::AppHandle, hotkey: String) -> Result<String, String> {
    let state = app.state::<HotkeyState>();
    let mut cfg = state.0.lock().map_err(|e| e.to_string())?;
    apply_hotkey_locked(&app, &mut cfg, HOTKEY_PINBALL_MODE, &hotkey)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum HotkeySyncStep {
    Game(String),
    Pinball(String),
}

/// 规划双快捷键同步顺序：避免启动从默认键切换到已保存键（或互换快捷键）时被中间态冲突拦截。
fn plan_hotkey_sync(
    cur_game: &str,
    cur_pinball: &str,
    next_game: &str,
    next_pinball: &str,
) -> Result<Vec<HotkeySyncStep>, String> {
    if !next_game.is_empty() && next_game == next_pinball {
        return Err("快捷键与另一个模式冲突，请换一个组合".into());
    }
    if !next_game.is_empty() && next_game == cur_pinball {
        if !next_pinball.is_empty() && next_pinball == cur_game {
            return Ok(vec![
                HotkeySyncStep::Pinball(String::new()),
                HotkeySyncStep::Game(next_game.to_string()),
                HotkeySyncStep::Pinball(next_pinball.to_string()),
            ]);
        }
        return Ok(vec![
            HotkeySyncStep::Pinball(next_pinball.to_string()),
            HotkeySyncStep::Game(next_game.to_string()),
        ]);
    }
    Ok(vec![
        HotkeySyncStep::Game(next_game.to_string()),
        HotkeySyncStep::Pinball(next_pinball.to_string()),
    ])
}

/// 成对同步游戏模式与弹球模式快捷键（启动加载设置 / 批量设置变更用）。
/// 全程持同一互斥锁执行，任一步注册失败时自动回滚至原绑定，避免互换中途丢失快捷键。
#[tauri::command]
fn sync_mode_hotkeys(
    app: tauri::AppHandle,
    game_hotkey: String,
    pinball_hotkey: String,
) -> Result<(), String> {
    let parse_opt = |raw: &str| -> Result<String, String> {
        if raw.trim().is_empty() {
            Ok(String::new())
        } else {
            parse_hotkey(raw).map(|p| p.2)
        }
    };
    let next_g = parse_opt(&game_hotkey)?;
    let next_b = parse_opt(&pinball_hotkey)?;
    let state = app.state::<HotkeyState>();
    let mut cfg = state.0.lock().map_err(|e| e.to_string())?;
    let prev = cfg.clone();
    let steps = plan_hotkey_sync(&prev.game, &prev.pinball, &next_g, &next_b)?;
    for step in steps {
        let res = match step {
            HotkeySyncStep::Game(v) => apply_hotkey_locked(&app, &mut cfg, HOTKEY_GAME_MODE, &v),
            HotkeySyncStep::Pinball(v) => apply_hotkey_locked(&app, &mut cfg, HOTKEY_PINBALL_MODE, &v),
        };
        if let Err(err) = res {
            // 原子回滚到同步前配置，避免互换第一步清键后失败导致原热键失效。
            if let Ok(rollback) = plan_hotkey_sync(&cfg.game, &cfg.pinball, &prev.game, &prev.pinball) {
                for rb in rollback {
                    let _ = match rb {
                        HotkeySyncStep::Game(v) => apply_hotkey_locked(&app, &mut cfg, HOTKEY_GAME_MODE, &v),
                        HotkeySyncStep::Pinball(v) => apply_hotkey_locked(&app, &mut cfg, HOTKEY_PINBALL_MODE, &v),
                    };
                }
            }
            return Err(err);
        }
    }
    Ok(())
}

fn hotkey_menu_text(title: &str, hotkey: &str) -> String {
    if hotkey.is_empty() { title.into() } else { format!("{title}（{hotkey}）") }
}

#[cfg(test)]
mod hotkey_tests {
    use super::{
        hotkey_menu_text, parse_hotkey, plan_hotkey_sync, HotkeySyncStep,
        DEFAULT_GAME_MODE_HOTKEY, DEFAULT_PINBALL_MODE_HOTKEY,
    };

    #[test]
    fn parses_and_normalizes_modifiers_and_keys() {
        assert_eq!(parse_hotkey("ctrl+alt+g"), Ok((0x3, b'G' as u32, "Ctrl+Alt+G".into())));
        assert_eq!(parse_hotkey("ctrl+alt+b"), Ok((0x3, b'B' as u32, "Ctrl+Alt+B".into())));
        assert_eq!(parse_hotkey("Shift + Win + 5"), Ok((0xC, b'5' as u32, "Shift+Win+5".into())));
        assert_eq!(parse_hotkey("Alt+Ctrl+F12"), Ok((0x3, 0x7B, "Ctrl+Alt+F12".into())));
        assert_eq!(parse_hotkey("F9"), Ok((0, 0x78, "F9".into())));
        assert_eq!(parse_hotkey("f24").map(|p| p.1), Ok(0x87));
    }

    #[test]
    fn default_hotkeys_are_distinct_and_valid() {
        let g = parse_hotkey(DEFAULT_GAME_MODE_HOTKEY).expect("default game mode hotkey");
        let b = parse_hotkey(DEFAULT_PINBALL_MODE_HOTKEY).expect("default pinball mode hotkey");
        assert_ne!(g.2, b.2);
        assert_eq!(hotkey_menu_text("弹球模式", ""), "弹球模式");
        assert_eq!(hotkey_menu_text("弹球模式", &b.2), "弹球模式（Ctrl+Alt+B）");
    }

    #[test]
    fn sync_plan_handles_migration_and_swap_without_intermediate_conflict() {
        // 旧版用户已将游戏模式设为 Ctrl+Alt+B，启动从默认 (Ctrl+Alt+G, Ctrl+Alt+B) 迁移
        let steps = plan_hotkey_sync("Ctrl+Alt+G", "Ctrl+Alt+B", "Ctrl+Alt+B", "")
            .expect("migration plan");
        assert_eq!(
            steps,
            vec![
                HotkeySyncStep::Pinball(String::new()),
                HotkeySyncStep::Game("Ctrl+Alt+B".into()),
            ]
        );

        // 两个快捷键互换：先清一个再重绑
        let swap = plan_hotkey_sync("Ctrl+Alt+G", "Ctrl+Alt+B", "Ctrl+Alt+B", "Ctrl+Alt+G")
            .expect("swap plan");
        assert_eq!(
            swap,
            vec![
                HotkeySyncStep::Pinball(String::new()),
                HotkeySyncStep::Game("Ctrl+Alt+B".into()),
                HotkeySyncStep::Pinball("Ctrl+Alt+G".into()),
            ]
        );

        assert!(plan_hotkey_sync("Ctrl+Alt+G", "Ctrl+Alt+B", "Ctrl+Alt+P", "Ctrl+Alt+P").is_err());
    }

    #[test]
    fn rejects_bare_letters_and_unknown_keys() {
        assert!(parse_hotkey("G").is_err());
        assert!(parse_hotkey("Ctrl+").is_err());
        assert!(parse_hotkey("Ctrl+F25").is_err());
        assert!(parse_hotkey("Ctrl+F0").is_err());
        assert!(parse_hotkey("Ctrl+F01").is_err());
        assert!(parse_hotkey("Hyper+G").is_err());
        assert!(parse_hotkey("Ctrl+Space").is_err());
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn update_hit_mask(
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
        if let (Some(c), Some(r)) = (cols, rows) {
            if let Some(encoded) = data_bits {
                if let Some(decoded) = decode_base64(&encoded) {
                    m.cols = c;
                    m.rows = r;
                    m.bits = decoded;
                }
            } else if let Some(cells) = data {
                m.cols = c;
                m.rows = r;
                m.bits = pack_mask_bytes(&cells);
            }
        }
        m.interacting = interacting;
        m.launcher_rect = launcher_rect.filter(|r| r.iter().all(|v| v.is_finite()) && r[2] > 0.0 && r[3] > 0.0);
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
fn set_pet_click_through(state: tauri::State<HitMaskState>, enabled: bool) -> Result<(), String> {
    let mut map = state.lock().map_err(|e| e.to_string())?;
    let pet = map.entry("pet".to_string()).or_default();
    pet.set_full_click_through(enabled);
    bump_hit_mask_rev();
    Ok(())
}

impl HitMask {
    fn expected_bits_len(&self) -> Option<usize> {
        let cells = (self.cols as usize).checked_mul(self.rows as usize)?;
        (cells > 0).then(|| cells.div_ceil(8))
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
        if enabled { self.interacting = false; }
    }
}

/// 单个窗口在光标处的期望穿透状态；光标在窗口外返回 None（保持现状）。
#[cfg(windows)]
fn want_ignore_at(mask: Option<&HitMask>, pt: (i32, i32), rect: Option<(i32, i32, i32, i32)>) -> Option<bool> {
    let m = mask?;
    let (x, y, w, h) = rect.unwrap_or((m.win_x, m.win_y, m.win_w, m.win_h));
    if m.full_click_through || m.awaiting_alpha {
        // 原生仍仅放行聊天按钮，绝不把人物剪影或 Canvas 矩形恢复为命中区。
        // 归一化边界跟随当前原生窗口移动、缩放和 DPI，不依赖旧 IPC 屏幕坐标。
        let lx = (pt.0 - x) as f64;
        let ly = (pt.1 - y) as f64;
        let over_launcher = w > 0 && h > 0 && lx >= 0.0 && ly >= 0.0
            && lx < w as f64 && ly < h as f64
            && m.launcher_rect.is_some_and(|[rx, ry, rw, rh]| {
                let (bw, bh) = (rw * w as f64, rh * h as f64);
                let (px, py) = (lx - rx * w as f64, ly - ry * h as f64);
                if px < 0.0 || py < 0.0 || px >= bw || py >= bh { return false; }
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
    if m.interacting { return Some(false); }
    if w <= 0 || h <= 0 { return Some(false); }
    let lx = pt.0 - x;
    let ly = pt.1 - y;
    if lx < 0 || ly < 0 || lx >= w || ly >= h {
        return None; // 光标在窗口外：保持当前状态
    }
    // 掩码区域外（固定容量外窗的透明部分）一律穿透，陈旧时也不回退。
    let (rx, ry, rw, rh) = m.region.unwrap_or((0, 0, w, h));
    let (lx, ly) = (lx - rx, ly - ry);
    if lx < 0 || ly < 0 || lx >= rw || ly >= rh {
        return Some(true);
    }
    if stale || m.cols == 0 || m.rows == 0 {
        return Some(false);
    }
    let gx = (lx as u32 * m.cols / rw as u32).min(m.cols - 1);
    let gy = (ly as u32 * m.rows / rh as u32).min(m.rows - 1);
    let idx = (gy * m.cols + gx) as usize;
    Some(!m.cell_opaque(idx).unwrap_or(true))
}

#[cfg(all(test, windows))]
mod hit_mask_tests {
    use super::*;

    fn mask() -> HitMask {
        HitMask { cols: 2, rows: 2, bits: pack_mask_bytes(&[0, 1, 1, 0]),
            win_x: 10, win_y: 20, win_w: 100, win_h: 100,
            updated: Some(std::time::Instant::now()), ..HitMask::default() }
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
        // 验证默认构造不依赖 Instant 减法，且初始视为陈旧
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
            cols: 4, rows: 2, bits: decoded,
            win_x: 0, win_y: 0, win_w: 40, win_h: 20,
            updated: Some(std::time::Instant::now()), ..HitMask::default()
        };
        assert!(m.has_valid_mask());
        for (i, &expected) in raw.iter().enumerate() {
            assert_eq!(m.cell_opaque(i), Some(expected != 0));
        }
        // 3 字节无填充 Base64 向量与前端 packHitMaskBitsBase64 对齐
        assert_eq!(decode_base64("AQID"), Some(vec![0x01, 0x02, 0x03]));
    }
}

/// Windows：16ms 轮询全局光标，命中不透明像素→窗口接收事件，
/// 落在透明区域→set_ignore_cursor_events(true) 穿透到下层窗口。
/// pet 与 chat 各自独立判定；pet 掩码陈旧（>1.5s，渲染暂停等）时回退可交互，
/// chat 掩码为静态界面矩形，长期有效。
/// 同一轮询捎带向 pet 窗口广播光标位置（~33ms 节流）：
/// 视线跟随不再要求光标悬在窗口上。
#[cfg(windows)]
fn spawn_click_through(app: tauri::AppHandle, state: HitMaskState) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorPos, GetWindowRect, IsWindowVisible};
    std::thread::spawn(move || {
        let mut ignoring: std::collections::HashMap<&str, bool> = Default::default();
        let mut last_emit = (i32::MIN, i32::MIN);
        let mut last_emit_at = std::time::Instant::now();
        // 缓存窗口对象与句柄：避免 60Hz 循环内反复走 HashMap 查询或主线程往返。
        let mut windows: std::collections::HashMap<&str, tauri::WebviewWindow> = Default::default();
        let mut handles: std::collections::HashMap<&str, isize> = Default::default();
        let mut last_checked: std::collections::HashMap<&str, ((i32, i32), Option<(i32, i32, i32, i32)>, u64, std::time::Instant)> = Default::default();
        let mut pendant_last: Option<(i32, i32)> = None;
        let mut cursor_tails: std::collections::HashMap<isize, ((i32, i32), u64)> = Default::default();
        let mut tail_tick: u64 = 0;
        let mut sleep_ms: u64 = 16;
        loop {
            std::thread::sleep(std::time::Duration::from_millis(sleep_ms));
            let mut pt = windows_sys::Win32::Foundation::POINT { x: 0, y: 0 };
            if unsafe { GetCursorPos(&mut pt) } == 0 {
                continue;
            }
            let pendant_visible = follow_pendant(&app, &mut handles, &mut pendant_last, &mut cursor_tails, &mut tail_tick, pt);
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
                        Ok(h) => { handles.insert(label, h.0 as isize); h.0 as isize }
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
                    let mut r = windows_sys::Win32::Foundation::RECT { left: 0, top: 0, right: 0, bottom: 0 };
                    (unsafe { GetWindowRect(hwnd as _, &mut r) } != 0)
                        .then_some((r.left, r.top, r.right - r.left, r.bottom - r.top))
                };
                // 光标、窗口几何、掩码版本号都未变化且未到 TTL 复检间隔时，跳过加锁与重复命中计算。
                if let Some(&(prev_pt, prev_rect, prev_rev, prev_at)) = last_checked.get(label) {
                    if prev_pt == (pt.x, pt.y)
                        && prev_rect == rect
                        && prev_rev == rev
                        && now.saturating_duration_since(prev_at) < std::time::Duration::from_millis(400)
                    {
                        continue;
                    }
                }
                last_checked.insert(label, ((pt.x, pt.y), rect, rev, now));
                let want = if game_mode() { true } else {
                    let Ok(map) = state.lock() else { continue };
                    match want_ignore_at(map.get(label), (pt.x, pt.y), rect) {
                        Some(w) => w,
                        None => continue, // 光标在窗口外：保持当前状态
                    }
                };
                if ignoring.get(label).copied().unwrap_or(false) != want
                    && win.set_ignore_cursor_events(want).is_ok()
                {
                    ignoring.insert(label, want);
                    #[cfg(debug_assertions)]
                    println!("[{label}] click-through ignore = {want}");
                }
            }
            // 所有受管透明窗口均隐藏时退到 100ms 低频检测，空闲时不 60Hz 空转。
            sleep_ms = if any_visible { 16 } else { 100 };
        }
    });
}

/// 当前光标「尾部」相对热点的偏移（物理 px）：光标位图里最下面一行可见像素的中点。
/// 箭头是箭杆末端，I 形是底端；随光标形状、系统光标大小和 DPI 自动适配。
/// 结果按光标句柄 LRU 缓存；读取失败返回 (0, 0)，即挂在热点上。
#[cfg(windows)]
fn cursor_tail_offset(
    cache: &mut std::collections::HashMap<isize, ((i32, i32), u64)>,
    tick: &mut u64,
) -> (i32, i32) {
    use windows_sys::Win32::Graphics::Gdi::{
        DeleteObject, GetDC, GetDIBits, GetObjectW, ReleaseDC, BITMAP, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HBITMAP,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetCursorInfo, GetIconInfo, CURSORINFO, CURSOR_SHOWING, ICONINFO};
    let mut ci: CURSORINFO = unsafe { std::mem::zeroed() };
    ci.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
    if unsafe { GetCursorInfo(&mut ci) } == 0 || ci.flags & CURSOR_SHOWING == 0 || ci.hCursor.is_null() {
        return (0, 0);
    }
    let key = ci.hCursor as isize;
    *tick = tick.wrapping_add(1);
    if let Some((v, last_used)) = cache.get_mut(&key) {
        *last_used = *tick;
        return *v;
    }
    let mut info: ICONINFO = unsafe { std::mem::zeroed() };
    if unsafe { GetIconInfo(ci.hCursor, &mut info) } == 0 { return (0, 0); }
    let read = |bmp: HBITMAP| -> Option<(i32, i32, Vec<u8>)> {
        if bmp.is_null() { return None; }
        let mut b: BITMAP = unsafe { std::mem::zeroed() };
        if unsafe { GetObjectW(bmp as _, std::mem::size_of::<BITMAP>() as i32, (&mut b as *mut BITMAP).cast()) } == 0 {
            return None;
        }
        let (w, h) = (b.bmWidth, b.bmHeight);
        if w <= 0 || h <= 0 || w > 1024 || h > 2048 { return None; }
        let mut bmi: BITMAPINFO = unsafe { std::mem::zeroed() };
        bmi.bmiHeader = BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB,
            ..unsafe { std::mem::zeroed() }
        };
        let mut buf = vec![0u8; (w * h * 4) as usize];
        let dc = unsafe { GetDC(std::ptr::null_mut()) };
        let lines = unsafe { GetDIBits(dc, bmp, 0, h as u32, buf.as_mut_ptr().cast(), &mut bmi, DIB_RGB_COLORS) };
        unsafe { ReleaseDC(std::ptr::null_mut(), dc) };
        (lines == h).then_some((w, h, buf))
    };
    let mask = read(info.hbmMask);
    let color = read(info.hbmColor);
    unsafe {
        if !info.hbmMask.is_null() { DeleteObject(info.hbmMask as _); }
        if !info.hbmColor.is_null() { DeleteObject(info.hbmColor as _); }
    }
    let Some((mw, mh, mbuf)) = mask else { return (0, 0) };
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
                        if first.is_none() { first = Some(x); }
                        last = x;
                    }
                }
                if let Some(fx) = first {
                    result = ((fx + last) / 2 - info.xHotspot as i32, y - info.yHotspot as i32);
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
                        if first.is_none() { first = Some(x); }
                        last = x;
                    }
                }
                if let Some(fx) = first {
                    result = ((fx + last) / 2 - info.xHotspot as i32, y - info.yHotspot as i32);
                    break;
                }
            }
        }
    }
    // 动画光标会不断换句柄：超限时仅淘汰最久未用的一条（LRU），不整表清空导致尖峰。
    if cache.len() >= 128 {
        if let Some(&oldest) = cache.iter().min_by_key(|(_, &(_, t))| t).map(|(k, _)| k) {
            cache.remove(&oldest);
        }
    }
    cache.insert(key, (result, *tick));
    result
}

/// 鼠标吊坠：窗口铺满光标所在的显示器，只在换屏时移动；页面按光标屏幕坐标自行绘制。
/// 返回吊坠窗口当前是否可见，供轮询线程决定空闲退避。
#[cfg(windows)]
fn follow_pendant(
    app: &tauri::AppHandle,
    handles: &mut std::collections::HashMap<&'static str, isize>,
    last: &mut Option<(i32, i32)>,
    tails: &mut std::collections::HashMap<isize, ((i32, i32), u64)>,
    tail_tick: &mut u64,
    pt: windows_sys::Win32::Foundation::POINT,
) -> bool {
    use windows_sys::Win32::Graphics::Gdi::{GetMonitorInfoW, MonitorFromPoint, MONITORINFO, MONITOR_DEFAULTTONEAREST};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsWindowVisible, SetWindowPos, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER,
    };
    let hwnd = match handles.get("pendant") {
        Some(&h) => h,
        None => {
            let Some(win) = app.get_webview_window("pendant") else { return false };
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
    if unsafe { GetMonitorInfoW(monitor, &mut info) } == 0 { return true; }
    let m = info.rcMonitor;
    let (x, y, w, h) = (m.left, m.top, m.right - m.left, m.bottom - m.top);
    let mut r = windows_sys::Win32::Foundation::RECT { left: 0, top: 0, right: 0, bottom: 0 };
    if unsafe { GetWindowRect(hwnd as _, &mut r) } == 0 { return true; }
    if (r.left, r.top, r.right - r.left, r.bottom - r.top) != (x, y, w, h) {
        unsafe {
            SetWindowPos(hwnd as _, std::ptr::null_mut(), x, y, w, h,
                SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER);
        }
        *last = None; // 换屏后必须重发，页面据新原点复位
    }
    // 绳子挂在光标尾部；与窗口原点一起发出（物理 px），页面据此把人物画回屏幕坐标。
    let (ox, oy) = cursor_tail_offset(tails, tail_tick);
    let anchor = (pt.x + ox, pt.y + oy);
    if *last != Some(anchor) {
        *last = Some(anchor);
        let _ = app.emit_to("pendant", "pendant-cursor", json!({ "x": anchor.0, "y": anchor.1, "wx": x, "wy": y }));
    }
    true
}

/// 开机自启注册表键：直接调用 Win32 Registry API，避免起 `reg.exe` 子进程。
#[cfg(windows)]
const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const RUN_VALUE: &str = "AliyaPet";

#[tauri::command]
fn set_auto_start(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW,
            HKEY, HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
        };
        let subkey = to_wide(RUN_SUBKEY);
        let value_name = to_wide(RUN_VALUE);
        let mut hkey: HKEY = std::ptr::null_mut();
        if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let data = to_wide(&format!("\"{}\"", exe.display()));
            let open = unsafe {
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    subkey.as_ptr(),
                    0,
                    std::ptr::null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_SET_VALUE,
                    std::ptr::null(),
                    &mut hkey,
                    std::ptr::null_mut(),
                )
            };
            if open != ERROR_SUCCESS {
                return Err(format!("RegCreateKeyExW failed: {open}"));
            }
            let set = unsafe {
                RegSetValueExW(
                    hkey,
                    value_name.as_ptr(),
                    0,
                    REG_SZ,
                    data.as_ptr().cast(),
                    (data.len() * std::mem::size_of::<u16>()) as u32,
                )
            };
            unsafe { RegCloseKey(hkey) };
            if set != ERROR_SUCCESS {
                return Err(format!("RegSetValueExW failed: {set}"));
            }
        } else {
            let open = unsafe {
                RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_SET_VALUE, &mut hkey)
            };
            if open == ERROR_SUCCESS {
                let del = unsafe { RegDeleteValueW(hkey, value_name.as_ptr()) };
                unsafe { RegCloseKey(hkey) };
                if del != ERROR_SUCCESS && del != ERROR_FILE_NOT_FOUND {
                    return Err(format!("RegDeleteValueW failed: {del}"));
                }
            }
        }
    }
    #[cfg(not(windows))]
    let _ = enabled;
    Ok(())
}

#[tauri::command]
fn get_auto_start() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE,
        };
        let subkey = to_wide(RUN_SUBKEY);
        let value_name = to_wide(RUN_VALUE);
        let mut hkey: HKEY = std::ptr::null_mut();
        if unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_QUERY_VALUE, &mut hkey) } != ERROR_SUCCESS {
            return false;
        }
        let exists = unsafe {
            RegQueryValueExW(
                hkey,
                value_name.as_ptr(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        } == ERROR_SUCCESS;
        unsafe { RegCloseKey(hkey) };
        return exists;
    }
    #[cfg(not(windows))]
    false
}

/// UTF-16 宽字符串（ShellExecuteW 入参）。
#[cfg(windows)]
fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !url.starts_with("https://") && !url.starts_with("http://") {
        return Err("only http(s) urls allowed".into());
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Shell::ShellExecuteW;
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
        let verb = to_wide("open");
        let file = to_wide(&url);
        // ShellExecuteW 直接经 shell 关联打开默认浏览器：
        // 不经 cmd /C start 的元字符解析（URL 含 & % 等会被截断/注入）。
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                verb.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        if (result as isize) <= 32 {
            return Err("ShellExecuteW failed".into());
        }
    }
    #[cfg(not(windows))]
    let _ = url;
    Ok(())
}

/// 缩放时一次性提交 pet 窗口的位置与尺寸（物理像素）。分开 set_size + set_position
/// 时窗口先沿左上角伸缩一帧，角色会先跳走再被补偿拉回。
#[tauri::command]
/// chat 按同一几何同步就位（模型局部锚点与窗口尺寸无关，缩放不需要前端重报）。
fn set_pet_bounds(app: tauri::AppHandle, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
    let pet = app.get_webview_window("pet").ok_or("pet 窗口不存在")?;
    if w == 0 || h == 0 { return Err("invalid pet bounds".into()); }
    chat_window::begin_pet_bounds(&app, chat_window::PetAnchor { x, y, w: w as i32, h: h as i32 });
    let result = apply_pet_bounds(&pet, x, y, w, h);
    chat_window::end_pet_bounds(&app);
    result
}

fn apply_pet_bounds(pet: &tauri::WebviewWindow, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER};
        let hwnd = pet.hwnd().map_err(|e| e.to_string())?;
        if unsafe { SetWindowPos(hwnd.0 as _, std::ptr::null_mut(), x, y, w as i32, h as i32,
            SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOZORDER) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
    }
    #[cfg(not(windows))]
    {
        pet.set_size(tauri::PhysicalSize::new(w, h)).map_err(|e| e.to_string())?;
        pet.set_position(tauri::PhysicalPosition::new(x, y)).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 显示预创建的设置窗口（带原生开窗动效），并按需通知页面打开指定区域。
fn show_settings_window(app: &tauri::AppHandle, target: Option<&str>) -> Result<(), String> {
    let win = app
        .get_webview_window("settings")
        .ok_or("settings 窗口未预创建")?;
    let target = target.unwrap_or("main");
    let _ = app.emit_to("settings", "settings-open", json!({ "target": target }));
    window_anim::show_window_animated(app, &win);
    Ok(())
}

#[tauri::command]
fn show_settings(app: tauri::AppHandle, target: Option<String>) -> Result<(), String> {
    show_settings_window(&app, target.as_deref())
}

/// 隐藏当前可复用的装饰窗口（settings / records / 非强制 update），走统一关窗动效。
#[tauri::command]
fn hide_window(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    update_state: tauri::State<UpdateWindowState>,
) -> Result<(), String> {
    let label = window.label();
    if !window_anim::is_animated_window(label) {
        return Err(format!("不支持动效隐藏窗口: {label}"));
    }
    if label == "update"
        && update_state
            .mandatory
            .load(std::sync::atomic::Ordering::Relaxed)
    {
        return Ok(());
    }
    window_anim::hide_window_animated(&app, &window);
    Ok(())
}

/// pet 前端回写用户的「人物完全穿透」开关；0% 的安全兜底不改变勾选。
/// CheckMenuItem 注册进 managed state，命令只同步展示值，不反向改设置。
/// pet 前端回写置顶设置（设置页改动时同步托盘勾选）；窗口置顶由前端自行应用。
#[tauri::command]
fn sync_top_menu(app: tauri::AppHandle, checked: bool) -> Result<(), String> {
    if let Some(item) = app.try_state::<TopMenuItem>() {
        item.0.set_checked(checked).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn sync_click_through_menu(
    app: tauri::AppHandle,
    checked: bool,
) -> Result<(), String> {
    if let Some(item) = app.try_state::<tauri::menu::CheckMenuItem<tauri::Wry>>() {
        item.inner().set_checked(checked).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn sync_pinball_menu(app: tauri::AppHandle, checked: bool) -> Result<(), String> {
    if let Some(item) = app.try_state::<PinballModeMenuItem>() {
        item.0.set_checked(checked).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn show_records(app: tauri::AppHandle) -> Result<(), String> {
    let win = app
        .get_webview_window("records")
        .ok_or("records 窗口未预创建")?;
    let _ = app.emit_to("records", "records-open", ());
    window_anim::show_window_animated(&app, &win);
    Ok(())
}

/// 更新窗口状态：最近一次检查结果 + 强制更新标记（关窗行为分叉依据）。
#[derive(Default)]
struct UpdateWindowState {
    payload: Mutex<Option<serde_json::Value>>,
    mandatory: std::sync::atomic::AtomicBool,
}

/// 显示预创建的更新窗口并转交 /api/check 结果：
/// `update-open` 事件即时渲染 + 暂存一份供页面（重）加载后兜底拉取。
#[tauri::command]
fn show_update(
    app: tauri::AppHandle,
    state: tauri::State<UpdateWindowState>,
    payload: serde_json::Value,
) -> Result<(), String> {
    let mandatory = payload
        .get("mandatory")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    *state.payload.lock().map_err(|e| e.to_string())? = Some(payload.clone());
    state
        .mandatory
        .store(mandatory, std::sync::atomic::Ordering::Relaxed);
    let win = app
        .get_webview_window("update")
        .ok_or("update 窗口未预创建")?;
    let _ = app.emit_to("update", "update-open", payload);
    window_anim::show_window_animated(&app, &win);
    Ok(())
}

/// 更新页面加载时兜底拉取最近一次检查结果（覆盖事件早于监听安装的时序）。
#[tauri::command]
fn current_update_payload(state: tauri::State<UpdateWindowState>) -> Option<serde_json::Value> {
    state.payload.lock().ok().and_then(|p| p.clone())
}

/// 由托盘菜单「显示 / 隐藏桌宠」切换桌宠窗口显隐。
/// chat 伴侣窗跟随 pet：pet 藏则 chat 藏，pet 现则带回之前开着的 chat。
fn toggle_pet_visibility(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("pet") {
        match w.is_visible() {
            Ok(true) => {
                chat_window::on_pet_hidden(app);
                let _ = w.hide();
            }
            _ => show_pet(app),
        }
    }
}

/// 显示桌宠并带回之前开着的 chat；已可见时不动。
fn show_pet(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("pet") {
        if w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) {
            return;
        }
        let _ = w.show();
        let _ = w.unminimize();
        chat_window::on_pet_shown(app);
    }
}

/// 单实例结果：首个实例持有命名事件并等待唤醒；后来者已通知首个实例，应直接退出。
#[cfg(windows)]
enum SingleInstance {
    Primary(Option<isize>),
    Secondary,
}

/// 单实例：按用户会话创建命名自动复位事件。事件已存在说明桌宠在运行，
/// 置位它让首个实例显示桌宠。首个实例的句柄刻意不关闭，随进程退出由系统释放。
#[cfg(windows)]
fn acquire_single_instance() -> SingleInstance {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{CreateEventW, SetEvent};
    // 开发构建单独命名，不与已安装的正式版互斥。
    let name = if cfg!(debug_assertions) {
        "Local\\top.liminalselves.aliyapet.single-instance.dev"
    } else {
        "Local\\top.liminalselves.aliyapet.single-instance"
    };
    let name: Vec<u16> = name
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe { CreateEventW(std::ptr::null(), 0, 0, name.as_ptr()) };
    // 创建失败时不阻止启动，避免事件异常让桌宠完全打不开。
    if handle.is_null() {
        return SingleInstance::Primary(None);
    }
    if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
        unsafe {
            SetEvent(handle);
            CloseHandle(handle);
        }
        return SingleInstance::Secondary;
    }
    SingleInstance::Primary(Some(handle as isize))
}

/// 首个实例等待后来者的唤醒信号，收到后在主线程显示桌宠。
#[cfg(windows)]
fn spawn_activation_listener(app: tauri::AppHandle, event: isize) {
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
    std::thread::spawn(move || loop {
        if unsafe { WaitForSingleObject(event as _, INFINITE) } != WAIT_OBJECT_0 {
            return;
        }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || show_pet(&handle));
    });
}

fn main() {
    // 快捷方式连点会并发拉起多个进程，后来者唤醒首个实例后直接退出。
    #[cfg(windows)]
    let activation_event = match acquire_single_instance() {
        SingleInstance::Primary(event) => event,
        SingleInstance::Secondary => return,
    };

    let hit_mask: HitMaskState = Arc::new(Mutex::new(std::collections::HashMap::new()));
    let hit_mask_for_setup = hit_mask.clone();

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(hit_mask)
        .manage(chat_window::ChatAnchorState::default())
        .manage(chat_window::ChatRuntimeState::default())
        .manage(miauth::MiauthState::default())
        .manage(UpdateWindowState::default())
        .manage(window_anim::WindowAnimManager::default())
        .invoke_handler(tauri::generate_handler![
            set_auto_start,
            get_auto_start,
            open_url,
            update_hit_mask,
            set_pet_click_through,
            set_pet_bounds,
            show_settings,
            hide_window,
            sync_click_through_menu,
            sync_top_menu,
            sync_pinball_menu,
            set_game_mode_hotkey,
            set_pinball_mode_hotkey,
            sync_mode_hotkeys,
            get_game_mode,
            set_game_mode_enabled,
            show_records,
            show_update,
            current_update_payload,
            chat_window::show_chat,
            chat_window::hide_chat,
            chat_window::sync_chat_anchor,
            chat_window::set_chat_state,
            chat_window::send_chat_cue,
            chat_window::chat_layout,
            chat_window::set_chat_layout,
            miauth::miauth_begin,
            miauth::miauth_end,
            screen_capture::capture_screen
        ])
        // pet 移动/缩放时让已打开的 chat 跟随；settings/records 关闭时带关窗动效隐藏复用。
        .on_window_event(|window, event| {
            if matches!(window.label(), "settings" | "records") {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if let Some(win) = window.app_handle().get_webview_window(window.label()) {
                        window_anim::hide_window_animated(window.app_handle(), &win);
                    } else {
                        let _ = window.hide();
                    }
                    return;
                }
            }
            // 更新窗口：非强制更新关闭即带关窗动效隐藏（与 settings/records 一致复用）；
            // 强制更新不可隐藏，关闭按钮视作退出应用（更新是唯一继续使用的途径）。
            if window.label() == "update" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    let state = window.app_handle().state::<UpdateWindowState>();
                    if state
                        .mandatory
                        .load(std::sync::atomic::Ordering::Relaxed)
                    {
                        window.app_handle().exit(0);
                    } else {
                        api.prevent_close();
                        if let Some(win) = window.app_handle().get_webview_window("update") {
                            window_anim::hide_window_animated(window.app_handle(), &win);
                        } else {
                            let _ = window.hide();
                        }
                    }
                    return;
                }
            }
            chat_window::handle_window_event(window.app_handle(), window.label(), event);
        })
        .setup(move |app| {
            chat_window::setup(app.handle())?;
            window_anim::setup(app.handle());
            // 吊坠跟着光标走，任何时候都不能挡住点击。
            if let Some(pendant) = app.get_webview_window("pendant") {
                let _ = pendant.set_ignore_cursor_events(true);
            }
            #[cfg(windows)]
            spawn_click_through(app.handle().clone(), hit_mask_for_setup);
            #[cfg(windows)]
            if let Some(event) = activation_event {
                spawn_activation_listener(app.handle().clone(), event);
            }
            // 托盘菜单（对齐 Flutter 版：主菜单/显示隐藏/切换尺寸/置顶/重置位置/关于/退出）
            let menu_main = MenuItem::with_id(app, "menu", "主菜单", true, None::<&str>)?;
            let show = MenuItem::with_id(app, "show", "显示 / 隐藏桌宠", true, None::<&str>)?;
            // 聊天按钮可在设置中隐藏，托盘保留固定入口。
            let chat = MenuItem::with_id(app, "chat", "打开聊天", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let cycle = MenuItem::with_id(app, "cycle_size", "切换尺寸", true, None::<&str>)?;
            // 默认勾选（与 tauri.conf.json alwaysOnTop:true 一致）
            let top =
                CheckMenuItem::with_id(app, "top", "置顶显示", true, true, None::<&str>)?;
            let reset = MenuItem::with_id(app, "reset_pos", "重置位置", true, None::<&str>)?;
            // 托盘不依赖人物命中，可切换穿透、恢复可见度或打开设置。
            let click_through =
                CheckMenuItem::with_id(app, "click_through", "人物完全穿透", true, false, None::<&str>)?;
            let game = CheckMenuItem::with_id(
                app, "game_mode", hotkey_menu_text("游戏模式", ""), true, false, None::<&str>,
            )?;
            let pinball = CheckMenuItem::with_id(
                app, "pinball_mode", hotkey_menu_text("弹球模式", ""), true, false, None::<&str>,
            )?;
            let reset_opacity =
                MenuItem::with_id(app, "reset_opacity", "恢复人物不透明度", true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let about = MenuItem::with_id(app, "about", "关于", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出桌宠", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &menu_main, &show, &chat, &sep1, &cycle, &top, &reset, &click_through,
                    &game, &pinball, &reset_opacity, &sep2, &about, &quit,
                ],
            )?;
            app.manage(click_through.clone());
            app.manage(TopMenuItem(top.clone()));
            app.manage(GameModeMenuItem(game.clone()));
            app.manage(PinballModeMenuItem(pinball.clone()));
            app.manage(HotkeyState::default());
            // 先注册默认键；pet 前端加载设置后按用户保存的快捷键替换。
            #[cfg(windows)]
            match spawn_hotkey_thread(app.handle().clone()) {
                Ok(thread) => {
                    app.manage(thread);
                    if let Err(error) = set_game_mode_hotkey(app.handle().clone(), DEFAULT_GAME_MODE_HOTKEY.into()) {
                        eprintln!("[game-mode] register default hotkey failed: {error}");
                        let _ = game.set_text(hotkey_menu_text("游戏模式", ""));
                    }
                    if let Err(error) = set_pinball_mode_hotkey(app.handle().clone(), DEFAULT_PINBALL_MODE_HOTKEY.into()) {
                        eprintln!("[pinball-mode] register default hotkey failed: {error}");
                        let _ = pinball.set_text(hotkey_menu_text("弹球模式", ""));
                    }
                }
                Err(error) => eprintln!("[hotkey] thread failed: {error}"),
            }

            let icon = app
                .default_window_icon()
                .expect("bundle.icon 必须配置托盘图标")
                .clone();

            let top_item = top.clone();
            let click_through_item = click_through.clone();
            TrayIconBuilder::new()
                .icon(icon)
                .tooltip("Aliya Pet")
                .menu(&menu)
                // 左右键都显示系统托盘菜单；桌宠显隐只由菜单项控制。
                .show_menu_on_left_click(true)
                .on_menu_event(move |app, event| match event.id().as_ref() {
                    "menu" => {
                        let _ = show_settings_window(app, None);
                    },
                    "show" => toggle_pet_visibility(app),
                    "chat" => {
                        let _ = chat_window::show_chat(app.clone(), app.state(), app.state());
                    }
                    "cycle_size" => {
                        let _ = app.emit_to(
                            "pet",
                            "tray-action",
                            json!({ "action": "cycle-size" }),
                        );
                    }
                    "top" => {
                        if let Some(w) = app.get_webview_window("pet") {
                            // muda 在派发事件前已切换勾选：读到的就是目标值，不能再次反转。
                            let new_val = top_item.is_checked().unwrap_or(true);
                            let _ = w.set_always_on_top(new_val);
                            // 同步给前端更新 localStorage 与设置窗口控件
                            let _ = app.emit_to(
                                "pet",
                                "tray-action",
                                json!({ "action": "always-on-top", "value": new_val }),
                            );
                        }
                    }
                    "reset_pos" => {
                        let _ = app.emit_to(
                            "pet",
                            "tray-action",
                            json!({ "action": "reset-position" }),
                        );
                    }
                    "click_through" => {
                        // muda 在派发事件前已切换勾选；转发目标值给 pet 保存和应用，
                        // 再由 pet 同步菜单。不能再次反转，否则每次点击都会被撤销。
                        let new_val = click_through_item.is_checked().unwrap_or(false);
                        let _ = app.emit_to(
                            "pet",
                            "tray-action",
                            json!({ "action": "full-click-through", "value": new_val }),
                        );
                    }
                    "game_mode" => {
                        // muda 已先切换勾选；按勾选值设置，不能再次反转。
                        let on = app.state::<GameModeMenuItem>().0.is_checked().unwrap_or(false);
                        set_game_mode(app, on);
                    }
                    "pinball_mode" => {
                        let on = app.state::<PinballModeMenuItem>().0.is_checked().unwrap_or(false);
                        let _ = app.emit_to(
                            "pet",
                            "tray-action",
                            json!({ "action": "pinball-mode", "value": on }),
                        );
                    }
                    "reset_opacity" => {
                        let _ = app.emit_to(
                            "pet",
                            "tray-action",
                            json!({ "action": "reset-opacity" }),
                        );
                    }
                    "about" => {
                        let _ = show_settings_window(app, Some("about"));
                    },
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("运行 Tauri 应用失败");
}
