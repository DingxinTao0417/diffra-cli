// Security identifiers: owned SIDs, the capability SID of each writable folder, and the SIDs read from a token.

use std::ffi::c_void;
use std::ptr::{null, null_mut};
use windows_sys::core::PWSTR;
use windows_sys::Win32::Foundation::{GetLastError, LocalFree, ERROR_NONE_MAPPED, HANDLE};
use windows_sys::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSidToSidW};
use windows_sys::Win32::Security::{
    CopySid, GetLengthSid, GetTokenInformation, LookupAccountNameW, LookupAccountSidW, TokenGroups, TokenUser, PSID,
    SID_NAME_USE, TOKEN_GROUPS, TOKEN_INFORMATION_CLASS, TOKEN_USER,
};
use windows_sys::Win32::System::SystemServices::SE_GROUP_LOGON_ID;

/// A SID owned by this process.
pub enum OwnedSid {
    /// Allocated by ConvertStringSidToSidW; freed with LocalFree.
    Local(PSID),
    /// Copied into a buffer of this process, aligned like the SID's 32-bit sub-authorities.
    Copied(Vec<u32>),
}

impl OwnedSid {
    /// Parse a SID string such as "S-1-1-0".
    pub fn parse(text: &str) -> Result<OwnedSid, String> {
        let wide: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
        let mut sid: PSID = null_mut();
        // SAFETY: `wide` is NUL-terminated and `sid` receives a LocalAlloc'd SID on success.
        if unsafe { ConvertStringSidToSidW(wide.as_ptr(), &mut sid) } == 0 {
            return Err(format!("cannot parse the SID {text}: error {}", unsafe { GetLastError() }));
        }
        Ok(OwnedSid::Local(sid))
    }

    /// Pointer for Windows APIs; valid while `self` lives.
    pub fn as_ptr(&self) -> PSID {
        match self {
            OwnedSid::Local(sid) => *sid,
            OwnedSid::Copied(bytes) => bytes.as_ptr() as PSID,
        }
    }
}

impl Drop for OwnedSid {
    fn drop(&mut self) {
        if let OwnedSid::Local(sid) = self {
            // SAFETY: the SID came from ConvertStringSidToSidW, which documents LocalFree.
            unsafe { LocalFree(*sid as *mut c_void) };
        }
    }
}

/// The well-known SID of Everyone.
pub const EVERYONE: &str = "S-1-1-0";

/// The capability SID of the writable folder `path`: derived from the path, so every run that writes there uses
/// the same SID and the permission diffra granted it once keeps applying, while two folders never share one.
pub fn capability_sid_for(path: &str) -> String {
    let key = path.to_lowercase();
    let high = fnv1a64(key.as_bytes(), 0xcbf2_9ce4_8422_2325);
    let low = fnv1a64(key.as_bytes(), 0x6c62_272e_07bb_0142);
    format!("S-1-5-21-{}-{}-{}-{}", high >> 32, high & 0xffff_ffff, low >> 32, low & 0xffff_ffff)
}

// FNV-1a: stable across Rust releases, unlike the standard library's hasher, so SIDs survive helper updates.
fn fnv1a64(bytes: &[u8], offset_basis: u64) -> u64 {
    bytes.iter().fold(offset_basis, |hash, byte| (hash ^ u64::from(*byte)).wrapping_mul(0x0100_0000_01b3))
}

/// The logon SID of `token`, which identifies the logon session the token belongs to.
pub fn logon_sid(token: HANDLE) -> Result<OwnedSid, String> {
    let buffer = token_information(token, TokenGroups)?;
    // SAFETY: GetTokenInformation filled the buffer with a TOKEN_GROUPS of GroupCount entries.
    let groups = unsafe { &*(buffer.as_ptr() as *const TOKEN_GROUPS) };
    let entries = unsafe { std::slice::from_raw_parts(groups.Groups.as_ptr(), groups.GroupCount as usize) };
    let logon = entries
        .iter()
        .find(|group| group.Attributes & SE_GROUP_LOGON_ID as u32 == SE_GROUP_LOGON_ID as u32)
        .ok_or("the token has no logon SID")?;
    // SAFETY: the SID points into `buffer`, which is alive here.
    unsafe { copy_sid(logon.Sid) }
}

