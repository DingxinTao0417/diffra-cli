# Sandbox Commands and Edits

The sandbox limits what the model's commands and file edits can change. With it on, commands run by the `bash` and `powershell` tools, and the `write` and `edit` tools, can write only in the working folder, the temp folder, and folders you allow, and can reach the network only if you allow it. The sandbox is off by default.

The operating system enforces the limits for commands: Seatbelt on macOS, and a restricted token or a separate sandbox user on Windows. The `write` and `edit` tools run inside Diffra, so Diffra checks their paths against the same policy. Linux has no sandbox backend yet; with the sandbox on, commands there fail instead of running unsandboxed.

## Turn it on

Add a `sandbox` object to your user settings (`~/.diffra/agent/settings.json`):

```json
{
  "sandbox": {
    "mode": "workspace-write",
    "network": false,
    "writableRoots": ["~/.npm"]
  }
}
```

| Setting | Values | Default | Description |
|---|---|---|---|
| `sandbox.mode` | `off`, `read-only`, `workspace-write` | `off` | `read-only` allows no writes. `workspace-write` allows writes in the working folder, the temp folder, and `writableRoots`. |
| `sandbox.network` | boolean | `false` | Lets commands use the network. |
| `sandbox.writableRoots` | string array | `[]` | More absolute folders that `workspace-write` allows writing, such as a package manager's cache. `~` is your home folder. |
| `sandbox.windows` | `unelevated`, `elevated` | `unelevated` | How the sandbox works on Windows; see [Windows](#windows). |

Diffra reads these settings from your user settings only. A project's `.diffra/settings.json` cannot change them, so a repository you open cannot turn the sandbox off or widen it. Settings apply to the next command after a change; you do not need to restart.

Inside every writable folder, `.git`, `.diffra`, and `.agents` stay read-only. Git runs hooks from `.git` the next time you use it outside the sandbox, and `.diffra` and `.agents` hold settings, extensions, and skills that Diffra loads, so a command must not change them. A `git commit` therefore fails inside the sandbox; see [Denied actions](#denied-actions).

`diffra sandbox status` prints the settings in effect, and on Windows whether the elevated sandbox is set up.

## What the sandbox covers

| Covered | Not covered |
|---|---|
| Commands of the `bash` and `powershell` tools, also in subagents | Commands you run yourself with `!` |
| The `write` and `edit` tools | Extensions, MCP servers, hooks, and language servers, which run as you |
| | Reading files: commands can read what your account can read, except on Windows with the elevated backend |

The sandbox protects your files from mistakes and from instructions planted in content the model reads. It is not a boundary for code you install: extensions and MCP servers run with your full rights. For full isolation, run Diffra in a container or a virtual machine; see [Isolate Diffra](containerization.md).

## Denied actions

When the sandbox blocks a command, the command fails with an error such as `Operation not permitted` or `Access is denied`. When the `write` or `edit` tool targets a path the sandbox does not allow, the tool fails with the reason.

In the approval modes that ask before acting (`default`, `auto-edit`, and `auto`), Diffra then asks whether to run that one action without the sandbox. **Yes, run it without the sandbox once** runs it again unsandboxed; **No** keeps the failure, and the model is told the sandbox probably blocked it. In `yolo` and `plan` mode, and without an interactive UI, Diffra never asks: the action stays denied. See [Approve Tool Calls](approval-modes.md).

Diffra recognizes a blocked command by its output: a non-zero exit code together with a message such as `Operation not permitted`, `Permission denied`, `Read-only file system`, or `Access is denied`. A command that fails for another reason and prints one of these messages also leads to the question.

## macOS

Commands run under Seatbelt, the kernel sandbox of macOS, through the system's `/usr/bin/sandbox-exec`. It needs no setup and works on Intel and Apple silicon Macs.

- Reads are not limited.
- Writes outside the writable folders, and into the protected folders, fail with `Operation not permitted`. A command also cannot rename or delete a writable folder itself, which would move its protected folders out of reach.
- With `network: false`, every socket is blocked: the internet, `localhost`, and Unix sockets such as the ones of `ssh-agent` and Docker. With `network: true`, all of them are allowed; Seatbelt cannot allow some hosts and block others.
- Package managers write caches in your home folder (`~/.npm`, `~/Library/Caches`). Add those folders to `writableRoots` if commands should install packages.

## Windows

Windows has two backends. Both run the command through `diffra-sandbox.exe`, a helper Diffra downloads on first use.

| | `unelevated` (default) | `elevated` |
|---|---|---|
| Setup | None | `diffra sandbox setup` once, as administrator |
| Writes outside the writable folders | Blocked | Blocked |
| Deletes and moves outside the writable folders | **Not blocked** | Blocked |
| Reads | Not limited | Limited to what the Users group can read and to your profile, except the folders listed below |
| Network with `network: false` | Common tools are pointed at a closed proxy; a program can still connect | Blocked by a Windows Firewall rule |
| The `bash` tool (Git Bash) | Cannot run; the `powershell` tool replaces it | Runs |

### Unelevated

The command runs as you, with a restricted token. Windows checks every write against the token's restricting identities, which only the writable folders allow. Diffra adds a permission entry for each writable folder the first time a command writes there, and a deny entry for each protected folder that exists at that moment; the entries stay, so later commands start without delay. In a large folder, adding the first entry can take a while.

The restricted token does not limit deletes: Windows does not count deleting a file as a write there, so a command can delete, or move out of its folder, any file you can delete. It also does not limit reads or the network. Use the elevated backend when that matters.

Git Bash cannot start with a restricted token, so while the sandbox is on with this backend, sessions use the `powershell` tool instead of the `bash` tool.

### Elevated

`diffra sandbox setup` asks Windows for administrator rights once, then:

- creates the local group `DiffraSandboxUsers` and the users `DiffraSandboxOffline` and `DiffraSandboxOnline`, hidden from the sign-in screen, with random passwords that Diffra keeps encrypted for your account (DPAPI) in `~/.diffra/agent/sandbox`;
- adds a Windows Firewall rule that blocks outbound connections of `DiffraSandboxOffline`, and warns if the firewall is off for a network profile, where the rule has no effect;
- grants the group read access to the folders and files directly in your profile, except `.ssh`, `.tsh`, `.brev`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, `.config`, `.npm`, `.pki`, `.terraform.d`, and `.diffra`. In a large profile this takes a few minutes.

Then set `"windows": "elevated"` in the `sandbox` settings. Commands run as `DiffraSandboxOffline`, or as `DiffraSandboxOnline` with `network: true`, with a restricted token that limits writes to the writable folders of the current command. Each writable folder gets permission entries for the group and for the current command.

Git refuses to work in a repository that another account owns, so Diffra marks the repository of the working folder, and the repositories inside it, as safe for sandboxed commands (`safe.directory`, set through `GIT_CONFIG_*` variables).

`diffra sandbox uninstall` removes the firewall rule, the two users with their profiles, and the group, again as administrator. Folders the sandbox used keep their permission entries for the removed group; Windows shows them as an unknown account, and they grant nothing.

### HTTPS with `network: true`

Windows' own TLS library, Schannel, refuses restricted tokens, which both backends use. Programs that rely on it cannot open HTTPS connections in the sandbox:

- Git: Diffra sets `http.sslBackend` to `openssl` for sandboxed commands, so git uses the OpenSSL that Git for Windows ships, with Git's own list of certificate authorities. If your network needs a certificate that only the Windows certificate store has, such as a company proxy's, git fails with a certificate error in the sandbox; add that certificate to the file that git's `http.sslCAInfo` names.
- `curl`, both Windows' own and the one in Git Bash, and PowerShell's `Invoke-WebRequest` and `Invoke-RestMethod` fail. When a command fails with `SEC_E_NO_CREDENTIALS`, as `curl` does, Diffra asks whether to run it without the sandbox, as for other denials. PowerShell's error message does not tell the cause, so Diffra does not ask there.
- Node, npm, Python, and Go programs bring their own TLS and work.

### The helper

Diffra downloads `diffra-sandbox.exe` from Diffra's GitHub releases on first use, checks it against a SHA-256 hash pinned in Diffra, and stores it in `~/.diffra/agent/bin`. With `DIFFRA_OFFLINE` set, Diffra does not download it. Set `DIFFRA_SANDBOX_HELPER` to the path of a `diffra-sandbox.exe` you built from `native/windows-sandbox` to use that instead.

The helper sends no telemetry.
