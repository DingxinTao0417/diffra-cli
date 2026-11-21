# Use Language Servers (Experimental)

With LSP on, the agent can ask your project's language servers about code through the `lsp` tool: where a symbol is defined, implemented, and used, its type, the symbols of a file or the workspace, the call hierarchy, compiler diagnostics, and code actions. LSP is experimental and off by default. It comes from the built-in extension `builtin:lsp`.

## Turn it on

Any of these turns LSP on for the session:

- `--experimental-lsp`
- `DIFFRA_ENABLE_LSP=1`
- `"tools": { "lspEnabled": true }` in your user settings (`~/.diffra/agent/settings.json`). Project settings cannot turn it on, because it starts programs.

`DIFFRA_DISABLE_LSP=1` turns it off and wins over the others. The setting is read when a session starts.

## Configure servers

Diffra bundles and detects no servers: install them yourself and list them in `.lsp.json` at the project root. Each key is a language id:

```json
{
  "typescript": {
    "command": "typescript-language-server",
    "args": ["--stdio"],
    "extensionToLanguage": { ".ts": "typescript", ".tsx": "typescriptreact" }
  },
  "go": { "command": "gopls" }
}
```

| Field | Default | Meaning |
|---|---|---|
| `command` | required for `stdio` | Program to run: a name found on `PATH`, an absolute path, or a path inside the project |
| `args` | `[]` | Its arguments |
| `transport` | `stdio` | `stdio`, or `tcp`/`socket` with `socket: { host, port }` or `socket: { path }`; `command` is then optional and started first |
| `env` | `{}` | Extra environment. `PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, and similar keys are ignored |
| `extensionToLanguage` | common extensions | File extensions the server serves, mapped to language ids |
| `initializationOptions` | none | Sent with `initialize` |
| `settings` | none | Sent with `workspace/didChangeConfiguration` and returned for `workspace/configuration` |
| `workspaceFolder` | project root | A folder inside the project to open |
| `startupTimeout`, `shutdownTimeout` | 10000, 5000 ms | Limits for starting and stopping |
| `restartOnCrash`, `maxRestarts` | `false`, 3 | Restart a server that exits |

Servers run without a shell. On Windows, start a `.cmd` shim through `cmd`: `"command": "cmd", "args": ["/c", "typescript-language-server", "--stdio"]`.

Servers start with the session, after `<command> --version` shows that the command exists. A repository's `.lsp.json` names programs to run, so its servers start only in a folder you explicitly trusted with `/trust` (or the trust prompt); otherwise `/lsp` shows them as skipped.

`/lsp` lists the servers with their command, languages, and status (`starting`, `ready`, `failed` with the reason, or `skipped`).

## The lsp tool

| Operation | Needs | Returns |
|---|---|---|
| `goToDefinition`, `goToImplementation`, `findReferences` | `filePath`, `line` (`character`) | Locations, as `path:line:column [server]` |
| `hover` | `filePath`, `line` (`character`) | Type and documentation |
| `documentSymbol` | `filePath` | Symbols with kind and container |
| `workspaceSymbol` | `query` | Matching symbols, and the references of the best match |
| `prepareCallHierarchy` | `filePath`, `line` (`character`) | Call hierarchy items, with JSON to pass on |
| `incomingCalls`, `outgoingCalls` | `callHierarchyItem` | Callers or callees |
| `diagnostics` | `filePath` | Errors and warnings of the file |
| `workspaceDiagnostics` | nothing | Diagnostics of all files the servers reported |
| `codeActions` | `filePath`, `line` (`endLine`, `endCharacter`, `diagnostics`, `codeActionKinds`) | Available fixes and refactorings |

Lines and columns are 1-based. `serverName` asks one server; `limit` caps the results (defaults: 20 definitions, implementations, workspace symbols, call hierarchy items, and code actions; 50 references, document symbols, and workspace diagnostics). With several servers for a file, the first one with results answers. Each request may take 15 seconds; a server that is still loading the project on its first request can need longer, so ask again.

Diagnostics come from the server's pull diagnostics where it offers them, otherwise from what it pushed after the file was opened. Edits do not report diagnostics on their own: the agent asks with `diagnostics`.

## Differences from Qwen Code

- Servers come only from the project's `.lsp.json`; extensions cannot add servers.
- A project's servers need a trust decision saved for the folder; Diffra's automatic trust of folders without project resources is not enough.
- There is no `--debug` log of LSP traffic and no line in `/status`.
