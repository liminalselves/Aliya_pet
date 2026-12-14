//! 系统托盘菜单构建、勾选项同步命令与菜单事件分发。

use crate::hotkey::{
    hotkey_menu_text, set_game_mode, setup_default_hotkeys, GameModeMenuItem, PinballModeMenuItem,
};
use serde_json::json;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    Emitter, Manager,
};

/// 托盘「置顶显示」勾选项；与穿透项同为 CheckMenuItem，需包一层才能分别注册为 managed state。
pub struct TopMenuItem(CheckMenuItem<tauri::Wry>);

/// pet 前端回写置顶设置（设置页改动时同步托盘勾选）；窗口置顶由前端自行应用。
#[tauri::command]
pub fn sync_top_menu(app: tauri::AppHandle, checked: bool) -> Result<(), String> {
    if let Some(item) = app.try_state::<TopMenuItem>() {
        item.0.set_checked(checked).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// pet 前端回写用户的「人物完全穿透」开关；0% 的安全兜底不改变勾选。
#[tauri::command]
pub fn sync_click_through_menu(app: tauri::AppHandle, checked: bool) -> Result<(), String> {
    if let Some(item) = app.try_state::<CheckMenuItem<tauri::Wry>>() {
        item.inner()
            .set_checked(checked)
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn sync_pinball_menu(app: tauri::AppHandle, checked: bool) -> Result<(), String> {
    if let Some(item) = app.try_state::<PinballModeMenuItem>() {
        item.0.set_checked(checked).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 创建托盘菜单、注册受管勾选项、启动默认全局快捷键并挂载点击回调。
pub fn setup_tray(app: &mut tauri::App) -> tauri::Result<()> {
    let menu_main = MenuItem::with_id(app, "menu", "主菜单", true, None::<&str>)?;
    let show = MenuItem::with_id(app, "show", "显示 / 隐藏桌宠", true, None::<&str>)?;
    // 聊天按钮可在设置中隐藏，托盘保留固定入口。
    let chat = MenuItem::with_id(app, "chat", "打开聊天", true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let cycle = MenuItem::with_id(app, "cycle_size", "切换尺寸", true, None::<&str>)?;
    // 默认勾选（与 tauri.conf.json alwaysOnTop:true 一致）
    let top = CheckMenuItem::with_id(app, "top", "置顶显示", true, true, None::<&str>)?;
    let reset = MenuItem::with_id(app, "reset_pos", "重置位置", true, None::<&str>)?;
    // 托盘不依赖人物命中，可切换穿透、恢复可见度或打开设置。
    let click_through =
        CheckMenuItem::with_id(app, "click_through", "人物完全穿透", true, false, None::<&str>)?;
    let game = CheckMenuItem::with_id(
        app,
        "game_mode",
        hotkey_menu_text("游戏模式", ""),
        true,
        false,
        None::<&str>,
    )?;
    let pinball = CheckMenuItem::with_id(
        app,
        "pinball_mode",
        hotkey_menu_text("弹球模式", ""),
        true,
        false,
        None::<&str>,
    )?;
    let reset_opacity =
        MenuItem::with_id(app, "reset_opacity", "恢复人物不透明度", true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let about = MenuItem::with_id(app, "about", "关于", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出桌宠", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &menu_main,
            &show,
            &chat,
            &sep1,
            &cycle,
            &top,
            &reset,
            &click_through,
            &game,
            &pinball,
            &reset_opacity,
            &sep2,
            &about,
            &quit,
        ],
    )?;

    app.manage(click_through.clone());
    app.manage(TopMenuItem(top.clone()));
    app.manage(GameModeMenuItem(game.clone()));
    app.manage(PinballModeMenuItem(pinball.clone()));
    setup_default_hotkeys(app, &game, &pinball);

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
                let _ = crate::show_settings_window(app, None);
            }
            "show" => crate::toggle_pet_visibility(app),
            "chat" => {
                let _ = crate::chat_window::show_chat(app.clone(), app.state(), app.state());
            }
            "cycle_size" => {
                let _ = app.emit_to("pet", "tray-action", json!({ "action": "cycle-size" }));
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
                let _ = app.emit_to("pet", "tray-action", json!({ "action": "reset-position" }));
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
                let on = app
                    .state::<GameModeMenuItem>()
                    .0
                    .is_checked()
                    .unwrap_or(false);
                set_game_mode(app, on);
            }
            "pinball_mode" => {
                let on = app
                    .state::<PinballModeMenuItem>()
                    .0
                    .is_checked()
                    .unwrap_or(false);
                let _ = app.emit_to(
                    "pet",
                    "tray-action",
                    json!({ "action": "pinball-mode", "value": on }),
                );
            }
            "reset_opacity" => {
                let _ = app.emit_to("pet", "tray-action", json!({ "action": "reset-opacity" }));
            }
            "about" => {
                let _ = crate::show_settings_window(app, Some("about"));
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;

    Ok(())
}
