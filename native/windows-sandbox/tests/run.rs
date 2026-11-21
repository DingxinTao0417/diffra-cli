// End-to-end tests of `diffra-sandbox run` with the unelevated backend: real tokens, permissions, and processes.
#![cfg(windows)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const HELPER: &str = env!("CARGO_BIN_EXE_diffra-sandbox");

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> TempDir {
        let path = std::env::temp_dir().join(format!("diffra-sandbox-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).unwrap();
        TempDir(path.canonicalize().map(strip_verbatim).unwrap())
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// canonicalize() returns `\\?\C:\...`; diffra sends plain absolute paths.
fn strip_verbatim(path: PathBuf) -> PathBuf {
    PathBuf::from(path.to_string_lossy().trim_start_matches(r"\\?\"))
}

fn workspace_policy(workspace: &Path, state: &Path) -> String {
    serde_json::json!({
        "version": 1,
        "backend": "unelevated",
        "mode": "workspace-write",
        "network": false,
        "writableFolders": [{ "path": workspace, "protectedPaths": [workspace.join(".git")] }],
        "stateDir": state,
    })
    .to_string()
}

fn run(policy: &str, cwd: &Path, program: &[&str]) -> Output {
    Command::new(HELPER).args(["run", "--policy", policy, "--"]).args(program).current_dir(cwd).output().unwrap()
}

#[test]
fn writes_in_the_workspace_and_passes_the_exit_code_through() {
    let workspace = TempDir::new("write");
    let state = TempDir::new("write-state");
    let output = run(
        &workspace_policy(&workspace.0, &state.0),
        &workspace.0,
        &["cmd", "/d", "/c", "echo", "ok>", "ok.txt", "&", "exit", "7"],
    );
    assert_eq!(output.status.code(), Some(7), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(fs::read_to_string(workspace.0.join("ok.txt")).unwrap().trim(), "ok");
}

#[test]
fn denies_writes_outside_the_workspace_and_inside_git() {
    let workspace = TempDir::new("deny");
    let outside = TempDir::new("deny-outside");
    let state = TempDir::new("deny-state");
    fs::create_dir(workspace.0.join(".git")).unwrap();
    fs::write(workspace.0.join(".git").join("config"), "[core]\n").unwrap();
    let policy = workspace_policy(&workspace.0, &state.0);
    let target = outside.0.join("escape.txt");
    let escape = run(&policy, &workspace.0, &["cmd", "/d", "/c", "echo", "no>", target.to_str().unwrap()]);
    assert_ne!(escape.status.code(), Some(0));
    assert!(!target.exists());
    let git = run(&policy, &workspace.0, &["cmd", "/d", "/c", "echo", "x>>", r".git\config"]);
    assert_ne!(git.status.code(), Some(0));
    assert_eq!(fs::read_to_string(workspace.0.join(".git").join("config")).unwrap(), "[core]\n");
}

#[test]
fn read_only_mode_denies_writes_in_the_working_folder() {
    let workspace = TempDir::new("read-only");
    let state = TempDir::new("read-only-state");
    let policy = serde_json::json!({
        "version": 1,
        "backend": "unelevated",
        "mode": "read-only",
        "network": false,
        "writableFolders": [],
        "stateDir": state.0,
    })
    .to_string();
    let output = run(&policy, &workspace.0, &["cmd", "/d", "/c", "echo", "no>", "file.txt"]);
    assert_ne!(output.status.code(), Some(0));
    assert!(!workspace.0.join("file.txt").exists());
}

#[test]
fn passes_quoted_arguments_and_output_through_unchanged() {
    let workspace = TempDir::new("quote");
    let state = TempDir::new("quote-state");
    let output = run(
        &workspace_policy(&workspace.0, &state.0),
        &workspace.0,
        &["powershell.exe", "-NoProfile", "-Command", r#"Write-Output 'say "hi" \ there'"#],
    );
    assert_eq!(output.status.code(), Some(0), "{}", String::from_utf8_lossy(&output.stderr));
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), r#"say "hi" \ there"#);
}

#[test]
fn reports_its_own_failures_with_exit_code_125() {
    let workspace = TempDir::new("invalid");
    let output = run("{\"version\":9}", &workspace.0, &["cmd", "/c", "exit", "0"]);
    assert_eq!(output.status.code(), Some(125));
    assert!(String::from_utf8_lossy(&output.stderr).starts_with("diffra-sandbox: invalid --policy"));
}
