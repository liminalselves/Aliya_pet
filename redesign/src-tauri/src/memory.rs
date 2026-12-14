//! Windows 内存占用治理：隐藏预创建 WebView2 窗口挂起/降内存目标 + 主进程工作集修剪。
//!
//! 预创建窗口（settings / records / update / chat / pendant）在隐藏态若保持活跃，
//! 会常驻大量 V8 堆、GPU 合成表面与一次性冷初始化页。本模块在窗口隐藏时切换
//! WebView2 至低内存模式并调用 `TrySuspend`，在再次显示前同步 `Resume`，
//! 并在隐藏/启动落定后请求系统修剪主进程冷工作集，不改变任何功能与窗口状态。

use tauri::{AppHandle, Manager, WebviewWindow};

/// 启动后可按可见性挂起的预创建辅助窗口（不含主桌宠 pet）。
const AUX_WINDOWS: &[&str] = &["settings", "records", "update", "chat", "pendant"];

/// 将隐藏窗口对应的 WebView2 切到低内存目标、关闭可见合成并尝试挂起渲染进程。
/// 若窗口当前仍可见则直接跳过，避免误挂起用户正在交互的界面。
pub fn suspend_window(win: &WebviewWindow) {
    if win.is_visible().unwrap_or(true) {
        return;
    }
    #[cfg(windows)]
    {
        use webview2_com::{
            Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, ICoreWebView2_3,
                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            },
            TrySuspendCompletedHandler,
        };
        use windows_core::Interface;

        let _ = win.with_webview(|wv| unsafe {
            let controller = wv.controller();
            let _ = controller.SetIsVisible(false);
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                    let _ = wv19.SetMemoryUsageTargetLevel(
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                    );
                }
                if let Ok(wv3) = core.cast::<ICoreWebView2_3>() {
                    let handler = TrySuspendCompletedHandler::create(Box::new(|_, _| Ok(())));
                    let _ = wv3.TrySuspend(&handler);
                }
            }
        });
    }
}

/// 显示窗口前立即恢复 WebView2 可见合成、解除挂起并切回正常内存目标。
pub fn resume_window(win: &WebviewWindow) {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, ICoreWebView2_3,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;

        let _ = win.with_webview(|wv| unsafe {
            let controller = wv.controller();
            let _ = controller.SetIsVisible(true);
            if let Ok(core) = controller.CoreWebView2() {
                if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                    let _ = wv19.SetMemoryUsageTargetLevel(
                        COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
                    );
                }
                if let Ok(wv3) = core.cast::<ICoreWebView2_3>() {
                    let _ = wv3.Resume();
                }
            }
        });
    }
    #[cfg(not(windows))]
    let _ = win;
}

/// 提示 Windows 内存管理器把主进程中不再活跃的冷初始化页移出活跃工作集。
pub fn trim_process_working_set() {
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Memory::SetProcessWorkingSetSizeEx;
        use windows_sys::Win32::System::Threading::GetCurrentProcess;
        unsafe {
            let _ = SetProcessWorkingSetSizeEx(GetCurrentProcess(), usize::MAX, usize::MAX, 0);
        }
    }
}

/// 延迟挂起指定标签的隐藏窗口并修剪主进程工作集（给收尾 IPC/事件留出送达窗口）。
pub fn schedule_suspend_window(app: &AppHandle, label: &'static str, delay_ms: u64) {
    let handle = app.clone();
    std::thread::spawn(move || {
        if delay_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        }
        let app_for_main = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if let Some(win) = app_for_main.get_webview_window(label) {
                if !win.is_visible().unwrap_or(true) {
                    suspend_window(&win);
                    trim_process_working_set();
                }
            }
        });
    });
}

/// 启动后等待各预创建页面完成初始加载，再挂起当前隐藏的辅助窗口并修剪冷工作集。
pub fn schedule_startup_trim(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(3500));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            for &label in AUX_WINDOWS {
                if let Some(win) = handle.get_webview_window(label) {
                    if !win.is_visible().unwrap_or(true) {
                        suspend_window(&win);
                    }
                }
            }
            trim_process_working_set();
        });
    });
}

/// 唤醒可能处于挂起态的吊坠窗口，供设置页开启吊坠前调用。
#[tauri::command]
pub fn wake_pendant(app: AppHandle) {
    if let Some(win) = app.get_webview_window("pendant") {
        resume_window(&win);
    }
}

/// 吊坠关闭并隐藏后由前端通知挂起并回收内存。
#[tauri::command]
pub fn sleep_pendant(app: AppHandle) {
    schedule_suspend_window(&app, "pendant", 250);
}
