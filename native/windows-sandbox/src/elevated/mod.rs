// The elevated backend: commands run as a local sandbox user that `diffra sandbox setup` creates once with
// administrator rights. That user can read only what the users group and diffra's grants allow, can write only the
// writable folders of each run, and the offline one is blocked from the network by a firewall rule.

mod accounts;
mod credentials;
mod elevate;
mod firewall;
pub mod launch;
mod read_access;
pub mod runner;
pub mod setup;
mod state;
pub mod uninstall;

use crate::sid::lookup_account;
use std::path::Path;

/// The local group of the sandbox users; folder grants name it, so they apply to both users.
pub const GROUP_NAME: &str = "DiffraSandboxUsers";
/// The sandbox user for commands without network access.
pub const OFFLINE_USER: &str = "DiffraSandboxOffline";
/// The sandbox user for commands with network access.
pub const ONLINE_USER: &str = "DiffraSandboxOnline";

/// `diffra-sandbox status`: print whether the elevated backend is set up and its users still exist.
pub fn status(state_dir: &Path) -> Result<u8, String> {
    match state::load(state_dir) {
        Err(message) => println!("Elevated sandbox: {message}."),
        Ok(installed) => {
            let missing: Vec<&str> = [&installed.offline.name, &installed.online.name]
                .into_iter()
                .map(String::as_str)
                .filter(|name| !matches!(lookup_account(name), Ok(Some(_))))
                .collect();
            if missing.is_empty() {
                println!("Elevated sandbox: set up, with the users {OFFLINE_USER} and {ONLINE_USER}.");
            } else {
                println!("Elevated sandbox: the users {} are missing; run `diffra sandbox setup` again.", missing.join(", "));
            }
        }
    }
    Ok(0)
}
