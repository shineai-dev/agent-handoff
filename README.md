<div align="center">

# agent-handoff

**Zero-LLM, lossless cross-agent session handoff for local coding agents — CLI, Web UI & MCP**

[![CI](https://github.com/shineai-dev/agent-handoff/actions/workflows/ci.yml/badge.svg)](https://github.com/shineai-dev/agent-handoff/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D%2022.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Web UI ~25 KB gzip](https://img.shields.io/badge/Web%20UI-~25%20KB%20gzip-orange)](./docs/en/web-ui.md)

**English** | [简体中文](./README.zh-CN.md)

<br />

<img src="docs/assets/screenshots/web-chat-view.png" alt="agent-handoff Web UI session inspector and conversation view" width="900" />

</div>

---

## Why `agent-handoff`?

Local AI coding agents lock your work inside incompatible databases, compressed JSONL logs, and proprietary compaction formats. When you need to switch tools mid-task, `agent-handoff` extracts the exact state of any session and transfers it cleanly to the next agent:

- **Hit a quota or rate limit mid-task?** Export your active session in one command and resume immediately in another agent with full working context.
- **Switch seamlessly across agents:** Move work from Claude Code → Codex CLI → Antigravity → DeepSeek Harness without re-explaining your codebase or losing track of pending tool calls.
- **Ping-pong incrementally without repeating history:** Bind sessions 1-to-1 across agents (`A ↔ B` or `A → B → C → A`) and export only the new turns—and auto-merge intermediate hops—instead of pasting duplicate prefixes.
- **Zero LLM cost & zero hallucination:** Compression, tree reconstruction, compaction nesting, and verification are 100% local and deterministic. Missing or encrypted compaction summaries are declared honestly in `losses` rather than fabricated.
- **Strictly read-only on source sessions:** Adapters open SQLite databases with `{ readOnly: true }` and never mutate, lock, or write into your coding agents' data directories.

---

## Supported Agents

`agent-handoff` ships with **8 built-in adapters** and supports zero-build external ESM plugins in `~/.agent-handoff/plugins/`:

| Adapter ID | Agent | Storage Format | Project Grouping | Compaction | Subagents | Default Data Path |
| --- | --- | --- | --- | --- | --- | --- |
| `antigravity` | **Antigravity** | JSONL + SQLite FTS | Multi-root projects | — | Nested tree | `~/.gemini/antigravity` |
| `codex` | **Codex CLI** | JSONL & `.jsonl.zst` + SQLite | Multi-root assignments | Plaintext & encrypted | Recursive rollouts | `~/.codex/sessions` |
| `claude` | **Claude Code** | JSONL | Workspace folders | Multi-layer boundaries | Subagent JSONL | `~/.claude/projects` |
| `opencode` | **OpenCode** | SQLite (v1/v2) + legacy JSON | Workspace directories | Compaction markers | Recursive children | `~/.local/share/opencode` |
| `pi` | **Pi** | JSONL | Session directories | `compaction` / `branch_summary` | Nested subagents | `~/.pi/agent` |
| `workbuddy` | **WorkBuddy** | OpenAI Agents SDK JSONL | Project folders | `<cb_summary>` nodes | Subagent graphs | `~/.workbuddy/projects` |
| `codebuddy` | **CodeBuddy** | OpenAI Agents SDK JSONL | Project folders | `<cb_summary>` nodes | Subagent graphs | `~/.codebuddy/projects` |
| `dsh` | **DeepSeek Harness** | v4/legacy JSONL & `.zstd` | `workspace.json` | `shadowedRange` segments | `subagent/catalog` | `~/.dsh/sessions` |

> Want to support an internal or custom coding agent? Drop a single `.mjs` file into `~/.agent-handoff/plugins/`. See the [Adapters & Plugin SDK Guide](./docs/en/plugins.md).

---

## Architecture

Every adapter only parses raw records into `RawSessionGraph`. All tree reconstruction, compaction nesting, compression, incremental intersection, and bundle verification live in the agent-agnostic core:

```mermaid
flowchart LR
  subgraph Sources["1. Discovery & Parsing"]
    A1["8 Built-in Adapters"]
    A2["External JS Plugins"]
  end

  subgraph Pipeline["2. Universal IR & 7-Step Pipeline"]
    IR["RawSessionGraph -> NormalizedSession"]
    P["Normalize · Select Main Chain · Nest Compactions · Link Subagents · Reconcile Calls"]
  end

  subgraph Engine["3. Compression & Incremental Engine"]
    C["Builtin / Local rtk / External Compressor"]
    INC["4-Tier Intersection & Multi-Hop Auto-Merge"]
  end

  subgraph Outputs["4. Surfaces & Lossless Bundle"]
    B["3-Layer Bundle (main.md + history-full.md + subagents/)"]
    W["Web UI & --app (~25 KB gzip)"]
    CLI["CLI (list / export / bind / config)"]
    MCP["Stdio MCP Server (4 tools)"]
  end

  A1 --> IR
  A2 --> IR
  IR --> P
  P --> C
  P --> INC
  C --> B
  INC --> B
  C --> W
  INC --> W
  B --> CLI
  B --> MCP
```

---

## Quick Start

### Prerequisites

- **Node.js** `>= 22.13` (required for unflagged `node:sqlite` and modern ESM)
- **pnpm** `>= 9`

### Install & Build

```bash
git clone https://github.com/shineai-dev/agent-handoff.git
cd agent-handoff
pnpm install
pnpm build
```

Run commands directly with `node packages/cli/dist/index.js <cmd>` or link the `agent-handoff` binary globally:

```bash
pnpm --filter @agent-handoff/cli link --global
```

### Everyday Commands

```bash
# Check detected built-in adapters and external plugins
agent-handoff plugins

# List local sessions across all detected agents
agent-handoff list --limit 20
agent-handoff list --agent codex --query "refactor"

# Export a session bundle and copy the paste-and-go prompt to clipboard
agent-handoff export claude:<sessionId> --copy-prompt --print-prompt

# Export incrementally against a bound partner session (or explicit --to)
agent-handoff bind claude:<sessionA> codex:<sessionB>
agent-handoff export codex:<sessionB> --incremental --copy-prompt

# Launch the Web UI (or standalone Chromium --app window with zero Electron bloat)
agent-handoff ui
agent-handoff ui --app

# Start the stdio MCP server for agent-to-agent pull workflows
agent-handoff mcp
```

---

## Key Highlights

- **3-Layer Lossless Bundle + `[R001]` Ref Index:** Every export generates `main.md` (high-signal timeline), `history-full.md` (uncompressed outputs, pre-compaction segments, and abandoned branches), `manifest.json` (metadata, losses, turn fingerprints, and `verifyBundle` report), and isomorphic `subagents/<nn>-<id>/` folders. Every compacted or truncated block links directly to exact line ranges like `[R001 | L12-L48]` so target agents jump straight to the lines they need.
- **5 Export Detail Levels:** Switch between `conversation`, `clean`, `standard` (default), `full`, or fine-grained `custom` profiles (`toolCalls`, `toolOutputs`, `includeFailedCalls`, `includeThinking`, `includeNotices`, `onlyFinalAssistant`).
- **Incremental Ping-Pong & Multi-Hop Auto-Merge:** A 4-tier cascading detector (`stamp-db` → `stamp-stateless` → `turn-hash` → manual `--since-turn`) detects exactly where two sessions diverge, trims already-shared prefix turns, and merges intermediate hops automatically when returning from `A → B → C → A`.
- **Built-in + Local `rtk` Compression:** Deterministic rule-based folding strips ANSI noise, collapses repeated log lines (`× N`), and trims verbose test/build/git output—or delegates large outputs cleanly over `stdin` / read-only temp files to local [`rtk`](https://github.com/rtk-ai/rtk) (`rtk-log` / `rtk-summary`) with automatic fallback.
- **Ultra-Lightweight ~25 KB Web UI:** Built with Preact + Vite with zero Electron overhead (~24.87 KB gzipped total JS + CSS), offering a standard conversation view, live Markdown preview, target session binding modal, and persistent settings panel.

---

## Documentation

| Guide | Description |
| --- | --- |
| [Web UI & Standalone App](./docs/en/web-ui.md) | Launching `ui` / `ui --app`, loopback token auth, session inspector, live preview, target binding, and settings modal. |
| [CLI Reference](./docs/en/cli.md) | Complete reference for `list`, `export`, `bind`, `unbind`, `bindings`, `config`, `ui`, `mcp`, `plugins`, env vars, and `config.json`. |
| [MCP Server Integration](./docs/en/mcp.md) | Stdio MCP setup for Claude Code, Codex CLI, Cursor, Windsurf, and Antigravity, plus all 4 MCP tools. |
| [Handoff & Incremental Workflows](./docs/en/handoff-workflows.md) | 3-layer bundle anatomy, detail presets, RTK compression, 1-to-1 bindings, multi-hop auto-merge, and 4-tier intersection detection. |
| [Adapters & Plugin SDK](./docs/en/plugins.md) | Built-in adapter architecture, `AgentPlugin` interface contract, dynamic ESM loader rules, and custom `.mjs` plugin tutorial. |

---

## Security & Privacy

- **Read-Only Source Access:** Source session directories and SQLite databases are never modified or locked (`{ readOnly: true }`).
- **Loopback + Token Auth:** The Web UI binds strictly to `127.0.0.1`, validates `Host` headers (`127.0.0.1`, `localhost`, `[::1]`) against DNS rebinding, and authenticates `/api/*` with a per-session Bearer token verified via `crypto.timingSafeEqual`.
- **Zero Telemetry & Offline Core:** No external network requests, LLM API calls, or analytics leave your machine.
- **Automated Leak & Secret Guards:** CI enforces [Gitleaks](https://github.com/gitleaks/gitleaks) and `pnpm check:privacy` to block secrets, `.env` / `.sqlite` files, and hardcoded personal paths.

See [SECURITY.md](./SECURITY.md) for the full security model and vulnerability reporting instructions.

---

## Contributing

Contributions are welcome! Please read [CONTRIBUTING.md](./CONTRIBUTING.md) and [AGENTS.md](./AGENTS.md) for architecture boundaries, TDD workflow, and required verification checks (`pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm check:privacy`, `pnpm check:bundle`, `pnpm check:adapters`, `pnpm check:docs`).

## License

Released under the [MIT License](./LICENSE).
