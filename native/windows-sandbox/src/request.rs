// The sandbox request diffra passes with --policy: which folders the command may write and how. It mirrors
// WindowsSandboxRequest in packages/coding-agent/src/core/sandbox/windows.ts.

use serde::Deserialize;
use std::path::{Path, PathBuf};

/// The only request version this helper understands.
const VERSION: u32 = 1;

/// A parsed and checked sandbox request.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub version: u32,
    pub backend: Backend,
    pub mode: Mode,
    pub network: bool,
    pub writable_folders: Vec<WritableFolder>,
    pub state_dir: PathBuf,
}

/// How the sandbox is enforced.
#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Backend {
    Unelevated,
    Elevated,
}

/// What the command may write.
#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Mode {
    ReadOnly,
    WorkspaceWrite,
}

/// A folder the command may write, except its protected folders.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WritableFolder {
    pub path: PathBuf,
    pub protected_paths: Vec<PathBuf>,
}

/// Parse the --policy JSON and check what the types cannot: the version, absolute paths, and protected
/// folders that lie inside their writable folder.
pub fn parse(json: &str) -> Result<Request, String> {
    let request: Request = serde_json::from_str(json).map_err(|error| format!("invalid --policy: {error}"))?;
    if request.version != VERSION {
        return Err(format!("--policy version {} is not supported; this helper reads version {VERSION}", request.version));
    }
    if request.mode == Mode::ReadOnly && !request.writable_folders.is_empty() {
        return Err("a read-only --policy cannot list writable folders".to_string());
    }
    check_absolute(&request.state_dir)?;
    for folder in &request.writable_folders {
        check_absolute(&folder.path)?;
        for protected in &folder.protected_paths {
            check_absolute(protected)?;
            if !protected.starts_with(&folder.path) {
                return Err(format!("{} is not inside {}", protected.display(), folder.path.display()));
            }
        }
    }
    Ok(request)
}

fn check_absolute(path: &Path) -> Result<(), String> {
    if path.is_absolute() {
        Ok(())
    } else {
        Err(format!("{} is not an absolute path", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const VALID: &str = r#"{"version":1,"backend":"unelevated","mode":"workspace-write","network":false,
        "writableFolders":[{"path":"C:\\work\\app","protectedPaths":["C:\\work\\app\\.git"]}],
        "stateDir":"C:\\Users\\me\\.diffra\\agent\\sandbox"}"#;

    #[test]
    fn parses_a_valid_request() {
        let request = parse(VALID).unwrap();
        assert_eq!(request.backend, Backend::Unelevated);
        assert_eq!(request.mode, Mode::WorkspaceWrite);
        assert_eq!(request.writable_folders[0].protected_paths[0], PathBuf::from(r"C:\work\app\.git"));
    }

    #[test]
    fn rejects_another_version() {
        assert!(parse(&VALID.replace(r#""version":1"#, r#""version":2"#)).unwrap_err().contains("version 2"));
    }

    #[test]
    fn rejects_unknown_fields_and_relative_paths() {
        assert!(parse(&VALID.replace(r#""network":false"#, r#""network":false,"extra":1"#)).is_err());
        assert!(parse(&VALID.replace(r#""C:\\work\\app","protectedPaths""#, r#""app","protectedPaths""#)).is_err());
    }

    #[test]
    fn rejects_a_protected_folder_outside_its_writable_folder() {
        let json = VALID.replace(r#"["C:\\work\\app\\.git"]"#, r#"["C:\\other\\.git"]"#);
        assert!(parse(&json).unwrap_err().contains("is not inside"));
    }
}
