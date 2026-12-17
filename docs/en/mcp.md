**English** | [简体中文](../zh-CN/mcp.md) · [← Back to README](../../README.md)

# MCP Server Integration

`agent-handoff` includes a local **stdio MCP server** (`agent-handoff mcp`) built on `@modelcontextprotocol/sdk`. It lets your target coding agent discover sessions, inspect compressed handoff timelines, drill into exact `history-full.md` line ranges or nested subagent transcripts on demand, and export bundles to disk—without pasting giant files into context upfront.

---

## How Stdio MCP Works

- **Clean framing:** `packages/core`, `packages/adapters`, and `packages/server` never emit logs to `stdout`, guaranteeing clean JSON-RPC framing over `stdio`.
- **Read-only inspection + explicit export:** `list_sessions`, `read_handoff`, and `read_supplement` are annotated with `readOnlyHint: true` and backed by an in-memory `SessionCache`. Only `export_session` writes an atomic bundle to disk.
- **Configuration inheritance:** On startup, `agent-handoff mcp` loads `~/.agent-handoff/config.json` (respecting environment overrides) for its default `exportRoot`, `compressor`, and `exportProfile`. Pass `--out <dir>` to override the export root per MCP instance.

---

## Client Setup

Replace `/workspace/agent-handoff/packages/cli/dist/index.js` with the built CLI entrypoint path on your machine (or use `"command": "agent-handoff", "args": ["mcp"]` if linked globally).

### Claude Code

Add via the `claude mcp add` CLI:

```bash
claude mcp add --transport stdio agent-handoff -- node /workspace/agent-handoff/packages/cli/dist/index.js mcp
```

Or add `.mcp.json` to your project root:

```json
{
  "mcpServers": {
    "agent-handoff": {
      "command": "node",
      "args": ["/workspace/agent-handoff/packages/cli/dist/index.js", "mcp"],
      "env": {
        "AGENT_HANDOFF_EXPORT_DIR": "/workspace/handoffs"
      }
    }
  }
}
```

### Codex CLI

Add the following block to `~/.codex/config.toml`:

```toml
[mcp_servers.agent-handoff]
command = "node"
args = ["/workspace/agent-handoff/packages/cli/dist/index.js", "mcp"]

# Optional: override export directory or compressor mode
# [mcp_servers.agent-handoff.env]
# AGENT_HANDOFF_EXPORT_DIR = "/workspace/handoffs"
# AGENT_HANDOFF_COMPRESSOR_MODE = "rtk-log"
```

### Cursor / Windsurf / Antigravity

Add to your client's MCP configuration file (`mcpServers` JSON):

```json
{
  "mcpServers": {
    "agent-handoff": {
      "command": "node",
      "args": [
        "/workspace/agent-handoff/packages/cli/dist/index.js",
        "mcp",
        "--out",
        "/workspace/handoffs"
      ]
    }
  }
}
```

On Windows, use forward slashes or escaped backslashes (for example, `C:/Users/alice/projects/agent-handoff/packages/cli/dist/index.js`).

---

## MCP Tool Reference

The server registers **4 tools**:

### 1. `list_sessions` (`readOnlyHint: true`)

List discovered local agent sessions without reading full session contents.

**Inputs:**

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `agent` | `string` | No | Filter by agent plugin ID (e.g. `claude`, `codex`, `antigravity`). |
| `cwd` | `string` | No | Filter by working directory path. |
| `query` | `string` | No | Case-insensitive substring filter. |
| `limit` | `integer >= 0` | No | Maximum number of sessions to return. |

**Returns:** Formatted JSON array of `SessionSummary` objects.

---

### 2. `read_handoff` (`readOnlyHint: true`)

Read the compressed `main.md` handoff document, subagent index, and `verifyBundle` report for a session (cached in memory).

**Inputs:**

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `agent` | `string` | Yes | Source agent plugin ID. |
| `sessionId` | `string` | Yes | Source session ID. |
| `detail` | `conversation \| clean \| standard \| full` | No | Optional export detail preset override. |

