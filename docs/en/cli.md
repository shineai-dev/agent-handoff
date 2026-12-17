**English** | [简体中文](../zh-CN/cli.md) · [← Back to README](../../README.md)

# CLI Reference

The `agent-handoff` CLI (`packages/cli`) exposes every discovery, export, cross-agent binding, configuration, Web UI, and MCP capability from a single binary.

```bash
# Run directly from the workspace build
node packages/cli/dist/index.js <command> [options]

# Or after linking globally (`pnpm --filter @agent-handoff/cli link --global`)
agent-handoff <command> [options]
```

---

## Subcommands

### `agent-handoff list`

List discovered local sessions across all detected built-in adapters and external plugins.

| Option | Description |
| --- | --- |
| `--agent <id>` | Filter by agent plugin ID (e.g. `claude`, `codex`, `antigravity`, `opencode`, `pi`, `workbuddy`, `codebuddy`, `dsh`). |
| `--cwd <path>` | Filter by working directory path. |
| `--query <q>` | Case-insensitive substring filter across session metadata. |
| `--limit <n>` | Maximum number of sessions to return (non-negative integer). |
| `--json` | Output the `SessionSummary[]` array as formatted JSON. |

```bash
# List the 20 most recent sessions across all agents
agent-handoff list --limit 20

# Find Codex sessions matching a topic in a specific workspace
agent-handoff list --agent codex --cwd /workspace/my-app --query "auth"

# Machine-readable JSON output
agent-handoff list --agent claude --json
```

---

### `agent-handoff export <agent>:<sessionId>`

Export a session into a recursive 3-layer handoff bundle (`main.md`, `history-full.md`, `manifest.json`, `assets/`, and recursive `subagents/`).

| Argument / Option | Description |
| --- | --- |
| `<target>` | Required session identifier in `<agent>:<sessionId>` format. |
| `--out <dir>` | Override the export root directory (defaults to configured `exportDir`, `$AGENT_HANDOFF_EXPORT_DIR`, or `~/.agent-handoff/exports`). |
| `--detail <level>` | Export detail preset: `conversation`, `clean`, `standard`, or `full`. |
| `--raw` | Export raw uncompressed tool outputs in `main.md` (overrides `toolOutputs` to `'raw'`). |
| `--to <agent:sessionId>` | Explicit target session for incremental intersection detection. |
| `--incremental` | Resolve the bound partner session from `~/.agent-handoff/state.sqlite` (or use `--to`) for incremental export. |
| `--since-turn <n>` | Manual 1-based start turn override for incremental export (positive integer). |
| `--full` | Force a full export even if `--to` or a persisted binding exists. Cannot be combined with `--incremental`. |
| `--copy-prompt` | Copy the generated paste-and-go handoff prompt to the system clipboard. |
| `--print-prompt` | Print the full paste-and-go handoff prompt to stdout. |
| `--json` | Output structured JSON (`exportDir`, `mainMdPath`, `historyFullMdPath`, `manifestPath`, `verify`, `prompt`, `handoffId`, `mode`, `cutTurnIndex`, `sinceTurn`, optional `matchedTier`, optional `copied`). |

```bash
# Standard full export and copy the paste-and-go prompt to clipboard
agent-handoff export claude:sess-123 --copy-prompt --print-prompt

# Compact clean export to a custom directory
agent-handoff export codex:019c1234 --detail clean --out /workspace/handoffs

# Full lossless raw outputs in main.md
agent-handoff export antigravity:conv-99 --detail full

# Incremental export against a bound partner session
agent-handoff export codex:019c1234 --incremental --copy-prompt

# Incremental export targeting a specific session or explicit start turn
agent-handoff export codex:019c1234 --to claude:sess-123 --print-prompt
agent-handoff export codex:019c1234 --since-turn 14 --json
```

---

### `agent-handoff bind <source> <target>`

Persist a cross-agent 1-to-1 session binding in `~/.agent-handoff/state.sqlite`.

A session can maintain at most one binding per partner agent (for example, `claude:s1 ↔ codex:s2` and `claude:s1 ↔ antigravity:s3` can coexist, while binding `claude:s1` to a new Codex session replaces its previous Codex binding). Binding a session to itself is rejected.

| Argument / Option | Description |
| --- | --- |
| `<source>` | Source session in `<agent>:<sessionId>` format. |
| `<target>` | Target session in `<agent>:<sessionId>` format. |
| `--json` | Output the persisted `SessionBinding` record as JSON. |

```bash
agent-handoff bind claude:sess-123 codex:019c1234
```

---

### `agent-handoff unbind <source>`

Remove persisted bindings for a session.

| Argument / Option | Description |
| --- | --- |
| `<source>` | Session in `<agent>:<sessionId>` format. |
| `--target-agent <agent>` | Only remove the binding with this specific partner agent. |
| `--json` | Output `{ "removed": <count> }` as JSON. |

```bash
# Remove only the Codex binding for claude:sess-123
agent-handoff unbind claude:sess-123 --target-agent codex

# Remove all bindings involving claude:sess-123
agent-handoff unbind claude:sess-123
```

---

### `agent-handoff bindings`

List persisted cross-agent session bindings.

| Option | Description |
| --- | --- |
| `--agent <id>` | Filter bindings where either side belongs to `<id>`. |
| `--session <id>` | Filter bindings where either side matches `<id>`. |
| `--json` | Output the `SessionBinding[]` array as JSON. |

