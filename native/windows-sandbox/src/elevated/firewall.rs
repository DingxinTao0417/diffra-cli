// The Windows Firewall rule that keeps the offline sandbox user off the network. Windows Firewall matches outbound
// connections by the account that owns the process, which PowerShell's NetSecurity module exposes as -LocalUser.
// Needs administrator rights.

use std::path::PathBuf;
use std::process::Command;

const RULE_NAME: &str = "DiffraSandboxOffline";

/// Block outbound connections of the user with the SID `user_sid`. Returns warnings for firewall profiles that are
/// turned off, where the rule has no effect.
pub fn block_network(user_sid: &str) -> Result<Vec<String>, String> {
    let script = format!(
        "$ErrorActionPreference = 'Stop'; \
         Remove-NetFirewallRule -Name '{RULE_NAME}' -ErrorAction SilentlyContinue; \
         New-NetFirewallRule -Name '{RULE_NAME}' -DisplayName 'diffra sandbox: no network for the offline sandbox user' \
         -Direction Outbound -Action Block -Profile Any -LocalUser 'D:(A;;CC;;;{user_sid})' | Out-Null; \
         Get-NetFirewallProfile | Where-Object {{ -not $_.Enabled }} | ForEach-Object {{ $_.Name }}"
    );
    let disabled = run_powershell(&script)?;
    Ok(disabled
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|profile| {
            format!(
                "Windows Firewall is off for the {} profile, so commands without network access can still reach the network on such networks.",
                profile.trim()
            )
        })
        .collect())
}

/// Remove the rule. A missing rule is not an error.
pub fn remove_rule() -> Result<(), String> {
    run_powershell(&format!("Remove-NetFirewallRule -Name '{RULE_NAME}' -ErrorAction SilentlyContinue")).map(|_| ())
}

fn run_powershell(script: &str) -> Result<String, String> {
    // The system copy, not whichever powershell.exe comes first on PATH.
    let system_root = std::env::var_os("SystemRoot").ok_or("SystemRoot is not set")?;
    let powershell = PathBuf::from(system_root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let output = Command::new(powershell)
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .output()
        .map_err(|error| format!("cannot start PowerShell: {error}"))?;
    if !output.status.success() {
        return Err(format!(
            "cannot change the Windows Firewall rule: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}