**Returns:** JSON object:

```json
{
  "agent": "codex",
  "sessionId": "019c1234",
  "mainMd": "...",
  "subagents": [
    {
      "path": "01-sub1",
      "id": "sub1",
      "role": "researcher",
      "status": "done",
      "subagentCount": 0
    }
  ],
  "verify": {
    "ok": true,
    "checks": []
  }
}
```

---

### 3. `read_supplement` (`readOnlyHint: true`)

Read lossless `history-full.md` or a nested subagent's `main.md` / `history-full.md` on demand, optionally narrowed by `anchorId`, substring `query`, or 1-based line range.

**Inputs:**

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `agent` | `string` | Yes | Source agent plugin ID. |
| `sessionId` | `string` | Yes | Source session ID. |
| `target` | `'history' \| 'subagent'` | Yes | `'history'` reads `history-full.md`; `'subagent'` reads `main.md` (of the root or `subagentPath`). |
| `subagentPath` | `string` | No | Nested subagent path such as `"01-sub1"` or `"01-sub1/01-child"` (matches `dirName` or `id`). |
| `anchorId` | `string` | No | Extract only the `## #<anchorId>` section (e.g. `"call-8"` or `"compact-1"`), fence-aware. |
| `query` | `string` | No | Case-insensitive line search returning `L<line>: <text>` matches. |
| `startLine` | `integer >= 1` | No | 1-based inclusive start line slice. |
| `endLine` | `integer >= 1` | No | 1-based inclusive end line slice. |

> Filters apply in order: `subagentPath` → `target` → `anchorId` → `query` → `startLine`/`endLine`.

---

### 4. `export_session`

Export a full or incremental recursive handoff bundle (`main.md`, `history-full.md`, `manifest.json`, `assets/`, and `subagents/`) to disk.

**Inputs:**

| Parameter | Type | Required | Description |
| --- | --- | --- | --- |
| `agent` | `string` | Yes | Source agent plugin ID. |
| `sessionId` | `string` | Yes | Source session ID. |
| `detail` | `conversation \| clean \| standard \| full` | No | Optional export detail preset. |
| `rawOutputs` | `boolean` | No | Export raw uncompressed tool outputs in `main.md`. |
| `targetAgent` | `string` | No* | Target agent plugin ID for incremental intersection (*must be paired with `targetSessionId`). |
| `targetSessionId` | `string` | No* | Target session ID for incremental intersection (*must be paired with `targetAgent`). |
| `mode` | `'full' \| 'incremental'` | No | Explicit export mode override. |
| `sinceTurn` | `integer >= 1` | No | Manual 1-based start turn override for incremental export. |

**Returns:** JSON object containing `exportDir`, `mainMdPath`, `historyFullMdPath`, `manifestPath`, `prompt`, `verify`, `handoffId`, `mode`, `cutTurnIndex`, `sinceTurn`, and `matchedTier`.

---

## Agent-to-Agent MCP Pull Workflow

Instead of manually exporting and pasting files, simply tell your target agent (e.g. Codex CLI or Claude Code) to pull the previous session directly via MCP:

1. **Discover the session:** Your target agent calls `list_sessions({ agent: "claude", cwd: "/workspace/my-app", limit: 5 })`.
2. **Pull the high-signal summary:** It calls `read_handoff({ agent: "claude", sessionId: "sess-123", detail: "standard" })` to read `main.md` and see any `[R001 | L45-L120]` references or `subagents` entries.
3. **Drill into raw details only if needed:**
   - Need the full stack trace from a compressed test run? Call `read_supplement({ agent: "claude", sessionId: "sess-123", target: "history", anchorId: "call-14" })` or slice by `startLine` / `endLine`.
   - Need to inspect a spawned subagent's findings? Call `read_supplement({ agent: "claude", sessionId: "sess-123", target: "subagent", subagentPath: "01-sub1" })`.
4. **Continue working immediately** with zero redundant tokens spent on unrelated turns.
