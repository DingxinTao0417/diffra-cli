// The unelevated backend: runs the command as the current user with a write-restricted token. Each writable
// folder grants its capability SID write access and each protected folder that exists denies it; read-only mode
// uses no capability SID, so no folder grants a write. Needs no administrator rights.

use crate::acl::{ensure_ace, AceKind, PROTECTED_FOLDER_DENIAL, WRITABLE_FOLDER_ACCESS};
use crate::request::Request;
use crate::sid::{capability_sid_for, OwnedSid};
use crate::spawn::run_with_token;
use crate::token::create_restricted_token;

/// Run `command_line` under `request` and return its exit code, clamped to the 0-255 range of an exit status.
pub fn run(request: &Request, command_line: &str) -> Result<u8, String> {
    let mut capabilities = Vec::with_capacity(request.writable_folders.len());
    for folder in &request.writable_folders {
        let sid = OwnedSid::parse(&capability_sid_for(&folder.path.to_string_lossy()))?;
        ensure_ace(&folder.path, &sid, AceKind::Allow, WRITABLE_FOLDER_ACCESS)?;
        // A protected folder that does not exist yet has nothing to hold a deny entry; diffra's own write and edit
        // tools still refuse it, but a command can create it.
        for protected in folder.protected_paths.iter().filter(|path| path.exists()) {
            ensure_ace(protected, &sid, AceKind::Deny, PROTECTED_FOLDER_DENIAL)?;
        }
        capabilities.push(sid);
    }
    let token = create_restricted_token(&capabilities)?;
    let exit_code = run_with_token(&token, command_line)?;
    Ok(u8::try_from(exit_code).unwrap_or(u8::MAX))
}
