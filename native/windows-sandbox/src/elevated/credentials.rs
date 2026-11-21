// Passwords of the sandbox users: generated from the system random generator, and kept encrypted with DPAPI for
// the diffra user, so only that user on this machine can start commands as a sandbox user.

use std::ffi::c_void;
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{GetLastError, LocalFree};
use windows_sys::Win32::Security::Cryptography::{
    BCryptGenRandom, CryptProtectData, CryptUnprotectData, BCRYPT_USE_SYSTEM_PREFERRED_RNG, CRYPTPROTECT_UI_FORBIDDEN,
    CRYPT_INTEGER_BLOB,
};

const PASSWORD_LENGTH: usize = 32;
const LOWER: &[u8] = b"abcdefghijkmnopqrstuvwxyz";
const UPPER: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS: &[u8] = b"23456789";
const SYMBOLS: &[u8] = b"!#%+-=?@^_~";

/// A random password with every character class, which satisfies Windows password complexity rules.
pub fn generate_password() -> Result<String, String> {
    let alphabet: Vec<u8> = [LOWER, UPPER, DIGITS, SYMBOLS].concat();
    let random = random_bytes(PASSWORD_LENGTH)?;
    let mut password: Vec<u8> = random.iter().map(|byte| alphabet[*byte as usize % alphabet.len()]).collect();
    // The first four characters take one class each, so no class is missing.
    for (slot, class) in [LOWER, UPPER, DIGITS, SYMBOLS].iter().enumerate() {
        password[slot] = class[random[slot] as usize % class.len()];
    }
    Ok(String::from_utf8(password).expect("ASCII alphabet"))
}

fn random_bytes(length: usize) -> Result<Vec<u8>, String> {
    let mut bytes = vec![0u8; length];
    // SAFETY: the buffer holds `length` bytes.
    let status = unsafe { BCryptGenRandom(null_mut(), bytes.as_mut_ptr(), length as u32, BCRYPT_USE_SYSTEM_PREFERRED_RNG) };
    if status != 0 {
        return Err(format!("cannot generate random bytes: status {status:#x}"));
    }
    Ok(bytes)
}

/// Encrypt `data` for the current user with DPAPI.
pub fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
    crypt(data, Direction::Protect)
}

/// Decrypt what `protect` returned, as the same user.
pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
    crypt(data, Direction::Unprotect)
}

enum Direction {
    Protect,
    Unprotect,
}

fn crypt(data: &[u8], direction: Direction) -> Result<Vec<u8>, String> {
    let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
    // SAFETY: `input` points to `data` for the duration of the call; `output` is LocalAlloc'd on success.
    let ok = unsafe {
        match direction {
            Direction::Protect => {
                CryptProtectData(&input, null(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
            }
            Direction::Unprotect => {
                CryptUnprotectData(&input, null_mut(), null(), null(), null(), CRYPTPROTECT_UI_FORBIDDEN, &mut output)
            }
        }
    };
    if ok == 0 {
        return Err(format!("DPAPI failed: error {}", unsafe { GetLastError() }));
    }
    // SAFETY: `output` holds cbData bytes and is freed once.
    unsafe {
        let result = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData as *mut c_void);
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn passwords_have_every_class_and_differ() {
        let first = generate_password().unwrap();
        assert_eq!(first.len(), PASSWORD_LENGTH);
        for class in [LOWER, UPPER, DIGITS, SYMBOLS] {
            assert!(first.bytes().any(|byte| class.contains(&byte)));
        }
        assert_ne!(first, generate_password().unwrap());
    }

    #[test]
    fn dpapi_round_trips_for_the_current_user() {
        let protected = protect(b"secret").unwrap();
        assert_ne!(protected, b"secret");
        assert_eq!(unprotect(&protected).unwrap(), b"secret");
    }
}