/// The user SID of `token`.
pub fn user_sid(token: HANDLE) -> Result<OwnedSid, String> {
    let buffer = token_information(token, TokenUser)?;
    // SAFETY: GetTokenInformation filled the buffer with a TOKEN_USER whose SID points into it.
    unsafe { copy_sid((*(buffer.as_ptr() as *const TOKEN_USER)).User.Sid) }
}

// Aligned for the TOKEN_* structures.
fn token_information(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Result<Vec<u64>, String> {
    let mut size = 0u32;
    // SAFETY: the first call only reports the size.
    unsafe { GetTokenInformation(token, class, null_mut(), 0, &mut size) };
    let mut buffer = vec![0u64; (size as usize).div_ceil(8)];
    // SAFETY: `buffer` holds `size` bytes.
    if unsafe { GetTokenInformation(token, class, buffer.as_mut_ptr() as *mut c_void, size, &mut size) } == 0 {
        return Err(format!("cannot read the token: error {}", unsafe { GetLastError() }));
    }
    Ok(buffer)
}

unsafe fn copy_sid(sid: PSID) -> Result<OwnedSid, String> {
    let length = GetLengthSid(sid);
    let mut bytes = vec![0u32; (length as usize).div_ceil(4)];
    if CopySid(length, bytes.as_mut_ptr() as PSID, sid) == 0 {
        return Err(format!("cannot copy a SID: error {}", GetLastError()));
    }
    Ok(OwnedSid::Copied(bytes))
}

/// The string form of `sid`, such as "S-1-5-21-...".
pub fn sid_to_string(sid: &OwnedSid) -> Result<String, String> {
    let mut text: PWSTR = null_mut();
    // SAFETY: `text` receives a LocalAlloc'd NUL-terminated string on success.
    if unsafe { ConvertSidToStringSidW(sid.as_ptr(), &mut text) } == 0 {
        return Err(format!("cannot format a SID: error {}", unsafe { GetLastError() }));
    }
    // SAFETY: `text` is NUL-terminated and freed once.
    unsafe {
        let length = (0..).take_while(|&i| *text.add(i) != 0).count();
        let result = String::from_utf16_lossy(std::slice::from_raw_parts(text, length));
        LocalFree(text as *mut c_void);
        Ok(result)
    }
}

/// The SID of the local account `name`, or None when it does not exist.
pub fn lookup_account(name: &str) -> Result<Option<OwnedSid>, String> {
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    let mut sid = vec![0u32; 32];
    let mut sid_size = (sid.len() * 4) as u32;
    let mut domain = vec![0u16; 256];
    let mut domain_size = domain.len() as u32;
    let mut use_kind: SID_NAME_USE = 0;
    // SAFETY: the buffers hold the sizes passed; 128 bytes fit any SID.
    let found = unsafe {
        LookupAccountNameW(
            null(),
            wide.as_ptr(),
            sid.as_mut_ptr() as PSID,
            &mut sid_size,
            domain.as_mut_ptr(),
            &mut domain_size,
            &mut use_kind,
        )
    };
    if found != 0 {
        return Ok(Some(OwnedSid::Copied(sid)));
    }
    match unsafe { GetLastError() } {
        ERROR_NONE_MAPPED => Ok(None),
        error => Err(format!("cannot look up the account {name}: error {error}")),
    }
}

/// The local name of the account or group with the SID `text`, such as "Users", which Windows translates.
pub fn account_name(text: &str) -> Result<String, String> {
    let sid = OwnedSid::parse(text)?;
    let mut name = vec![0u16; 256];
    let mut name_size = name.len() as u32;
    let mut domain = vec![0u16; 256];
    let mut domain_size = domain.len() as u32;
    let mut use_kind: SID_NAME_USE = 0;
    // SAFETY: the buffers hold the sizes passed.
    let found = unsafe {
        LookupAccountSidW(
            null(),
            sid.as_ptr(),
            name.as_mut_ptr(),
            &mut name_size,
            domain.as_mut_ptr(),
            &mut domain_size,
            &mut use_kind,
        )
    };
    if found == 0 {
        return Err(format!("cannot look up {text}: error {}", unsafe { GetLastError() }));
    }
    Ok(String::from_utf16_lossy(&name[..name_size as usize]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn derives_stable_distinct_sids_that_ignore_case() {
        let app = capability_sid_for(r"C:\Work\App");
        assert_eq!(app, capability_sid_for(r"c:\work\app"));
        assert_ne!(app, capability_sid_for(r"C:\Work\Other"));
        assert!(OwnedSid::parse(&app).is_ok());
    }
}
