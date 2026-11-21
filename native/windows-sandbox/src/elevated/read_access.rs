// Read access of the sandbox users to the diffra user's profile, so commands find the user's tools, settings, and
// caches: each folder and file directly in the profile grants the sandbox group read access, except the ones that
// hold credentials. Runs as the diffra user, who may change the permissions of their own profile.

use crate::acl::{ensure_ace, AceKind};
use crate::sid::OwnedSid;
use std::os::windows::fs::MetadataExt;
use std::path::PathBuf;
use windows_sys::Win32::Storage::FileSystem::{FILE_ATTRIBUTE_REPARSE_POINT, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ};

/// Entries of the profile that stay closed to the sandbox users: keys and credentials of SSH, GPG, cloud, cluster,
/// container, and package tools, and diffra's own folder with its sign-ins.
const EXCLUDED: &[&str] = &[
    ".ssh",
    ".tsh",
    ".brev",
    ".gnupg",
    ".aws",
    ".azure",
    ".kube",
    ".docker",
    ".config",
    ".npm",
    ".pki",
    ".terraform.d",
    ".diffra",
];

/// What `grant_profile_read` did.
pub struct ReadGrantReport {
    pub granted: usize,
    pub failed: Vec<String>,
}

/// Grant the sandbox group read access to the profile entries. Entries Windows refuses to change are reported, not
/// fatal: a command that needs one fails to read it, as without the grant.
pub fn grant_profile_read(group: &OwnedSid) -> Result<ReadGrantReport, String> {
    let profile = PathBuf::from(std::env::var_os("USERPROFILE").ok_or("USERPROFILE is not set")?);
    let entries = std::fs::read_dir(&profile).map_err(|error| format!("cannot list {}: {error}", profile.display()))?;
    let mut report = ReadGrantReport { granted: 0, failed: Vec::new() };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_lowercase();
        if EXCLUDED.contains(&name.as_str()) {
            continue;
        }
        // Junctions such as "Application Data" point back into the profile and deny listing; their targets are
        // granted under their real names.
        let Ok(metadata) = entry.path().symlink_metadata() else { continue };
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            continue;
        }
        match ensure_ace(&entry.path(), group, AceKind::Allow, FILE_GENERIC_READ | FILE_GENERIC_EXECUTE) {
            Ok(()) => report.granted += 1,
            Err(error) => report.failed.push(error),
        }
    }
    Ok(report)
}
