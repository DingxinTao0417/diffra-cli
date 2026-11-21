// `diffra-sandbox sandbox-user-run`: the sandbox user's side of an elevated run. Points the profile variables at
// this user's own profile, restricts its token to the capability SIDs of the run's writable folders, and runs the
// command.

use crate::request::Request;
use crate::sid::{capability_sid_for, OwnedSid};
use crate::spawn::run_with_token;
use crate::token::{create_sandbox_user_token, open_process_token};
use std::ffi::c_void;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::GetLastError;
use windows_sys::Win32::System::Environment::{CreateEnvironmentBlock, DestroyEnvironmentBlock};

/// Variables that name the user and their profile folders; the rest of the environment stays the diffra user's.
const PROFILE_VARIABLES: &[&str] =
    &["USERNAME", "USERDOMAIN", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP"];

/// Run `command_line` under `request` and return its exit code.
pub fn run(request: &Request, command_line: &str) -> Result<u8, String> {
    adopt_profile_variables()?;
    let capabilities = request
        .writable_folders
        .iter()
        .map(|folder| OwnedSid::parse(&capability_sid_for(&folder.path.to_string_lossy())))
        .collect::<Result<Vec<_>, _>>()?;
    let token = create_sandbox_user_token(&capabilities)?;
    let exit_code = run_with_token(&token, command_line)?;
    Ok(u8::try_from(exit_code).unwrap_or(u8::MAX))
}

fn adopt_profile_variables() -> Result<(), String> {
    let token = open_process_token()?;
    let mut block: *mut c_void = null_mut();
    // SAFETY: `block` receives an environment block that is destroyed below.
    if unsafe { CreateEnvironmentBlock(&mut block, token.0, 0) } == 0 {
        return Err(format!("cannot read the sandbox user's environment: error {}", unsafe { GetLastError() }));
    }
    // SAFETY: the block is a sequence of NUL-terminated "NAME=value" strings ending with an empty one.
    let mut cursor = block as *const u16;
    unsafe {
        loop {
            let length = (0..).take_while(|&i| *cursor.add(i) != 0).count();
            if length == 0 {
                break;
            }
            let entry = String::from_utf16_lossy(std::slice::from_raw_parts(cursor, length));
            if let Some((name, value)) = entry.split_once('=') {
                if PROFILE_VARIABLES.iter().any(|variable| variable.eq_ignore_ascii_case(name)) {
                    std::env::set_var(name, value);
                }
            }
            cursor = cursor.add(length + 1);
        }
        DestroyEnvironmentBlock(block);
    }
    Ok(())
}
