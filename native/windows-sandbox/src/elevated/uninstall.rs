// `diffra-sandbox uninstall`: removes what setup created. The administrator part removes the firewall rule, the
// sandbox users with their profiles, and the group; the diffra user's part then deletes elevated.json.

use super::accounts::{remove_group, remove_user};
use super::elevate::{is_elevated, run_elevated};
use super::firewall::remove_rule;
use super::state::{error_path, state_path};
use super::{GROUP_NAME, OFFLINE_USER, ONLINE_USER};
use crate::command_line;
use std::ffi::OsString;
use std::path::Path;

/// The diffra user's part of uninstall.
pub fn uninstall(state_dir: &Path) -> Result<u8, String> {
    let _ = std::fs::remove_file(error_path(state_dir));
    let parameters = command_line::build(&[
        OsString::from("elevated-uninstall"),
        OsString::from("--state-dir"),
        state_dir.as_os_str().to_owned(),
    ])?;
    println!("Removing the sandbox users. Windows asks for administrator rights.");
    if run_elevated(&parameters)? != 0 {
        let message = std::fs::read_to_string(error_path(state_dir)).unwrap_or_else(|_| "unknown error".to_string());
        let _ = std::fs::remove_file(error_path(state_dir));
        return Err(format!("uninstall failed: {}", message.trim()));
    }
    let _ = std::fs::remove_file(state_path(state_dir));
    println!(
        "The elevated Windows sandbox is removed. Folders it used keep permission entries for the removed group, which Windows lists as an unknown account and which grant nothing."
    );
    Ok(0)
}

/// The administrator part of uninstall. Failures go to the error file.
pub fn elevated_uninstall(state_dir: &Path) -> u8 {
    let result = is_elevated().and_then(|elevated| {
        if !elevated {
            return Err("the administrator part of uninstall runs without administrator rights".to_string());
        }
        remove_rule()?;
        remove_user(OFFLINE_USER)?;
        remove_user(ONLINE_USER)?;
        remove_group(GROUP_NAME)
    });
    match result {
        Ok(()) => 0,
        Err(message) => {
            let _ = std::fs::write(error_path(state_dir), message);
            1
        }
    }
}
