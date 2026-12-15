//! Windows 内存占用治理：隐藏预创建 WebView2 窗口分层降内存/挂起 + 主进程工作集修剪。
//!
//! 预创建窗口按使用特征分为两类，避免一刀切挂起破坏低延迟打开与后台保活：
//! - `chat` / `settings`（高频交互或带托管控制台 iframe 预热保活）：隐藏时仅切
//!   `SetMemoryUsageTargetLevel(LOW)`，不关闭可见合成、不调用 `TrySuspend`，
//!   显示前恢复 `NORMAL`；
//! - `records` / `update` / `pendant`（低频/无后台保活）：隐藏时关闭可见合成并调用
//!   `TrySuspend`（由 WebView2 自动切换低内存目标，不混用 `SetMemoryUsageTargetLevel`），
//!   显示前按先 `Resume()` 后 `SetIsVisible(true)` 顺序唤醒，非 UI 线程调用时同步等待落定。

use std::sync::atomic::{AtomicU64, Ordering};
use tauri::{AppHandle, Manager, WebviewWindow};

/// 启动后可按可见性降内存/挂起的预创建辅助窗口（不含主桌宠 pet）。
const AUX_WINDOWS: &[&str] = &["settings", "records", "update", "chat", "pendant"];

/// 各辅助窗口的单调唤醒代次号（与 AUX_WINDOWS 一一对应）：
/// `resume_window` 递增代次；延迟挂起与启动修剪在调度前快照代次，主线程真正挂起前必须
/// 校验「代次未变且 `!is_visible`」，防止误挂起正在异步加载模型、尚未 `show()` 的 `pendant`。
static WINDOW_EPOCHS: [AtomicU64; 5] = [
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
    AtomicU64::new(0),
];

fn window_epoch_slot(label: &str) -> Option<&'static AtomicU64> {
    let idx = AUX_WINDOWS.iter().position(|&l| l == label)?;
    WINDOW_EPOCHS.get(idx)
}

pub(crate) fn current_epoch(label: &str) -> u64 {
    window_epoch_slot(label)
        .map(|slot| slot.load(Ordering::Acquire))
        .unwrap_or(0)
}

fn bump_epoch(label: &str) -> u64 {
    window_epoch_slot(label)
        .map(|slot| slot.fetch_add(1, Ordering::AcqRel) + 1)
        .unwrap_or(0)
}

fn should_suspend_for_epoch(label: &str, expected_epoch: u64, is_visible: bool) -> bool {
    !is_visible && current_epoch(label) == expected_epoch
}

/// 预创建辅助窗口在隐藏态的内存治理档位。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WindowSleepPolicy {
    /// 仅切低内存目标：保留 JS 定时器、合成表面与外部保活连接（chat / settings）。
    LowMemoryOnly,
    /// 关闭可见合成并 TrySuspend：由 WebView2 自行接管低内存目标（records / update / pendant）。
    Suspend,
}

/// 按窗口标签返回对应的隐藏态内存治理策略。
pub(crate) fn sleep_policy(label: &str) -> Option<WindowSleepPolicy> {
    match label {
        "chat" | "settings" => Some(WindowSleepPolicy::LowMemoryOnly),
        "records" | "update" | "pendant" => Some(WindowSleepPolicy::Suspend),
        _ => None,
    }
}

/// 判断当前线程是否就是目标窗口所属的 Win32 UI 线程。
/// 在 UI 线程上不可同步等待 `with_webview`（同属事件队列会死锁），非 UI 线程则可安全等待唤醒落定。
#[cfg(windows)]
fn is_window_ui_thread(win: &WebviewWindow) -> bool {
    use windows_sys::Win32::System::Threading::GetCurrentThreadId;
    use windows_sys::Win32::UI::WindowsAndMessaging::GetWindowThreadProcessId;

    let Ok(hwnd) = win.hwnd() else {
        return false;
    };
    unsafe {
        let win_tid = GetWindowThreadProcessId(hwnd.0 as _, std::ptr::null_mut());
        win_tid != 0 && win_tid == GetCurrentThreadId()
    }
}

