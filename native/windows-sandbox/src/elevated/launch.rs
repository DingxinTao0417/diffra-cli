// The diffra user's side of an elevated run: grant the run's writable folders to the sandbox group and to their
// capability SIDs, then start this helper as the sandbox user, which restricts its own token and runs the command
// (see runner.rs). The offline user runs commands without network access, the online user the others.

use super::credentials::unprotect;
use super::state::{from_hex, load};
use crate::acl::{ensure_ace, AceKind, PROTECTED_FOLDER_DENIAL, WRITABLE_FOLDER_ACCESS};
use crate::command_line;
use crate::request::Request;
use crate::sid::{capability_sid_for, OwnedSid};
use std::ffi::OsString;
use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError};
use windows_sys::Win32::Storage::FileSystem::{FILE_GENERIC_EXECUTE, FILE_GENERIC_READ};
use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
use windows_sys::Win32::System::Threading::{
    CreateProcessWithLogonW, GetExitCodeProcess, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_UNICODE_ENVIRONMENT, INFINITE,
    LOGON_WITH_PROFILE, PROCESS_INFORMATION, STARTF_USESTDHANDLES, STARTUPINFOW,
};

/// Run `program` under `request` as a sandbox user and return its exit code.
pub fn run(request: &Request, policy: &str, program: &[OsString]) -> Result<u8, String> {
    let state = load(&request.state_dir)?;
    let group = OwnedSid::parse(&state.group_sid)?;
    for folder in &request.writable_folders {
        let capability = OwnedSid::parse(&capability_sid_for(&folder.path.to_string_lossy()))?;
        ensure_ace(&folder.path, &group, AceKind::Allow, WRITABLE_FOLDER_ACCESS)?;
        ensure_ace(&folder.path, &capability, AceKind::Allow, WRITABLE_FOLDER_ACCESS)?;
        for protected in folder.protected_paths.iter().filter(|path| path.exists()) {
            ensure_ace(protected, &capability, AceKind::Deny, PROTECTED_FOLDER_DENIAL)?;
        }
    }
    // The sandbox user starts this helper, so it must read and run it; the folder it lives in stays closed.
    let exe = std::env::current_exe().map_err(|error| format!("cannot find this helper: {error}"))?;
    ensure_ace(&exe, &group, AceKind::Allow, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE)?;
    let user = if request.network { &state.online } else { &state.offline };
    let password = String::from_utf8(unprotect(&from_hex(&user.protected_password)?)?)
        .map_err(|_| "the stored password is not valid text".to_string())?;
    let mut args = vec![
        exe.into_os_string(),
        OsString::from("sandbox-user-run"),
        OsString::from("--policy"),
        OsString::from(policy),
        OsString::from("--"),
    ];
    args.extend(program.iter().cloned());
    let exit_code = run_as(&user.name, &password, &command_line::build(&args)?)?;
    Ok(u8::try_from(exit_code).unwrap_or(u8::MAX))
}

// The sandbox user's profile is loaded, so the runner can read its own profile folders; the environment is this
// process's, so the command keeps the diffra user's PATH and settings, and the runner points the profile variables
// at the sandbox user's own folders. The folder is passed explicitly: without it, the logon service starts the
// runner in System32 instead of this process's folder.
fn run_as(user: &str, password: &str, command_line: &str) -> Result<u32, String> {
    let user: Vec<u16> = user.encode_utf16().chain(Some(0)).collect();
    let domain: Vec<u16> = ".".encode_utf16().chain(Some(0)).collect();
    let password: Vec<u16> = password.encode_utf16().chain(Some(0)).collect();
    let mut command_line: Vec<u16> = command_line.encode_utf16().chain(Some(0)).collect();
    let folder = std::env::current_dir().map_err(|error| format!("cannot read the current folder: {error}"))?;
    let folder: Vec<u16> = folder.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut environment = environment_block();
    // SAFETY: STARTUPINFOW is plain data; zero is its documented initial state.
    let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
    startup.cb = std::mem::size_of::<STARTUPINFOW>() as u32;
    startup.dwFlags = STARTF_USESTDHANDLES;
    // SAFETY: the handles are this process's standard handles; the logon service duplicates them into the child.
    unsafe {
        startup.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        startup.hStdOutput = GetStdHandle(STD_OUTPUT_HANDLE);
        startup.hStdError = GetStdHandle(STD_ERROR_HANDLE);
    }
    let mut process = PROCESS_INFORMATION { hProcess: null_mut(), hThread: null_mut(), dwProcessId: 0, dwThreadId: 0 };
    // SAFETY: all strings are NUL-terminated and outlive the call; the command line buffer is mutable.
    let created = unsafe {
        CreateProcessWithLogonW(
            user.as_ptr(),
            domain.as_ptr(),
            password.as_ptr(),
            LOGON_WITH_PROFILE,
            null(),
            command_line.as_mut_ptr(),
            CREATE_UNICODE_ENVIRONMENT | CREATE_NO_WINDOW,
            environment.as_mut_ptr().cast(),
            folder.as_ptr(),
            &startup,
            &mut process,
        )
    };
    if created == 0 {
        return Err(format!("cannot start the command as the sandbox user: error {}", unsafe { GetLastError() }));
    }
    let mut exit_code = 0u32;
    // SAFETY: the handles come from CreateProcessWithLogonW and are closed once.
    unsafe {
        CloseHandle(process.hThread);
        WaitForSingleObject(process.hProcess, INFINITE);
        GetExitCodeProcess(process.hProcess, &mut exit_code);
        CloseHandle(process.hProcess);
    }
    Ok(exit_code)
}

// "NAME=value\0...\0\0", sorted by name without case as Windows expects.
fn environment_block() -> Vec<u16> {
    let mut variables: Vec<(OsString, OsString)> = std::env::vars_os().collect();
    variables.sort_by_key(|(name, _)| name.to_string_lossy().to_uppercase());
    let mut block = Vec::new();
    for (name, value) in variables {
        block.extend(name.encode_wide());
        block.push(u16::from(b'='));
        block.extend(value.encode_wide());
        block.push(0);
    }
    block.push(0);
    block
}
