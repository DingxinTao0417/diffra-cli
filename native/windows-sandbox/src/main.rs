// diffra-sandbox: runs commands under diffra's Windows sandbox policy, and installs the elevated backend.
//
//   diffra-sandbox run --policy <request JSON> -- <program> [arguments...]
//   diffra-sandbox setup|uninstall|status --state-dir <folder>
//
// diffra builds the request (see request.rs). `run` exits with the command's exit code. Errors of the helper
// itself go to stderr with the prefix "diffra-sandbox:" and exit code 125, so they cannot be mistaken for the
// command's own output. The elevated-* and sandbox-user-run commands are internal steps of setup, uninstall, and
// elevated runs.

#[cfg(not(windows))]
compile_error!("diffra-sandbox only builds for Windows");

mod acl;
mod command_line;
mod elevated;
mod request;
mod sid;
mod spawn;
mod token;
mod unelevated;

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::ExitCode;

/// Exit code for failures of the helper, as opposed to failures of the command it runs.
const HELPER_FAILURE: u8 = 125;

fn main() -> ExitCode {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    match dispatch(&args) {
        Ok(code) => ExitCode::from(code),
        Err(message) => {
            eprintln!("diffra-sandbox: {message}");
            ExitCode::from(HELPER_FAILURE)
        }
    }
}

const USAGE: &str = "usage: diffra-sandbox run --policy <JSON> -- <program> [arguments...]\n       diffra-sandbox setup|uninstall|status --state-dir <folder>";

fn dispatch(args: &[OsString]) -> Result<u8, String> {
    let (command, rest) = args.split_first().ok_or(USAGE)?;
    match command.to_str() {
        Some("run") => {
            let (policy, request, program) = parse_run(rest)?;
            match request.backend {
                request::Backend::Unelevated => unelevated::run(&request, &command_line::build(program)?),
                request::Backend::Elevated => elevated::launch::run(&request, policy, program),
            }
        }
        Some("sandbox-user-run") => {
            let (_, request, program) = parse_run(rest)?;
            elevated::runner::run(&request, &command_line::build(program)?)
        }
        Some("setup") => elevated::setup::setup(&parse_state_dir(rest)?),
        Some("uninstall") => elevated::uninstall::uninstall(&parse_state_dir(rest)?),
        Some("status") => elevated::status(&parse_state_dir(rest)?),
        Some("elevated-setup") => match rest {
            [flag, state_dir, owner_flag, owner] if flag == "--state-dir" && owner_flag == "--owner" => {
                let owner = owner.to_str().ok_or("the owner SID is not valid Unicode")?;
                Ok(elevated::setup::elevated_setup(&PathBuf::from(state_dir), owner))
            }
            _ => Err(USAGE.to_string()),
        },
        Some("elevated-uninstall") => Ok(elevated::uninstall::elevated_uninstall(&parse_state_dir(rest)?)),
        _ => Err(USAGE.to_string()),
    }
}

fn parse_run(args: &[OsString]) -> Result<(&str, request::Request, &[OsString]), String> {
    match args {
        [flag, policy, separator, program @ ..] if flag == "--policy" && separator == "--" && !program.is_empty() => {
            let policy = policy.to_str().ok_or("the --policy value is not valid Unicode")?;
            Ok((policy, request::parse(policy)?, program))
        }
        _ => Err(USAGE.to_string()),
    }
}

fn parse_state_dir(args: &[OsString]) -> Result<PathBuf, String> {
    match args {
        [flag, state_dir] if flag == "--state-dir" => Ok(PathBuf::from(state_dir)),
        _ => Err(USAGE.to_string()),
    }
}
