//! 全局快捷键（游戏模式 / 弹球模式）解析、线程注册与原子同步。

use serde_json::json;
use std::sync::Mutex;
use tauri::{Emitter, Manager};

/// 游戏模式：pet 与 chat 整窗穿透、chat 收起，桌宠不再接收任何鼠标点击，
/// 也就不会被激活抢走游戏的键盘焦点。由托盘勾选项或全局快捷键切换。
static GAME_MODE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 托盘「游戏模式」勾选项。
pub struct GameModeMenuItem(pub tauri::menu::CheckMenuItem<tauri::Wry>);
/// 托盘「弹球模式」勾选项。
pub struct PinballModeMenuItem(pub tauri::menu::CheckMenuItem<tauri::Wry>);

pub fn game_mode() -> bool {
    GAME_MODE.load(std::sync::atomic::Ordering::Relaxed)
}

/// 切换游戏模式并同步托盘勾选；开启时收起 chat，释放其持有的键盘焦点。
pub fn set_game_mode(app: &tauri::AppHandle, on: bool) {
    GAME_MODE.store(on, std::sync::atomic::Ordering::Relaxed);
    crate::hit_mask::bump_hit_mask_rev();
    if let Some(item) = app.try_state::<GameModeMenuItem>() {
        let _ = item.0.set_checked(on);
    }
    if on {
        let _ = crate::chat_window::hide_chat(app.clone(), app.state());
    }
    let _ = app.emit("game-mode-changed", json!({ "enabled": on }));
    #[cfg(debug_assertions)]
    println!("[game-mode] {on}");
}

#[tauri::command]
pub fn get_game_mode() -> bool {
    game_mode()
}

#[tauri::command]
pub fn set_game_mode_enabled(app: tauri::AppHandle, enabled: bool) {
    set_game_mode(&app, enabled);
}

/// 默认游戏模式快捷键；设置页可改（前端 `gameModeHotkey` 与此同值）。
pub const DEFAULT_GAME_MODE_HOTKEY: &str = "Ctrl+Alt+G";
/// 默认弹球模式快捷键；设置页可改（前端 `pinballModeHotkey` 与此同值）。
pub const DEFAULT_PINBALL_MODE_HOTKEY: &str = "Ctrl+Alt+B";

const HOTKEY_GAME_MODE: i32 = 1;
const HOTKEY_PINBALL_MODE: i32 = 2;

/// 解析快捷键文本（如 "Ctrl+Shift+F9"）为 RegisterHotKey 的 (修饰键, 虚拟键码)。
/// 主键支持 A–Z、0–9、F1–F24；字母和数字必须带修饰键，避免吞掉游戏里的普通按键。
/// 返回规范化文本供菜单显示和前端回写。
pub fn parse_hotkey(text: &str) -> Result<(u32, u32, String), String> {
    const MOD_ALT: u32 = 0x1;
    const MOD_CONTROL: u32 = 0x2;
    const MOD_SHIFT: u32 = 0x4;
    const MOD_WIN: u32 = 0x8;
    let parts: Vec<&str> = text.split('+').map(str::trim).collect();
    let (key, mods) = parts
        .split_last()
        .filter(|(k, _)| !k.is_empty())
        .ok_or("快捷键为空")?;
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
        [b'F', digits @ ..] => match std::str::from_utf8(digits)
            .ok()
            .and_then(|d| d.parse::<u32>().ok())
        {
            Some(n @ 1..=24) if !digits.starts_with(b"0") => (0x70 + n - 1, true), // VK_F1 = 0x70
            _ => return Err(format!("不支持的按键：{key}")),
        },
        _ => return Err(format!("不支持的按键：{key}")),
    };
    if flags == 0 && !function_key {
        return Err("字母和数字键需要搭配 Ctrl / Alt / Shift / Win".into());
    }
    let mut label = String::new();
    for (bit, name) in [
        (MOD_CONTROL, "Ctrl"),
        (MOD_ALT, "Alt"),
        (MOD_SHIFT, "Shift"),
        (MOD_WIN, "Win"),
    ] {
        if flags & bit != 0 {
            label.push_str(name);
            label.push('+');
        }
    }
    label.push_str(&upper);
    Ok((flags, vk, label))
}

/// 快捷键注册线程的句柄：RegisterHotKey 与线程绑定，改键请求经通道交给该线程执行。
#[cfg(windows)]
pub struct HotkeyThread {
    thread_id: u32,
    requests:
        std::sync::mpsc::Sender<(i32, Option<(u32, u32)>, std::sync::mpsc::Sender<Result<(), String>>)>,
}

