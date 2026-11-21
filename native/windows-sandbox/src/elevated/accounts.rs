// Local accounts of the elevated backend: the sandbox group and users, created, hidden from the sign-in screen,
// and removed. Everything here needs administrator rights.

use crate::sid::{lookup_account, sid_to_string, OwnedSid};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{ERROR_ALIAS_EXISTS, ERROR_FILE_NOT_FOUND, ERROR_MEMBER_IN_ALIAS, ERROR_NO_SUCH_ALIAS};
use windows_sys::Win32::NetworkManagement::NetManagement::{
    NetLocalGroupAdd, NetLocalGroupAddMembers, NetLocalGroupDel, NetUserAdd, NetUserDel, NetUserSetInfo,
    LOCALGROUP_INFO_1, LOCALGROUP_MEMBERS_INFO_3, NERR_GroupExists, NERR_GroupNotFound, NERR_UserExists,
    NERR_UserNotFound, UF_DONT_EXPIRE_PASSWD, UF_PASSWD_CANT_CHANGE, UF_SCRIPT, USER_INFO_1, USER_INFO_1003,
    USER_PRIV_USER,
};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegSetValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_SET_VALUE,
    REG_DWORD, REG_OPTION_NON_VOLATILE,
};
use windows_sys::Win32::UI::Shell::DeleteProfileW;

const HIDDEN_USERS_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList";

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

/// Create the local group `name` unless it exists; return its SID.
pub fn ensure_group(name: &str) -> Result<OwnedSid, String> {
    let mut group_name = wide(name);
    let mut comment = wide("Sandbox users of diffra");
    let info = LOCALGROUP_INFO_1 { lgrpi1_name: group_name.as_mut_ptr(), lgrpi1_comment: comment.as_mut_ptr() };
    // SAFETY: `info` points to NUL-terminated strings that outlive the call.
    let status = unsafe { NetLocalGroupAdd(null(), 1, &info as *const LOCALGROUP_INFO_1 as *const u8, null_mut()) };
    if status != 0 && status != NERR_GroupExists && status != ERROR_ALIAS_EXISTS {
        return Err(format!("cannot create the group {name}: error {status}"));
    }
    lookup_account(name)?.ok_or_else(|| format!("the group {name} was created but cannot be found"))
}

/// Create the local user `name` with `password`, or reset the password of an existing one; return its SID.
pub fn ensure_user(name: &str, password: &str) -> Result<OwnedSid, String> {
    let mut user_name = wide(name);
    let mut user_password = wide(password);
    let mut comment = wide("Runs commands for diffra's sandbox");
    let info = USER_INFO_1 {
        usri1_name: user_name.as_mut_ptr(),
        usri1_password: user_password.as_mut_ptr(),
        usri1_password_age: 0,
        usri1_priv: USER_PRIV_USER,
        usri1_home_dir: null_mut(),
        usri1_comment: comment.as_mut_ptr(),
        usri1_flags: UF_SCRIPT | UF_DONT_EXPIRE_PASSWD | UF_PASSWD_CANT_CHANGE,
        usri1_script_path: null_mut(),
    };
    // SAFETY: `info` points to NUL-terminated strings that outlive the call.
    let status = unsafe { NetUserAdd(null(), 1, &info as *const USER_INFO_1 as *const u8, null_mut()) };
    if status == NERR_UserExists {
        let reset = USER_INFO_1003 { usri1003_password: user_password.as_mut_ptr() };
        // SAFETY: as above.
        let status = unsafe {
            NetUserSetInfo(null(), user_name.as_ptr(), 1003, &reset as *const USER_INFO_1003 as *const u8, null_mut())
        };
        if status != 0 {
            return Err(format!("cannot reset the password of {name}: error {status}"));
        }
    } else if status != 0 {
        return Err(format!("cannot create the user {name}: error {status}"));
    }
    lookup_account(name)?.ok_or_else(|| format!("the user {name} was created but cannot be found"))
}

/// Add the user `member` to the local group `group` unless it is a member already.
pub fn add_member(group: &str, member: &str) -> Result<(), String> {
    let mut member_name = wide(member);
    let info = LOCALGROUP_MEMBERS_INFO_3 { lgrmi3_domainandname: member_name.as_mut_ptr() };
    let group_name = wide(group);
    // SAFETY: `info` points to a NUL-terminated string that outlives the call.
    let status = unsafe {
        NetLocalGroupAddMembers(null(), group_name.as_ptr(), 3, &info as *const LOCALGROUP_MEMBERS_INFO_3 as *const u8, 1)
    };
    if status != 0 && status != ERROR_MEMBER_IN_ALIAS {
        return Err(format!("cannot add {member} to {group}: error {status}"));
    }
    Ok(())
}

/// Keep the user `name` off the sign-in screen.
pub fn hide_from_sign_in(name: &str) -> Result<(), String> {
    let key = open_hidden_users_key()?;
    let hidden: u32 = 0;
    let value = wide(name);
    // SAFETY: the value is a 4-byte DWORD, as REG_DWORD requires.
    let status = unsafe { RegSetValueExW(key, value.as_ptr(), 0, REG_DWORD, &hidden as *const u32 as *const u8, 4) };
    // SAFETY: the key was opened above.
    unsafe { RegCloseKey(key) };
    if status != 0 {
        return Err(format!("cannot hide {name} from the sign-in screen: error {status}"));
    }
    Ok(())
}

fn open_hidden_users_key() -> Result<HKEY, String> {
    let path = wide(HIDDEN_USERS_KEY);
    let mut key: HKEY = null_mut();
    // SAFETY: plain out-parameter call.
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_LOCAL_MACHINE,
            path.as_ptr(),
            0,
            null(),
            REG_OPTION_NON_VOLATILE,
            KEY_SET_VALUE,
            null(),
            &mut key,
            null_mut(),
        )
    };
    if status != 0 {
        return Err(format!("cannot open the registry key of hidden users: error {status}"));
    }
    Ok(key)
}

/// Remove the user `name`, its profile folder, and its sign-in screen entry. A missing user is not an error.
pub fn remove_user(name: &str) -> Result<(), String> {
    if let Some(sid) = lookup_account(name)? {
        let sid = wide(&sid_to_string(&sid)?);
        // SAFETY: NUL-terminated SID string. A profile that was never created is fine to fail on.
        unsafe { DeleteProfileW(sid.as_ptr(), null(), null()) };
    }
    let user_name = wide(name);
    // SAFETY: NUL-terminated name.
    let status = unsafe { NetUserDel(null(), user_name.as_ptr()) };
    if status != 0 && status != NERR_UserNotFound {
        return Err(format!("cannot remove the user {name}: error {status}"));
    }
    let key = open_hidden_users_key()?;
    // SAFETY: the key was opened above and is closed once.
    let status = unsafe {
        let status = RegDeleteValueW(key, user_name.as_ptr());
        RegCloseKey(key);
        status
    };
    if status != 0 && status != ERROR_FILE_NOT_FOUND {
        return Err(format!("cannot remove the sign-in screen entry of {name}: error {status}"));
    }
    Ok(())
}

/// Remove the local group `name`. A missing group is not an error.
pub fn remove_group(name: &str) -> Result<(), String> {
    let group_name = wide(name);
    // SAFETY: NUL-terminated name.
    let status = unsafe { NetLocalGroupDel(null(), group_name.as_ptr()) };
    if status != 0 && status != NERR_GroupNotFound && status != ERROR_NO_SUCH_ALIAS {
        return Err(format!("cannot remove the group {name}: error {status}"));
    }
    Ok(())
}
