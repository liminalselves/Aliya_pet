//! Aliya Pet 重写版：Tauri 透明桌宠壳。
//!
//! 透明无边框窗口 + 置顶 + 跳过任务栏 + 托盘菜单 + 设置窗口，
//! 全部由 Tauri/系统组件实现；窗口拖动/贴边吸附在前端手动实现
//! （原生 startDragging 的模态循环会吞掉快速拖动反应链需要的指针事件）。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod chat_window;
mod hit_mask;
mod hotkey;
mod memory;
mod miauth;
mod pendant;
mod platform;
mod screen_capture;
mod tray;
mod window_anim;

pub(crate) use hotkey::{game_mode, set_game_mode};

use serde_json::json;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, WindowEvent};

/// 缩放时一次性提交 pet 窗口的位置与尺寸（物理像素）。分开 set_size + set_position
/// 时窗口先沿左上角伸缩一帧，角色会先跳走再被补偿拉回。
/// chat 按同一几何同步就位（模型局部锚点与窗口尺寸无关，缩放不需要前端重报）。
#[tauri::command]
fn set_pet_bounds(app: tauri::AppHandle, x: i32, y: i32, w: u32, h: u32) -> Result<(), String> {
    let pet = app.get_webview_window("pet").ok_or("pet 窗口不存在")?;
    if w == 0 || h == 0 {
        return Err("invalid pet bounds".into());
    }
    chat_window::begin_pet_bounds(
        &app,
        chat_window::PetAnchor {
            x,
            y,
            w: w as i32,
            h: h as i32,
        },
    );
    let result = apply_pet_bounds(&pet, x, y, w, h);
    chat_window::end_pet_bounds(&app);
    result
}

fn apply_pet_bounds(
    pet: &tauri::WebviewWindow,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            SetWindowPos, SWP_NOACTIVATE, SWP_NOOWNERZORDER, SWP_NOZORDER,
        };
        let hwnd = pet.hwnd().map_err(|e| e.to_string())?;
        if unsafe {
            SetWindowPos(
                hwnd.0 as _,
                std::ptr::null_mut(),
                x,
                y,
                w as i32,
                h as i32,
                SWP_NOACTIVATE | SWP_NOOWNERZORDER | SWP_NOZORDER,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error().to_string());
        }
    }
    #[cfg(not(windows))]
    {
        pet.set_size(tauri::PhysicalSize::new(w, h))
            .map_err(|e| e.to_string())?;
        pet.set_position(tauri::PhysicalPosition::new(x, y))
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 显示预创建的设置窗口（带原生开窗动效），并按需通知页面打开指定区域。
pub(crate) fn show_settings_window(
    app: &tauri::AppHandle,
    target: Option<&str>,
) -> Result<(), String> {
    let win = app
        .get_webview_window("settings")
        .ok_or("settings 窗口未预创建")?;
    memory::resume_window(&win);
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

#[tauri::command]
fn show_records(app: tauri::AppHandle) -> Result<(), String> {
    let win = app
        .get_webview_window("records")
        .ok_or("records 窗口未预创建")?;
    memory::resume_window(&win);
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
    memory::resume_window(&win);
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
pub(crate) fn toggle_pet_visibility(app: &tauri::AppHandle) {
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
pub(crate) fn show_pet(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("pet") {
        if w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) {
            return;
        }
        let _ = w.show();
        let _ = w.unminimize();
        chat_window::on_pet_shown(app);
    }
}

fn handle_close_requested(window: &tauri::Window, api: &tauri::CloseRequestApi) -> bool {
    let label = window.label();
    if matches!(label, "settings" | "records") {
        api.prevent_close();
        if let Some(win) = window.app_handle().get_webview_window(label) {
            window_anim::hide_window_animated(window.app_handle(), &win);
        } else {
            let _ = window.hide();
        }
        return true;
    }
    // 更新窗口：非强制更新关闭即带关窗动效隐藏；强制更新不可隐藏，关闭即退出应用。
    if label == "update" {
        let state = window.app_handle().state::<UpdateWindowState>();
        if state.mandatory.load(std::sync::atomic::Ordering::Relaxed) {
            window.app_handle().exit(0);
        } else {
            api.prevent_close();
            if let Some(win) = window.app_handle().get_webview_window("update") {
                window_anim::hide_window_animated(window.app_handle(), &win);
            } else {
                let _ = window.hide();
            }
        }
        return true;
    }
    false
}

fn main() {
    // 快捷方式连点会并发拉起多个进程，后来者唤醒首个实例后直接退出。
    #[cfg(windows)]
    let activation_event = match platform::acquire_single_instance() {
        platform::SingleInstance::Primary(event) => event,
        platform::SingleInstance::Secondary => return,
    };

    let hit_mask: hit_mask::HitMaskState = Arc::new(Mutex::new(std::collections::HashMap::new()));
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
            platform::set_auto_start,
            platform::get_auto_start,
            platform::open_url,
            hit_mask::update_hit_mask,
            hit_mask::set_pet_click_through,
            set_pet_bounds,
            show_settings,
            hide_window,
            tray::sync_click_through_menu,
            tray::sync_top_menu,
            tray::sync_pinball_menu,
            hotkey::set_game_mode_hotkey,
            hotkey::set_pinball_mode_hotkey,
            hotkey::sync_mode_hotkeys,
            hotkey::get_game_mode,
            hotkey::set_game_mode_enabled,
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
            screen_capture::capture_screen,
            memory::wake_pendant,
            memory::sleep_pendant
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if handle_close_requested(window, api) {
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
            hit_mask::spawn_click_through(app.handle().clone(), hit_mask_for_setup);
            #[cfg(windows)]
            if let Some(event) = activation_event {
                platform::spawn_activation_listener(app.handle().clone(), event);
            }
            tray::setup_tray(app)?;
            memory::schedule_startup_trim(app.handle().clone());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("运行 Tauri 应用失败");
}