#[cfg(windows)]
const WM_HOTKEY_REQUEST: u32 = windows_sys::Win32::UI::WindowsAndMessaging::WM_APP + 1;

/// 全局快捷键线程：持有应用全局热键注册，收到 WM_HOTKEY 在主线程或向前端派发切换；
/// 收到 WM_HOTKEY_REQUEST 时按 id 先注销旧键再注册新键，结果经回执通道返回。
#[cfg(windows)]
pub fn spawn_hotkey_thread(app: tauri::AppHandle) -> Result<HotkeyThread, String> {
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, MOD_NOREPEAT,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetMessageW, PeekMessageW, MSG, PM_NOREMOVE, WM_HOTKEY, WM_USER,
    };
    let (req_tx, req_rx) = std::sync::mpsc::channel::<(
        i32,
        Option<(u32, u32)>,
        std::sync::mpsc::Sender<Result<(), String>>,
    )>();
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
                    let _ =
                        app.emit_to("pet", "tray-action", json!({ "action": "toggle-pinball-mode" }));
                }
            } else if msg.message == WM_HOTKEY_REQUEST {
                while let Ok((id, key, reply)) = req_rx.try_recv() {
                    if registered.remove(&id) {
                        unsafe { UnregisterHotKey(std::ptr::null_mut(), id) };
                    }
                    let result = match key {
                        None => Ok(()),
                        Some((mods, vk)) => {
                            if unsafe {
                                RegisterHotKey(std::ptr::null_mut(), id, mods | MOD_NOREPEAT, vk)
                            } != 0
                            {
                                registered.insert(id);
                                Ok(())
                            } else {
                                Err(format!(
                                    "快捷键已被其他程序占用（{}）",
                                    std::io::Error::last_os_error()
                                ))
                            }
                        }
                    };
                    let _ = reply.send(result);
                }
            }
        }
    });
    let thread_id = id_rx
        .recv_timeout(std::time::Duration::from_secs(2))
        .map_err(|e| e.to_string())?;
    Ok(HotkeyThread {
        thread_id,
        requests: req_tx,
    })
}

/// 在热键线程上替换指定 ID 的注册；None 表示只注销。
#[cfg(windows)]
fn register_hotkey(thread: &HotkeyThread, id: i32, key: Option<(u32, u32)>) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::PostThreadMessageW;
    let (tx, rx) = std::sync::mpsc::channel();
    thread
        .requests
        .send((id, key, tx))
        .map_err(|_| "快捷键线程已退出".to_string())?;
    if unsafe { PostThreadMessageW(thread.thread_id, WM_HOTKEY_REQUEST, 0, 0) } == 0 {
        return Err(std::io::Error::last_os_error().to_string());
    }
    rx.recv_timeout(std::time::Duration::from_secs(2))
        .map_err(|_| "快捷键线程无响应".to_string())?
}

/// 当前生效的全局快捷键配置（单一互斥锁统一管理，避免双锁检查的 TOCTOU 竞态与互换半途失锁）。
#[derive(Default, Clone, Debug, PartialEq, Eq)]
struct HotkeyConfig {
    game: String,
    pinball: String,
}

#[derive(Default)]
pub struct HotkeyState(Mutex<HotkeyConfig>);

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

fn settle_failed_hotkey_rollback(current: &mut String, restore_succeeded: bool) -> bool {
    if !restore_succeeded {
        current.clear();
        return true;
    }
    false
}

