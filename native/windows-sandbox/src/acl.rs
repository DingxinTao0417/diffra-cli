// Folder permissions for capability SIDs: an inheritable allow entry on each writable folder and an inheritable
// deny entry on each protected folder. Entries stay after the command, so later runs find them in place.

use crate::sid::OwnedSid;
use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS};
use windows_sys::Win32::Security::Authorization::{
    GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW, DENY_ACCESS, EXPLICIT_ACCESS_W, GRANT_ACCESS,
    NO_MULTIPLE_TRUSTEE, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    EqualSid, GetAce, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION,
    INHERITED_ACE, OBJECT_INHERIT_ACE, PSECURITY_DESCRIPTOR, PSID, SUB_CONTAINERS_AND_OBJECTS_INHERIT,
};
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_APPEND_DATA, FILE_DELETE_CHILD, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
    FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, FILE_WRITE_EA, WRITE_DAC, WRITE_OWNER,
};
use windows_sys::Win32::System::SystemServices::{ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE};

/// What a writable folder grants its capability SID.
pub const WRITABLE_FOLDER_ACCESS: u32 = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE;

/// What a protected folder denies the capability SID of its writable folder: every way to change it.
pub const PROTECTED_FOLDER_DENIAL: u32 = FILE_WRITE_DATA
    | FILE_APPEND_DATA
    | FILE_WRITE_EA
    | FILE_WRITE_ATTRIBUTES
    | DELETE
    | FILE_DELETE_CHILD
    | WRITE_DAC
    | WRITE_OWNER;

/// Whether an entry allows or denies.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum AceKind {
    Allow,
    Deny,
}

/// Make sure `path` has an explicit entry of `kind` for `sid` covering `mask`, inherited by everything below.
/// Adding an entry makes Windows update everything below `path`, which takes long in big folders, so an
/// existing entry is left alone.
pub fn ensure_ace(path: &Path, sid: &OwnedSid, kind: AceKind, mask: u32) -> Result<(), String> {
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut dacl: *mut ACL = null_mut();
    let mut descriptor: PSECURITY_DESCRIPTOR = null_mut();
    // SAFETY: `wide` is NUL-terminated; on success `descriptor` owns the memory `dacl` points into.
    let status = unsafe {
        GetNamedSecurityInfoW(
            wide.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(format!("cannot read the permissions of {}: error {status}", path.display()));
    }
    // SAFETY: `dacl` is valid until `descriptor` is freed below.
    let result = if unsafe { has_ace(dacl, sid.as_ptr(), kind, mask) } {
        Ok(())
    } else {
        unsafe { add_ace(&wide, dacl, sid.as_ptr(), kind, mask) }.map_err(|status| {
            format!("cannot change the permissions of {}: error {status}", path.display())
        })
    };
    // SAFETY: GetNamedSecurityInfoW allocated `descriptor` with LocalAlloc.
    unsafe { LocalFree(descriptor as *mut c_void) };
    result
}

unsafe fn has_ace(dacl: *const ACL, sid: PSID, kind: AceKind, mask: u32) -> bool {
    if dacl.is_null() {
        return false;
    }
    let ace_type = match kind {
        AceKind::Allow => ACCESS_ALLOWED_ACE_TYPE,
        AceKind::Deny => ACCESS_DENIED_ACE_TYPE,
    } as u8;
    let inheritable = (OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE) as u8;
    for index in 0..u32::from((*dacl).AceCount) {
        let mut ace: *mut c_void = null_mut();
        if GetAce(dacl, index, &mut ace) == 0 {
            continue;
        }
        let header = &*(ace as *const ACE_HEADER);
        if header.AceType != ace_type
            || header.AceFlags & INHERITED_ACE as u8 != 0
            || header.AceFlags & inheritable != inheritable
        {
            continue;
        }
        // Allowed and denied entries share this layout: header, mask, then the SID.
        let entry = &*(ace as *const ACCESS_ALLOWED_ACE);
        if entry.Mask & mask == mask && EqualSid(&entry.SidStart as *const u32 as PSID, sid) != 0 {
            return true;
        }
    }
    false
}

unsafe fn add_ace(wide_path: &[u16], dacl: *const ACL, sid: PSID, kind: AceKind, mask: u32) -> Result<(), u32> {
    let entry = EXPLICIT_ACCESS_W {
        grfAccessPermissions: mask,
        grfAccessMode: match kind {
            AceKind::Allow => GRANT_ACCESS,
            AceKind::Deny => DENY_ACCESS,
        },
        grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid as *mut u16,
        },
    };
    let mut updated: *mut ACL = null_mut();
    let status = SetEntriesInAclW(1, &entry, dacl, &mut updated);
    if status != ERROR_SUCCESS {
        return Err(status);
    }
    let status = SetNamedSecurityInfoW(
        wide_path.as_ptr(),
        SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION,
        null_mut(),
        null_mut(),
        updated,
        null(),
    );
    LocalFree(updated as *mut c_void);
    if status == ERROR_SUCCESS {
        Ok(())
    } else {
        Err(status)
    }
}
