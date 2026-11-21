// What setup leaves in the state folder: elevated.json with the sandbox users, their SIDs, and their passwords
// encrypted for the diffra user with DPAPI. The administrator part of setup hands the plain passwords over in a
// file only the diffra user can read, which the user part encrypts and deletes at once.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Bumped when setup must run again to create or change what this helper relies on.
pub const SETUP_VERSION: u32 = 1;

const STATE_FILE: &str = "elevated.json";
const HANDOFF_FILE: &str = "setup-handoff.json";
const ERROR_FILE: &str = "setup-error.txt";

/// The installed elevated backend.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ElevatedState {
    pub version: u32,
    pub group_sid: String,
    pub offline: SandboxUser,
    pub online: SandboxUser,
}

/// A sandbox user and its password, encrypted with DPAPI and hex-encoded.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SandboxUser {
    pub name: String,
    pub sid: String,
    pub protected_password: String,
}

/// What the administrator part of setup hands to the user part.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Handoff {
    pub group_sid: String,
    pub users: Vec<HandoffUser>,
    pub warnings: Vec<String>,
}

/// A sandbox user with its plain password, only ever in the handoff file.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HandoffUser {
    pub name: String,
    pub sid: String,
    pub password: String,
}

pub fn state_path(state_dir: &Path) -> PathBuf {
    state_dir.join(STATE_FILE)
}

pub fn handoff_path(state_dir: &Path) -> PathBuf {
    state_dir.join(HANDOFF_FILE)
}

pub fn error_path(state_dir: &Path) -> PathBuf {
    state_dir.join(ERROR_FILE)
}

/// Read elevated.json; explains how to set up when it is missing or from another setup version.
pub fn load(state_dir: &Path) -> Result<ElevatedState, String> {
    let text = std::fs::read_to_string(state_path(state_dir)).map_err(|_| {
        "the elevated Windows sandbox is not set up; run `diffra sandbox setup` once and allow it as administrator"
            .to_string()
    })?;
    let state: ElevatedState =
        serde_json::from_str(&text).map_err(|error| format!("{} is invalid: {error}", STATE_FILE))?;
    if state.version != SETUP_VERSION {
        return Err("the elevated Windows sandbox was set up by another diffra version; run `diffra sandbox setup` again"
            .to_string());
    }
    Ok(state)
}

/// Write elevated.json.
pub fn save(state_dir: &Path, state: &ElevatedState) -> Result<(), String> {
    let text = serde_json::to_string_pretty(state).map_err(|error| error.to_string())?;
    std::fs::write(state_path(state_dir), text).map_err(|error| format!("cannot write {STATE_FILE}: {error}"))
}

/// Hex encoding for the DPAPI blobs in elevated.json.
pub fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Inverse of `to_hex`.
pub fn from_hex(text: &str) -> Result<Vec<u8>, String> {
    if text.len() % 2 != 0 {
        return Err("odd-length hex".to_string());
    }
    (0..text.len())
        .step_by(2)
        .map(|index| u8::from_str_radix(&text[index..index + 2], 16).map_err(|error| error.to_string()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trips() {
        let bytes = [0u8, 1, 0xab, 0xff];
        assert_eq!(to_hex(&bytes), "0001abff");
        assert_eq!(from_hex("0001abff").unwrap(), bytes);
        assert!(from_hex("abc").is_err());
    }
}
