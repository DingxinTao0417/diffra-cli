// `diffra-sandbox setup`: installs the elevated backend. The diffra user's part starts the administrator part
// through the UAC prompt, which creates the sandbox group and users and the firewall rule and hands the passwords
// back; then it encrypts the passwords for the diffra user and grants the sandbox users read access to the profile.

use super::accounts::{add_member, ensure_group, ensure_user, hide_from_sign_in};
use super::credentials::{generate_password, protect};
use super::elevate::{is_elevated, run_elevated};
use super::firewall::block_network;
use super::read_access::grant_profile_read;
use super::state::{
    error_path, handoff_path, save, to_hex, ElevatedState, Handoff, HandoffUser, SandboxUser, SETUP_VERSION,
};
use super::{GROUP_NAME, OFFLINE_USER, ONLINE_USER};
use crate::command_line;
use crate::sid::{account_name, sid_to_string, user_sid, OwnedSid};
use crate::token::open_process_token;
use std::ffi::{c_void, OsString};
use std::fs::File;
use std::io::Write;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{GetLastError, LocalFree, GENERIC_WRITE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL};

// The well-known users group, whose name Windows translates.
const USERS_GROUP: &str = "S-1-5-32-545";

/// The diffra user's part of setup.
pub fn setup(state_dir: &Path) -> Result<u8, String> {
    std::fs::create_dir_all(state_dir).map_err(|error| format!("cannot create {}: {error}", state_dir.display()))?;
    let _ = std::fs::remove_file(handoff_path(state_dir));
    let _ = std::fs::remove_file(error_path(state_dir));
    let owner = sid_to_string(&user_sid(open_process_token()?.0)?)?;
    let parameters = command_line::build(&[
        OsString::from("elevated-setup"),
        OsString::from("--state-dir"),
        state_dir.as_os_str().to_owned(),
        OsString::from("--owner"),
        OsString::from(&owner),
    ])?;
    println!("Creating the sandbox users. Windows asks for administrator rights.");
    if run_elevated(&parameters)? != 0 {
        let message = std::fs::read_to_string(error_path(state_dir)).unwrap_or_else(|_| "unknown error".to_string());
        let _ = std::fs::remove_file(error_path(state_dir));
        return Err(format!("setup failed: {}", message.trim()));
    }
    let text = std::fs::read_to_string(handoff_path(state_dir));
    // The plain passwords leave the disk before anything else can fail.
    let _ = std::fs::remove_file(handoff_path(state_dir));
    let handoff: Handoff = serde_json::from_str(&text.map_err(|error| format!("cannot read the setup result: {error}"))?)
        .map_err(|error| format!("invalid setup result: {error}"))?;
    let state = protect_handoff(&handoff)?;
    save(state_dir, &state)?;
    for warning in &handoff.warnings {
        println!("Warning: {warning}");
    }
    println!("Granting the sandbox users read access to your profile. In a large profile this takes a few minutes.");
    let report = grant_profile_read(&OwnedSid::parse(&state.group_sid)?)?;
    println!("Granted read access to {} folders and files in your profile.", report.granted);
    for failure in &report.failed {
        println!("Warning: {failure}");
    }
    println!("The elevated Windows sandbox is set up. Set sandbox.windows to \"elevated\" in your user settings to use it.");
    Ok(0)
}

fn protect_handoff(handoff: &Handoff) -> Result<ElevatedState, String> {
    let user = |name: &str| -> Result<SandboxUser, String> {
        let found = handoff.users.iter().find(|user| user.name == name).ok_or(format!("setup did not create {name}"))?;
        Ok(SandboxUser {
            name: found.name.clone(),
            sid: found.sid.clone(),
            protected_password: to_hex(&protect(found.password.as_bytes())?),
        })
    };
    Ok(ElevatedState {
        version: SETUP_VERSION,
        group_sid: handoff.group_sid.clone(),
        offline: user(OFFLINE_USER)?,
        online: user(ONLINE_USER)?,
    })
}

/// The administrator part of setup. Failures go to the error file, which the diffra user's part reports.
pub fn elevated_setup(state_dir: &Path, owner: &str) -> u8 {
    match create_accounts(state_dir, owner) {
        Ok(()) => 0,
        Err(message) => {
            let _ = std::fs::write(error_path(state_dir), message);
            1
        }
    }
}

fn create_accounts(state_dir: &Path, owner: &str) -> Result<(), String> {
    if !is_elevated()? {
        return Err("the administrator part of setup runs without administrator rights".to_string());
    }
    let group = ensure_group(GROUP_NAME)?;
    let users_group = account_name(USERS_GROUP)?;
    let mut users = Vec::new();
    for name in [OFFLINE_USER, ONLINE_USER] {
        let password = generate_password()?;
        let sid = ensure_user(name, &password)?;
        add_member(GROUP_NAME, name)?;
        add_member(&users_group, name)?;
        hide_from_sign_in(name)?;
        users.push(HandoffUser { name: name.to_string(), sid: sid_to_string(&sid)?, password });
    }
    let warnings = block_network(&users[0].sid)?;
    let handoff = Handoff { group_sid: sid_to_string(&group)?, users, warnings };
    write_owner_only(&handoff_path(state_dir), owner, &serde_json::to_vec(&handoff).map_err(|error| error.to_string())?)
}

// Created with permissions for `owner` and SYSTEM only, so other accounts cannot read the passwords even for the
// moment the file exists.
fn write_owner_only(path: &Path, owner: &str, contents: &[u8]) -> Result<(), String> {
    let sddl: Vec<u16> = format!("D:P(A;;FA;;;{owner})(A;;FA;;;SY)").encode_utf16().chain(Some(0)).collect();
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: `sddl` is NUL-terminated; `descriptor` is LocalAlloc'd on success.
    if unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut descriptor, null_mut()) }
        == 0
    {
        return Err(format!("cannot build the handoff permissions: error {}", unsafe { GetLastError() }));
    }
    let attributes = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: descriptor,
        bInheritHandle: 0,
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: the path and attributes outlive the call.
    let handle = unsafe {
        CreateFileW(wide.as_ptr(), GENERIC_WRITE, 0, &attributes, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, null_mut())
    };
    let error = unsafe { GetLastError() };
    // SAFETY: the descriptor was copied into the new file.
    unsafe { LocalFree(descriptor as *mut c_void) };
    if handle == INVALID_HANDLE_VALUE {
        return Err(format!("cannot create {}: error {error}", path.display()));
    }
    // SAFETY: CreateFileW returned an owned file handle.
    let mut file = unsafe { File::from_raw_handle(handle) };
    file.write_all(contents).map_err(|error| format!("cannot write {}: {error}", path.display()))
}
