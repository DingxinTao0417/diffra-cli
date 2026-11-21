// Administrator rights: whether this process has them, and running this helper again with them through the
// Windows UAC prompt.

use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, ERROR_CANCELLED};
use windows_sys::Win32::Security::CheckTokenMembership;
use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject, INFINITE};
use windows_sys::Win32::UI::Shell::{ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW};
use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

use crate::sid::OwnedSid;

const ADMINISTRATORS: &str = "S-1-5-32-544";

/// Whether this process runs with administrator rights.
pub fn is_elevated() -> Result<bool, String> {
    let administrators = OwnedSid::parse(ADMINISTRATORS)?;
    let mut member = 0;
    // SAFETY: a null token checks the current thread's effective token.
    if unsafe { CheckTokenMembership(null_mut(), administrators.as_ptr(), &mut member) } == 0 {
        return Err(format!("cannot check for administrator rights: error {}", unsafe { GetLastError() }));
    }
    Ok(member != 0)
}

/// Run this helper with `parameters` as administrator, which shows the UAC prompt, and return its exit code.
pub fn run_elevated(parameters: &str) -> Result<u32, String> {
    let exe = std::env::current_exe().map_err(|error| format!("cannot find this helper: {error}"))?;
    let file: Vec<u16> = exe.as_os_str().encode_wide().chain(Some(0)).collect();
    let verb: Vec<u16> = "runas".encode_utf16().chain(Some(0)).collect();
    let parameters: Vec<u16> = parameters.encode_utf16().chain(Some(0)).collect();
    // SAFETY: SHELLEXECUTEINFOW is plain data; zero is its documented initial state.
    let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
    info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
    info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
    info.lpVerb = verb.as_ptr();
    info.lpFile = file.as_ptr();
    info.lpParameters = parameters.as_ptr();
    info.lpDirectory = null();
    info.nShow = SW_HIDE;
    // SAFETY: the strings outlive the call; hProcess is set on success.
    if unsafe { ShellExecuteExW(&mut info) } == 0 {
        return Err(match unsafe { GetLastError() } {
            ERROR_CANCELLED => "setup needs administrator rights, and the UAC prompt was declined".to_string(),
            error => format!("cannot start the administrator part: error {error}"),
        });
    }
    let mut exit_code = 0u32;
    // SAFETY: hProcess comes from ShellExecuteExW with SEE_MASK_NOCLOSEPROCESS and is closed once.
    unsafe {
        WaitForSingleObject(info.hProcess, INFINITE);
        GetExitCodeProcess(info.hProcess, &mut exit_code);
        CloseHandle(info.hProcess);
    }
    Ok(exit_code)
}
