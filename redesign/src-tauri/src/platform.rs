//! 系统集成：开机自启注册表、安全打开链接与 Windows 单实例唤醒。

#[cfg(windows)]
const RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(windows)]
const RUN_VALUE: &str = "AliyaPet";

/// UTF-16 宽字符串（Win32 Registry / ShellExecuteW 入参）。
#[cfg(windows)]
fn to_wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 开机自启注册表写入：直接调用 Win32 Registry API，避免起 `reg.exe` 子进程。
#[tauri::command]
pub fn set_auto_start(enabled: bool) -> Result<(), String> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
            HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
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
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    subkey.as_ptr(),
                    0,
                    KEY_SET_VALUE,
                    &mut hkey,
                )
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
pub fn get_auto_start() -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE,
        };
        let subkey = to_wide(RUN_SUBKEY);
        let value_name = to_wide(RUN_VALUE);
        let mut hkey: HKEY = std::ptr::null_mut();
        if unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_QUERY_VALUE,
                &mut hkey,
            )
        } != ERROR_SUCCESS
        {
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

#[tauri::command]
pub fn open_url(url: String) -> Result<(), String> {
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

/// 单实例结果：首个实例持有命名事件并等待唤醒；后来者已通知首个实例，应直接退出。
#[cfg(windows)]
pub enum SingleInstance {
    Primary(Option<isize>),
    Secondary,
}

/// 单实例：按用户会话创建命名自动复位事件。事件已存在说明桌宠在运行，
/// 置位它让首个实例显示桌宠。首个实例的句柄刻意不关闭，随进程退出由系统释放。
#[cfg(windows)]
pub fn acquire_single_instance() -> SingleInstance {
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::{CreateEventW, SetEvent};
    // 开发构建单独命名，不与已安装的正式版互斥。
    let name = if cfg!(debug_assertions) {
        "Local\\top.liminalselves.aliyapet.single-instance.dev"
    } else {
        "Local\\top.liminalselves.aliyapet.single-instance"
    };
    let name = to_wide(name);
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
pub fn spawn_activation_listener(app: tauri::AppHandle, event: isize) {
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::{WaitForSingleObject, INFINITE};
    std::thread::spawn(move || loop {
        if unsafe { WaitForSingleObject(event as _, INFINITE) } != WAIT_OBJECT_0 {
            return;
        }
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || crate::show_pet(&handle));
    });
}
