# Environment Variables

Diffra uses environment variables in three ways:

- Variables such as `DIFFRA_OFFLINE` configure the Diffra process.
- Diffra sets process markers so child processes can identify Diffra as the launching agent.
- Commands run by the LLM-callable shell tools receive `PI_*` variables describing the current session.

Provider API-key variables are documented separately in [Providers](providers.md#use-an-api-key-from-the-environment).

## Process Marker

The CLI and RPC entry points set two process markers:

- `AI_AGENT=diffra` is a generic marker that lets tooling identify Diffra as the agent that launched the process.
- `DIFFRA_CODING_AGENT=true` is Pi-specific and lets child processes detect that they run inside Diffra.

Child processes inherit both markers. They are not session-specific and are not set automatically when Diffra is embedded through the SDK.

## Shell Tool Session Environment

Commands run by the `bash` and `powershell` tools receive the current Diffra session state:

| Variable | Description |
|----------|-------------|
| `DIFFRA_SESSION_ID` | Current session ID |
| `DIFFRA_SESSION_FILE` | Absolute path to the current session JSONL file; unset for ephemeral sessions |
| `DIFFRA_PROVIDER` | Currently selected model provider |
| `DIFFRA_MODEL` | Currently selected model ID |
| `DIFFRA_REASONING_LEVEL` | Current effective reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` |

The values are resolved when each command starts. Switching models or changing the reasoning level therefore affects the next shell command without restarting Diffra. `DIFFRA_PROVIDER` and `DIFFRA_MODEL` identify the selected Diffra model, not a different upstream model that a router may choose internally.

When asked which model or provider is running, inspect these variables instead of inferring the answer from the system prompt:

```bash
printf '%s/%s\n' "$DIFFRA_PROVIDER" "$DIFFRA_MODEL"
printf 'reasoning=%s session=%s\n' "$DIFFRA_REASONING_LEVEL" "$DIFFRA_SESSION_ID"
```

The session file can be inspected directly when the session is persistent:

```bash
if [ -n "$DIFFRA_SESSION_FILE" ]; then
  tail -n 1 "$DIFFRA_SESSION_FILE"
fi
```

These variables are injected into the LLM-callable `bash` and `powershell` tools. They are not injected into user-entered `!` or `!!` commands.

### Custom Shell Tools

Tools created with `createBashTool()` or `createPowerShellTool()` expose the session environment by default when registered with Diffra. Injection happens before `spawnHook`, so a hook receives the variables in `ctx.env`:

```typescript
const bashTool = createBashTool(cwd, {
  spawnHook: (ctx) => ({
    ...ctx,
    env: { ...ctx.env, CI: "1" },
  }),
});
```

Disable session metadata independently of the spawn hook:

```typescript
const powershellTool = createPowerShellTool(cwd, {
  exposeSessionEnvironment: false,
  spawnHook: (ctx) => ctx,
});
```

When disabled, Diffra removes inherited values for these variables so nested Diffra processes do not expose stale parent-session metadata.

## Diffra Process Configuration

These variables are read by Diffra itself:

| Variable | Description |
|----------|-------------|
| `DIFFRA_CODING_AGENT_DIR` | Override the config directory; default is `~/.diffra/agent` |
| `DIFFRA_CODING_AGENT_SESSION_DIR` | Override session storage; overridden by `--session-dir` |
| `DIFFRA_PACKAGE_DIR` | Override the package directory, useful for Nix/Guix store paths |
| `DIFFRA_OFFLINE` | Disable automatic network activity, including model catalog refreshes |
| `DIFFRA_SANDBOX_HELPER` | Path of a `diffra-sandbox.exe` to use instead of the downloaded one (Windows [sandbox](sandbox.md)) |
| `DIFFRA_MEMORY_BASE_DIR` | Base directory of [auto memory](memory.md) instead of the agent directory |
| `DIFFRA_ENABLE_LSP`, `DIFFRA_DISABLE_LSP` | Set to `1` to turn [LSP code intelligence](lsp.md) on or off; off wins |
| `DIFFRA_DISABLE_CRON` | Set to `1` to turn [scheduled tasks](scheduled-tasks.md) off |
| `DIFFRA_CRON_MAX_AGE_DAYS` | Days until a recurring scheduled job expires, overriding `experimental.cronRecurringMaxAgeDays`; `0` for never |
| `DIFFRA_WEB_FETCH_PROCESSING_TIMEOUT_MS` | Time limit of `web_fetch`'s model step (default 300000) |
| `ENABLE_WEB_SEARCH`, `WEB_SEARCH_*` | Configure [`web_search`](web-tools.md#settings) |
| `DIFFRA_SKIP_VERSION_CHECK` | Disable the npm registry latest-version request |
| `DIFFRA_SELF_UPDATE_COMMAND` | Command `diffra update` runs to update Diffra itself, split on whitespace, with `{packageName}`, `{version}`, and `{installSpec}` placeholders. Takes precedence over the `selfUpdateCommand` setting. See [Custom update command](cli.md#custom-update-command) |
| `DIFFRA_TELEMETRY` | Override provider attribution headers: `1`/`true`/`yes` or `0`/`false`/`no` |
| `DIFFRA_CODEMODE_MAX_WORKERS` | Maximum codemode workers alive at once across all sessions in the process; default `2`. Each worker's script may use up to 256 MB. Raise it when one process runs several sessions, such as in-process subagents. Further scripts wait for a free worker. See [Codemode](codemode.md) |
| `DIFFRA_CACHE_RETENTION` | Set to `long` for extended provider prompt caching where supported |
| `DIFFRA_SHARE_VIEWER_URL` | Override the base URL used by `/share` |
| `DIFFRA_RADIUS_GATEWAY` | Override the Radius gateway origin used by `/bug` uploads |
| `DIFFRA_CLEAR_ON_SHRINK` | Set to `1` to clear empty rows when rendered content shrinks; the `terminal.clearOnShrink` setting takes precedence. See [Settings](settings.md) |
| `DIFFRA_HARDWARE_CURSOR` | Set to `1` to show the hardware cursor; see [Terminal setup](terminal-setup.md) |
| `DIFFRA_CLIPBOARD_OSC52` | Set to `1` to also send copied text to the terminal with OSC 52 after the local clipboard write, as Diffra does over SSH. Use it when a remote client reaches Diffra without SSH variables, such as a multiplexer attached from another machine or a remote IDE daemon |
| `DIFFRA_HYPERLINKS` | Override OSC 8 hyperlink detection with `1`, `0`, or `auto` |
| `DIFFRA_PROGRAM_STATUS` | Override OSC 7501 program status detection: `1` always reports, `0` never reports; otherwise Diffra reports only after the terminal confirms support. See [Terminal setup](terminal-setup.md#program-status) |
| `DIFFRA_IMAGE_PROTOCOL` | Override inline image detection with `kitty`, `iterm2`, `none`, or `auto` |
| `DIFFRA_TRUE_COLOR` | Override truecolor detection with `1`, `0`, or `auto` |
| `DIFFRA_TUI_ESC_TIMEOUT` | How long to wait after a lone ESC before treating it as Escape, in milliseconds; defaults to `100` over SSH and `10` otherwise. Increase if Alt-key input is misread as Escape |
| `VISUAL`, `EDITOR` | External editor fallback when `externalEditor` is unset |
| `HTTP_PROXY`, `HTTPS_PROXY` | Proxy outbound HTTP requests |

Provider credentials such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and provider-specific configuration are listed in [Providers](providers.md#use-an-api-key-from-the-environment).