```bash
agent-handoff bindings
agent-handoff bindings --agent codex --json
```

---

### `agent-handoff config`

Inspect or atomically update persistent settings in `~/.agent-handoff/config.json` (and probe local `rtk` availability).

> When mutating options are passed, `agent-handoff config` reads the underlying config file without environment overrides, validates the update with Zod, and writes it atomically back to disk.

| Option | Description |
| --- | --- |
| `--mode <mode>` | Compressor mode: `builtin`, `rtk-log`, `rtk-summary`, or `external`. |
| `--rtk-path <path>` | Path or binary name for `rtk` (default: `rtk`). |
| `--min-lines <n>` | Minimum output line count before invoking `rtk` (integer `>= 1`, default: `20`). |
| `--timeout <ms>` | Timeout in milliseconds for `rtk` or external compressors (`100`..`60000`, default: `3000`). |
| `--export-dir <dir>` | Default export root directory (pass `""` to unset). |
| `--clear-export-dir` | Unset the configured `exportDir` (reverts to `~/.agent-handoff/exports`). |
| `--detail <level>` | Default export detail preset: `conversation`, `clean`, `standard`, or `full`. |
| `--raw-outputs <bool>` | Toggle `toolOutputs` between raw (`true`) and compressed (`false`). |
| `--external-cmd <cmd>` | External compressor command string (split respecting quotes) used when `--mode external` is active. |
| `--json` | Output `{ config, rtk, configPath }` as JSON. |

```bash
# Inspect current effective config and local rtk detection
agent-handoff config

# Enable local rtk compression with a 25-line threshold
agent-handoff config --mode rtk-log --min-lines 25

# Set a default export directory and clean detail preset
agent-handoff config --export-dir /workspace/handoffs --detail clean

# Clear custom export directory
agent-handoff config --clear-export-dir
```

---

### `agent-handoff ui`

Start the local loopback Web UI server (`127.0.0.1`) with per-session Bearer token authentication.

| Option | Description |
| --- | --- |
| `--port <port>` | Port to listen on (`0`..`65535`; defaults to ephemeral port). |
| `--app` | Launch in a standalone Chromium app window (Edge / Chrome / Brave / Chromium), falling back to the default browser. |
| `--no-open` | Print the authenticated URL without opening a browser automatically. |

```bash
agent-handoff ui
agent-handoff ui --app
agent-handoff ui --port 4310 --no-open
```

---

### `agent-handoff mcp`

Start the stdio MCP server for direct integration with AI coding clients. All protocol traffic uses `stdin`/`stdout` with zero stdout logging.

| Option | Description |
| --- | --- |
| `--out <dir>` | Default export root directory for `export_session`. |

```bash
agent-handoff mcp
agent-handoff mcp --out /workspace/handoffs
```

---

### `agent-handoff plugins`

List all built-in adapters and external ESM plugins from `~/.agent-handoff/plugins/`, along with their `detect()` status and any `loadErrors`.

| Option | Description |
| --- | --- |
| `--json` | Output `{ plugins, loadErrors }` as JSON. |

```bash
agent-handoff plugins
agent-handoff plugins --json
```

---

## Environment Variables

| Variable | Purpose | Default |
| --- | --- | --- |
| `AGENT_HANDOFF_CONFIG_PATH` | Override path to persistent `config.json`. | `~/.agent-handoff/config.json` |
| `AGENT_HANDOFF_EXPORT_DIR` | Override default export root directory. | `~/.agent-handoff/exports` |
| `AGENT_HANDOFF_STATE_DB` | Override path to the SQLite state database (bindings, handoff lineage, turn fingerprints). | `~/.agent-handoff/state.sqlite` |
| `AGENT_HANDOFF_PLUGINS_DIR` | Override directory scanned for external `.js` / `.mjs` / package plugins. | `~/.agent-handoff/plugins` |
| `AGENT_HANDOFF_COMPRESSOR_MODE` | Override compressor mode (`builtin`, `rtk-log`, `rtk-summary`, `external`). | `builtin` |
| `AGENT_HANDOFF_USE_RTK` | Set to `1` to enable `rtk-log` mode when `AGENT_HANDOFF_COMPRESSOR_MODE` is not set. | Unset |
| `AGENT_HANDOFF_COMPRESSOR_CMD` | Command string (split respecting quotes) for external compression; implies `external` mode if `AGENT_HANDOFF_COMPRESSOR_MODE` is unset. | Unset |

---

## Persistent Configuration (`~/.agent-handoff/config.json`)

`agent-handoff` persists settings in `~/.agent-handoff/config.json` (validated via `HandoffConfigSchema`). Below is a complete example:

```json
{
  "exportDir": "/workspace/handoffs",
  "export": {
    "detail": "standard",
    "profile": {
      "preset": "standard",
      "toolCalls": "all",
      "toolOutputs": "compressed",
      "includeFailedCalls": true,
      "includeThinking": false,
      "includeNotices": true,
      "onlyFinalAssistant": false
    },
    "rawOutputs": false
  },
  "compressor": {
    "mode": "rtk-log",
    "rtkPath": "rtk",
    "minLinesForRtk": 20,
    "timeoutMs": 3000,
    "externalCommand": []
  }
}
```