/// 按发起隐藏前快照的代次将隐藏窗口降内存或挂起。
/// 若窗口当前仍可见或代次已递增（例如并发 `resume_window`）则直接跳过，
/// 避免误作用于用户正在交互或刚唤醒尚未完成 `show()` 的界面。
pub fn suspend_window_if_epoch(win: &WebviewWindow, expected_epoch: u64) {
    let Some(policy) = sleep_policy(win.label()) else {
        return;
    };
    if !should_suspend_for_epoch(win.label(), expected_epoch, win.is_visible().unwrap_or(true)) {
        return;
    }
    #[cfg(windows)]
    {
        use webview2_com::{
            Microsoft::Web::WebView2::Win32::{
                ICoreWebView2_19, ICoreWebView2_3, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            },
            TrySuspendCompletedHandler,
        };
        use windows_core::Interface;
        use windows_sys::Win32::UI::WindowsAndMessaging::IsWindowVisible;

        let label = win.label().to_string();
        let hwnd_val = win.hwnd().ok().map(|h| h.0 as isize);
        let _ = win.with_webview(move |wv| unsafe {
            // 派发到主线程期间窗口若已重新显示或已调用 resume_window，立即放弃降内存/挂起。
            let visible = hwnd_val.is_some_and(|h| IsWindowVisible(h as _) != 0);
            if !should_suspend_for_epoch(&label, expected_epoch, visible) {
                return;
            }
            let controller = wv.controller();
            match policy {
                WindowSleepPolicy::LowMemoryOnly => {
                    if let Ok(core) = controller.CoreWebView2() {
                        if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                            let _ = wv19.SetMemoryUsageTargetLevel(
                                COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
                            );
                        }
                    }
                }
                WindowSleepPolicy::Suspend => {
                    let _ = controller.SetIsVisible(false);
                    if let Ok(core) = controller.CoreWebView2() {
                        if let Ok(wv3) = core.cast::<ICoreWebView2_3>() {
                            let handler =
                                TrySuspendCompletedHandler::create(Box::new(|_, _| Ok(())));
                            let _ = wv3.TrySuspend(&handler);
                        }
                    }
                }
            }
        });
    }
    #[cfg(not(windows))]
    let _ = policy;
}

/// 显示窗口前按分层策略恢复 WebView2（`LowMemoryOnly` 恢复 NORMAL，`Suspend` 先 Resume 再恢复可见合成）。
/// 先递增窗口代次以作废所有在途的延迟挂起/启动修剪；非 UI 线程调用时同步等待主线程执行完成。
/// 返回递增后的最新代次号，供调用方或后续关闭路径做代次守卫。
pub fn resume_window(win: &WebviewWindow) -> u64 {
    let Some(policy) = sleep_policy(win.label()) else {
        return current_epoch(win.label());
    };
    let epoch = bump_epoch(win.label());
    #[cfg(windows)]
    {
        use std::sync::mpsc;
        use std::time::Duration;
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, ICoreWebView2_3, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;

        let on_ui_thread = is_window_ui_thread(win);
        let (tx, rx) = if on_ui_thread {
            (None, None)
        } else {
            let (tx, rx) = mpsc::sync_channel::<()>(1);
            (Some(tx), Some(rx))
        };

        let dispatched = win.with_webview(move |wv| {
            unsafe {
                let controller = wv.controller();
                match policy {
                    WindowSleepPolicy::LowMemoryOnly => {
                        if let Ok(core) = controller.CoreWebView2() {
                            if let Ok(wv19) = core.cast::<ICoreWebView2_19>() {
                                let _ = wv19.SetMemoryUsageTargetLevel(
                                    COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
                                );
                            }
                        }
                    }
                    WindowSleepPolicy::Suspend => {
                        if let Ok(core) = controller.CoreWebView2() {
                            if let Ok(wv3) = core.cast::<ICoreWebView2_3>() {
                                let _ = wv3.Resume();
                            }
                        }
                        let _ = controller.SetIsVisible(true);
                    }
                }
            }
            if let Some(tx) = tx {
                let _ = tx.send(());
            }
        });

        if dispatched.is_ok() {
            if let Some(rx) = rx {
                let _ = rx.recv_timeout(Duration::from_millis(500));
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (win, policy);
    epoch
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
/// 使用发起隐藏前快照的 `expected_epoch`，主线程真正挂起前校验代次未变且窗口仍隐藏。
pub fn schedule_suspend_window_if_epoch(
    app: &AppHandle,
    label: &'static str,
    delay_ms: u64,
    expected_epoch: u64,
) {
    let handle = app.clone();
    std::thread::spawn(move || {
        if delay_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        }
        let app_for_main = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            if let Some(win) = app_for_main.get_webview_window(label) {
                if should_suspend_for_epoch(label, expected_epoch, win.is_visible().unwrap_or(true)) {
                    suspend_window_if_epoch(&win, expected_epoch);
                    trim_process_working_set();
                }
            }
        });
    });
}

/// 启动后等待各预创建页面完成初始加载，再挂起当前隐藏且未被唤醒过的辅助窗口并修剪冷工作集。
pub fn schedule_startup_trim(app: AppHandle) {
    let snapshots: Vec<(&'static str, u64)> = AUX_WINDOWS
        .iter()
        .map(|&label| (label, current_epoch(label)))
        .collect();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(3500));
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            for (label, expected_epoch) in snapshots {
                if let Some(win) = handle.get_webview_window(label) {
                    if should_suspend_for_epoch(label, expected_epoch, win.is_visible().unwrap_or(true)) {
                        suspend_window_if_epoch(&win, expected_epoch);
                    }
                }
            }
            trim_process_working_set();
        });
    });
}

