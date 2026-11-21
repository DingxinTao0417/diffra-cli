// The write-restricted token sandboxed commands run with. Windows checks a write against the token's user and
// groups as usual, and then once more against its restricting SIDs only, so a write succeeds only where a
// restricting SID may write too: the folders granted to a capability SID, or objects open to the logon session
// or to Everyone. Reads are not limited, and neither is deleting: Windows does not count DELETE as a write here.

use crate::sid::{logon_sid, user_sid, OwnedSid, EVERYONE};
use std::ffi::c_void;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, LocalFree, ERROR_SUCCESS, GENERIC_ALL, HANDLE};
use windows_sys::Win32::Security::Authorization::{
    SetEntriesInAclW, EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN,
    TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    CreateRestrictedToken, SetTokenInformation, TokenDefaultDacl, ACL, DISABLE_MAX_PRIVILEGE, LUA_TOKEN,
    SID_AND_ATTRIBUTES, TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY, TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE, TOKEN_QUERY,
    WRITE_RESTRICTED,
};
use windows_sys::Win32::Storage::FileSystem::READ_CONTROL;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// A token handle closed on drop.
pub struct OwnedToken(pub HANDLE);

impl Drop for OwnedToken {
    fn drop(&mut self) {
        // SAFETY: the handle came from OpenProcessToken or CreateRestrictedToken and is closed once.
        unsafe { CloseHandle(self.0) };
    }
}

// OWNER RIGHTS: an entry for it replaces the implicit full control of an object's owner.
const OWNER_RIGHTS: &str = "S-1-3-4";

/// Create the write-restricted token whose restricting SIDs are `capabilities`, the logon SID, and Everyone.
pub fn create_restricted_token(capabilities: &[OwnedSid]) -> Result<OwnedToken, String> {
    restrict(&open_process_token()?, capabilities, None)
}

/// Like `create_restricted_token`, for a process running as a sandbox user: the user's own SID restricts too, so
/// the command can write its own profile, while the folders diffra granted the sandbox group stay writable only
/// through the capability SIDs of this run.
pub fn create_sandbox_user_token(capabilities: &[OwnedSid]) -> Result<OwnedToken, String> {
    let current = open_process_token()?;
    let user = user_sid(current.0)?;
    restrict(&current, capabilities, Some(&user))
}

/// The token of this process, opened to derive restricted tokens and read its user and environment.
pub fn open_process_token() -> Result<OwnedToken, String> {
    let mut current: HANDLE = null_mut();
    let access = TOKEN_DUPLICATE | TOKEN_QUERY | TOKEN_ASSIGN_PRIMARY | TOKEN_ADJUST_DEFAULT;
    // SAFETY: plain out-parameter call.
    if unsafe { OpenProcessToken(GetCurrentProcess(), access, &mut current) } == 0 {
        return Err(format!("cannot open the process token: error {}", unsafe { GetLastError() }));
    }
    Ok(OwnedToken(current))
}

fn restrict(current: &OwnedToken, capabilities: &[OwnedSid], user: Option<&OwnedSid>) -> Result<OwnedToken, String> {
    let logon = logon_sid(current.0)?;
    let everyone = OwnedSid::parse(EVERYONE)?;
    let mut restricting: Vec<SID_AND_ATTRIBUTES> = capabilities
        .iter()
        .chain(user)
        .chain([&logon, &everyone])
        .map(|sid| SID_AND_ATTRIBUTES { Sid: sid.as_ptr(), Attributes: 0 })
        .collect();
    let mut restricted: HANDLE = null_mut();
    // SAFETY: every SID in `restricting` outlives the call.
    let created = unsafe {
        CreateRestrictedToken(
            current.0,
            DISABLE_MAX_PRIVILEGE | LUA_TOKEN | WRITE_RESTRICTED,
            0,
            null(),
            0,
            null(),
            restricting.len() as u32,
            restricting.as_mut_ptr(),
            &mut restricted,
        )
    };
    if created == 0 {
        return Err(format!("cannot create the restricted token: error {}", unsafe { GetLastError() }));
    }
    let restricted = OwnedToken(restricted);
    set_default_dacl(&restricted, &logon)?;
    Ok(restricted)
}

// The default DACL protects objects the command creates without inherited permissions, such as its processes
// and pipes: full access for this logon session, which lets diffra end the command, and nothing for the owner
// beyond reading the permissions, so no other logon of the same user can rewrite them.
fn set_default_dacl(token: &OwnedToken, logon: &OwnedSid) -> Result<(), String> {
    let owner_rights = OwnedSid::parse(OWNER_RIGHTS)?;
    let entries = [(logon, GENERIC_ALL), (&owner_rights, READ_CONTROL)].map(|(sid, access)| EXPLICIT_ACCESS_W {
        grfAccessPermissions: access,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: 0,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.as_ptr() as *mut u16,
        },
    });
    let mut dacl: *mut ACL = null_mut();
    // SAFETY: the SIDs outlive the call; `dacl` is LocalAlloc'd on success.
    let status = unsafe { SetEntriesInAclW(entries.len() as u32, entries.as_ptr(), null(), &mut dacl) };
    if status != ERROR_SUCCESS {
        return Err(format!("cannot build the default permissions: error {status}"));
    }
    let info = TOKEN_DEFAULT_DACL { DefaultDacl: dacl };
    // SAFETY: `info` points to a valid DACL for the duration of the call.
    let set = unsafe {
        SetTokenInformation(
            token.0,
            TokenDefaultDacl,
            &info as *const TOKEN_DEFAULT_DACL as *const c_void,
            std::mem::size_of::<TOKEN_DEFAULT_DACL>() as u32,
        )
    };
    let error = unsafe { GetLastError() };
    // SAFETY: the token keeps its own copy of the DACL.
    unsafe { LocalFree(dacl as *mut c_void) };
    if set == 0 {
        return Err(format!("cannot set the default permissions: error {error}"));
    }
    Ok(())
}
