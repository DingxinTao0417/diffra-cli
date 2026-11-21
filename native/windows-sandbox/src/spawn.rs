// Starts the sandboxed command with a token, wired to this helper's standard handles, and waits for it.

use crate::token::OwnedToken;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, GetExitCodeProcess, WaitForSingleObject, CREATE_NO_WINDOW, INFINITE, PROCESS_INFORMATION,
    STARTF_USESTDHANDLES, STARTUPINFOW,
};

/// Run `command_line` with `token` in the current folder and environment; return its exit code.
///
/// No job object holds the command: like an unsandboxed command, what it starts in the background keeps
/// running after it exits. When diffra stops the command, it ends this helper's process tree, which includes
/// the command and its children.
pub fn run_with_token(token: &OwnedToken, command_line: &str) -> Result<u32, String> {
    // SAFETY: STARTUPINFOW is plain data; zero is its documented initial state.
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    startup.dwFlags = STARTF_USESTDHANDLES;
    // SAFETY: the handles are this process's standard handles, which diffra created inheritable.
    unsafe {
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    }
    let mut command_line: Vec<u16> = command_line.encode_utf16().chain(Some(0)).collect();
    let mut process = PROCESS_INFORMATION { hProcess: null_mut(), hThread: null_mut(), dwProcessId: 0, dwThreadId: 0 };
    // SAFETY: the command line buffer is mutable and NUL-terminated, as CreateProcessAsUserW requires; a null
    // environment and folder pass on this helper's own. Without CREATE_NO_WINDOW, a console program started from a
    // process without a console opens a console window of its own.
    let created = unsafe {
        CreateProcessAsUserW(
            token.0,
            null(),
            command_line.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_NO_WINDOW,
            null(),
            null(),
            &startup,
            &mut process,
        )
    };
    if created == 0 {
        return Err(format!("cannot start the command: error {}", unsafe { GetLastError() }));
    }
    let mut exit_code = 0u32;
    // SAFETY: the handles come from CreateProcessAsUserW and are closed once.
    unsafe {
        CloseHandle(process.hThread);
        WaitForSingleObject(process.hProcess, INFINITE);
        let read = GetExitCodeProcess(process.hProcess, &mut exit_code);
        CloseHandle(process.hProcess);
        if read == 0 {
            return Err(format!("cannot read the exit code: error {}", GetLastError()));
        }
    }
    Ok(exit_code)
}