/// 唤醒可能处于挂起态的吊坠窗口，供设置页开启吊坠或吊坠自启加载模型前调用。
/// 返回最新唤醒代次号，供关闭时传给 `sleep_pendant` 防止跨 WebView IPC 乱序误挂起。
#[tauri::command]
pub fn wake_pendant(app: AppHandle) -> u64 {
    if let Some(win) = app.get_webview_window("pendant") {
        resume_window(&win)
    } else {
        bump_epoch("pendant")
    }
}

/// 吊坠关闭并隐藏后由前端通知挂起并回收内存；携带上次唤醒代次以拦截迟到的旧关闭消息。
#[tauri::command]
pub fn sleep_pendant(app: AppHandle, expected_epoch: Option<u64>) {
    let epoch = expected_epoch.unwrap_or_else(|| current_epoch("pendant"));
    if current_epoch("pendant") != epoch {
        return;
    }
    schedule_suspend_window_if_epoch(&app, "pendant", 250, epoch);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sleep_policy_keeps_chat_and_settings_alive_while_suspending_cold_windows() {
        assert_eq!(sleep_policy("chat"), Some(WindowSleepPolicy::LowMemoryOnly));
        assert_eq!(sleep_policy("settings"), Some(WindowSleepPolicy::LowMemoryOnly));
        assert_eq!(sleep_policy("records"), Some(WindowSleepPolicy::Suspend));
        assert_eq!(sleep_policy("update"), Some(WindowSleepPolicy::Suspend));
        assert_eq!(sleep_policy("pendant"), Some(WindowSleepPolicy::Suspend));
        assert_eq!(sleep_policy("pet"), None);
    }

    #[test]
    fn aux_windows_all_have_explicit_sleep_policy() {
        assert_eq!(AUX_WINDOWS.len(), WINDOW_EPOCHS.len());
        for &label in AUX_WINDOWS {
            assert!(sleep_policy(label).is_some(), "缺少策略: {label}");
            assert!(window_epoch_slot(label).is_some(), "缺少代次槽: {label}");
        }
    }

    #[test]
    fn epoch_guard_cancels_stale_suspend_even_before_window_becomes_visible() {
        let snap = current_epoch("pendant");
        assert!(should_suspend_for_epoch("pendant", snap, false));
        assert!(!should_suspend_for_epoch("pendant", snap, true));
        let next = bump_epoch("pendant");
        assert!(next > snap);
        // 模拟 wake_pendant 已执行、前端仍在异步加载模型尚未 show()：旧快照必须放弃挂起。
        assert!(!should_suspend_for_epoch("pendant", snap, false));
        assert!(should_suspend_for_epoch("pendant", next, false));

        // 模拟隐藏前快照 hide_epoch 后并发 resume_window（show() 尚未落地）：
        // 即使窗口此时仍不可见，旧 hide_epoch 也必须拦截挂起，避免打开后黑屏。
        let records_hide_epoch = current_epoch("records");
        let records_resumed = bump_epoch("records");
        assert!(records_resumed > records_hide_epoch);
        assert!(!should_suspend_for_epoch("records", records_hide_epoch, false));
        assert!(should_suspend_for_epoch("records", records_resumed, false));
    }
}