fn apply_hotkey_locked(
    app: &tauri::AppHandle,
    cfg: &mut HotkeyConfig,
    hotkey_id: i32,
    hotkey: &str,
) -> Result<String, String> {
    let parsed = if hotkey.trim().is_empty() {
        None
    } else {
        Some(parse_hotkey(hotkey)?)
    };
    let label = parsed.as_ref().map(|p| p.2.clone()).unwrap_or_default();
    let other_label = if hotkey_id == HOTKEY_GAME_MODE {
        &cfg.pinball
    } else {
        &cfg.game
    };
    if !label.is_empty() && other_label == &label {
        return Err("快捷键与另一个模式冲突，请换一个组合".into());
    }
    let current = if hotkey_id == HOTKEY_GAME_MODE {
        &mut cfg.game
    } else {
        &mut cfg.pinball
    };
    if *current == label {
        return Ok(label);
    }
    #[cfg(windows)]
    {
        let thread = app.try_state::<HotkeyThread>().ok_or("快捷键线程未启动")?;
        if let Err(error) = register_hotkey(&thread, hotkey_id, parsed.as_ref().map(|p| (p.0, p.1)))
        {
            // 恢复原快捷键，失败的改动不让旧键也失效；若恢复也失败则清空内存态并同步托盘文案。
            let old = (!current.is_empty())
                .then(|| parse_hotkey(current).ok())
                .flatten();
            let restored = match old {
                Some(p) => register_hotkey(&thread, hotkey_id, Some((p.0, p.1))).is_ok(),
                None => true,
            };
            if settle_failed_hotkey_rollback(current, restored) {
                sync_hotkey_menu_label(app, hotkey_id, "");
            }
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
pub fn set_game_mode_hotkey(app: tauri::AppHandle, hotkey: String) -> Result<String, String> {
    let state = app.state::<HotkeyState>();
    let mut cfg = state.0.lock().map_err(|e| e.to_string())?;
    apply_hotkey_locked(&app, &mut cfg, HOTKEY_GAME_MODE, &hotkey)
}

/// 设置弹球模式快捷键（空串 = 不使用快捷键）。
#[tauri::command]
pub fn set_pinball_mode_hotkey(app: tauri::AppHandle, hotkey: String) -> Result<String, String> {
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
pub fn sync_mode_hotkeys(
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
            HotkeySyncStep::Pinball(v) => {
                apply_hotkey_locked(&app, &mut cfg, HOTKEY_PINBALL_MODE, &v)
            }
        };
        if let Err(err) = res {
            // 原子回滚到同步前配置，避免互换第一步清键后失败导致原热键失效。
            if let Ok(rollback) =
                plan_hotkey_sync(&cfg.game, &cfg.pinball, &prev.game, &prev.pinball)
            {
                for rb in rollback {
                    let _ = match rb {
                        HotkeySyncStep::Game(v) => {
                            apply_hotkey_locked(&app, &mut cfg, HOTKEY_GAME_MODE, &v)
                        }
                        HotkeySyncStep::Pinball(v) => {
                            apply_hotkey_locked(&app, &mut cfg, HOTKEY_PINBALL_MODE, &v)
                        }
                    };
                }
            }
            return Err(err);
        }
    }
    Ok(())
}

pub fn hotkey_menu_text(title: &str, hotkey: &str) -> String {
    if hotkey.is_empty() {
        title.into()
    } else {
        format!("{title}（{hotkey}）")
    }
}

/// 启动时注册默认快捷键；pet 前端加载设置后按用户保存的快捷键替换。
pub fn setup_default_hotkeys(
    app: &tauri::App,
    game: &tauri::menu::CheckMenuItem<tauri::Wry>,
    pinball: &tauri::menu::CheckMenuItem<tauri::Wry>,
) {
    app.manage(HotkeyState::default());
    #[cfg(windows)]
    match spawn_hotkey_thread(app.handle().clone()) {
        Ok(thread) => {
            app.manage(thread);
            if let Err(error) =
                set_game_mode_hotkey(app.handle().clone(), DEFAULT_GAME_MODE_HOTKEY.into())
            {
                eprintln!("[game-mode] register default hotkey failed: {error}");
                let _ = game.set_text(hotkey_menu_text("游戏模式", ""));
            }
            if let Err(error) =
                set_pinball_mode_hotkey(app.handle().clone(), DEFAULT_PINBALL_MODE_HOTKEY.into())
            {
                eprintln!("[pinball-mode] register default hotkey failed: {error}");
                let _ = pinball.set_text(hotkey_menu_text("弹球模式", ""));
            }
        }
        Err(error) => eprintln!("[hotkey] thread failed: {error}"),
    }
    #[cfg(not(windows))]
    {
        let _ = (game, pinball);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        hotkey_menu_text, parse_hotkey, plan_hotkey_sync, settle_failed_hotkey_rollback,
        HotkeySyncStep, DEFAULT_GAME_MODE_HOTKEY, DEFAULT_PINBALL_MODE_HOTKEY,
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
        let steps = plan_hotkey_sync("Ctrl+Alt+G", "Ctrl+Alt+B", "Ctrl+Alt+B", "")
            .expect("migration plan");
        assert_eq!(
            steps,
            vec![
                HotkeySyncStep::Pinball(String::new()),
                HotkeySyncStep::Game("Ctrl+Alt+B".into()),
            ]
        );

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

    #[test]
    fn failed_rollback_clears_stale_hotkey_state() {
        let mut current = "Ctrl+Alt+G".to_string();
        assert!(!settle_failed_hotkey_rollback(&mut current, true));
        assert_eq!(current, "Ctrl+Alt+G");
        assert!(settle_failed_hotkey_rollback(&mut current, false));
        assert!(current.is_empty());
    }
}
