# AGENTS.md — Engineering Guide for `agent-handoff`

> This file is the authoritative engineering contract for AI coding agents and human contributors working on `agent-handoff`. Read the relevant sections before editing code. Detailed design context lives in [docs/superpowers/specs/2026-12-07-agent-handoff-design.md](docs/superpowers/specs/2026-12-07-agent-handoff-design.md).

---

## 1. Project Overview & Core Philosophy

`agent-handoff` is a **local, zero-LLM cross-agent session handoff tool**. It parses heterogeneous local coding-agent session stores into a single **Universal IR (`NormalizedSession`)**, renders them in a lightweight standard agent conversation window, exports recursive 3-layer Markdown handoff bundles (`main.md` + `history-full.md` + recursive `subagents/`), and serves them over a local HTTP API and stdio MCP server.

**Core principle:** Session export is **lossy cross-format projection with honest loss declaration** — never fabricate missing reasoning/summaries, never assume interrupted tool calls succeeded, and never silently drop pre-compaction history.

---

## 2. Architecture & Package Boundaries

Strict unidirectional dependency graph:

```text
cli / web / (future magpie-plugin)
        │
        ▼
      server  (Hono loopback HTTP API + stdio MCP + SessionCache)
        │
        ▼
     adapters (Built-in AgentPlugin implementations — parse ONLY)
        │
        ▼
       core   (Universal IR, 7-step pipeline, OutputCompressor, Exporter, PluginRegistry)
```

### Repository Structure

```text
agent-handoff/
├── AGENTS.md                         # This contract
├── README.md                         # User & plugin developer quick start
├── docs/superpowers/
│   ├── specs/                        # Architecture & design specs
│   └── plans/                        # Task-by-task implementation plans
├── packages/
│   ├── core/                         # Layer 1: IR types, Zod schemas, pipeline (Steps 3–5),
│   │                                 #   OutputCompressor, recursive Exporter + Verify, PluginRegistry
│   ├── adapters/                     # Built-in AgentPlugin adapters (Steps 1–2 only)
│   │   └── src/shared/               # Safe JSONL/zstd reader, read-only SQLite wrapper, shared utils
│   ├── server/                       # Layer 2: SessionCache, guarded Hono HTTP API, stdio MCP server
│   ├── web/                          # Layer 3: Preact + Vite conversation UI (< 150 KB gzipped)
│   └── cli/                          # Layer 4: Commander CLI (`list`, `export`, `ui [--app]`, `mcp`, `plugins`)
├── tsconfig.base.json                # Shared strict TS ESM config + workspace paths
└── vitest.config.ts                  # Root test runner aliasing @agent-handoff/* to live src/
```

### Hard Layering Rules
- **`packages/core`, `packages/server`, `packages/web` MUST remain 100% agent-agnostic.** Never add `if (agent === 'codex')` or agent-specific parsing/rendering branches outside `packages/adapters`.
- **Adapters implement Steps 1–2 ONLY** (`detect`, `listProjects`, `listSessions`, `parseSession -> RawSessionGraph`). Tree backtracking, abandoned branch separation, recursive compaction nesting, `interrupted` vs `pending` reconciliation, subagent status classification, compression, rendering, and `Verify` belong exclusively in `packages/core`.
- **Web UI talks only to `/api/*`** and styles strictly through CSS custom properties with `--magpie-*` fallbacks so the exact same build works standalone (`ui` / `ui --app`) and embedded in a future Magpie Page plugin.

---

## 3. Universal IR Standards (Non-Negotiable Contracts)

Every built-in adapter and external JS plugin (`~/.agent-handoff/plugins/`) plugs into these 4 universal standards:

1. **Standard Turn Model**:
   - Unified `ItemKind`: `'user' | 'assistant' | 'call' | 'result' | 'notice' | 'compact'`.
   - `CallStatus` (4-state): `'ok' | 'error' | 'pending' | 'interrupted'`.
     - `'interrupted'` = unpaired call superseded by later conversation progress (or explicitly aborted by source). Does **not** trigger trailing `pendingCallCount` alerts.
     - `'pending'` = unpaired call at the active tail of the session. Always renders `⚠️ 未完成` and is checked by `Verify`.
   - Semantic notices use `[系统提示词 · <label>]\n<body>`, `[上下文注入 · <label>]\n<body>`, or `[技能调用 · <label>]\n<body>` so UI and exporters render clear collapsible rows instead of raw `Notice`.
   - UI turn grouping: User message → collapsible `执行过程` (intermediate thinking, calls, context injections) → visible final Assistant reply, with `💭 思考过程` always rendered **before** reply text.

2. **Recursive Multi-Compaction & Nested Ref Indexing**:
   - `splitCompactionHistory` produces Russian-doll nesting: `mainChain` retains pinned leading `[系统提示词]` + only the **latest** `compact` marker + active post-compaction turns (plus retained tail items when `compactShadowUntilId` is set, e.g. DSH/Pi).
   - Earlier compactions nest inside outer `CompactionSegment.items`.
   - `history-full.md` assigns sequential deterministic Ref IDs (`[R001]`, `[R002]`, ...) with exact 1-based line ranges (`L<start>-L<end>`). Nested compactions reference inner ranges (`R011` → `R001..R010`), recursively down to the raw base turns.
   - `main.md` embeds a precision compaction index (Ref/line range, key user prompts, modified files, tail assistant conclusions) at every compaction point so target agents never have to read the entire `history-full.md`.

3. **Recursive Subagents & Bidirectional Call Linking**:
   - Every `SubagentSession` wraps a full isomorphic `NormalizedSession` (supporting arbitrary sub-subagent nesting with cycle guards).
   - `SubagentStatus`: `'done' | 'pending' | 'aborted'`.
   - Parent calls (`call.subagentId` / `call.subagentIds` for single or parallel multi-spawn) cross-link bidirectionally with `subagent.spawnCallId` / `subagent.spawnAnchorId` so users can jump from any `ToolCard` into the subagent and jump back to the exact spawning `ToolCard` (`↩ 返回调用位置`).
   - Recursive export writes identical `main.md`, `history-full.md`, `manifest.json`, optional `assets/`, and optional `subagents/<nn>-<id>/` at every nesting level.

4. **First-Class Agent Projects (`listProjects()`)**:
   - Every `AgentPlugin` implements `listProjects(): Promise<ProjectInfo[]>`.
   - Sessions belonging to a real app project receive `projectId` + `projectName` (distinguishing multiple projects that share one folder by `projectId`, and supporting projects bound to multiple `rootPaths`).
   - Sessions outside known app projects leave `projectName` undefined and group cleanly into `未分组` (never guess by taking the last path segment of `cwd`).

---

## 4. Hard Requirements & Security Invariants

1. **Strictly Read-Only on Source Data**: Never modify, write, or lock source agent directories or SQLite databases. Always open SQLite with `{ readOnly: true }` and close in `finally`.
2. **Zero-LLM Core**: Export, compression, folding, indexing, and self-verification MUST remain 100% local, offline, deterministic, and zero-token-cost.
3. **Loopback & Auth Security (`packages/server`)**:
   - Bind HTTP strictly to `127.0.0.1`.
   - Enforce `Host` header allowlist (`127.0.0.1`, `localhost`, `[::1]` → else `403`).
   - Enforce constant-time token verification (`crypto.timingSafeEqual` on digests) on all `/api/*` routes (`401` on failure).
   - Enforce `path.relative` + `realpath` containment checks on static assets, plugin entries (`package.json`), and exported asset filenames.
4. **Plugin & Parser Fault Isolation**:
   - Malformed JSONL lines, corrupt zstd frames, unknown event types, or missing source directories MUST never crash discovery or parsing — skip gracefully and record in `losses`.
   - Broken/throwing external plugins in `~/.agent-handoff/plugins/` MUST be isolated into `PluginRegistry.loadErrors` without affecting other plugins.
5. **Atomic Exports**: Write exported bundles to a sibling temp directory and atomically swap into `~/.agent-handoff/exports/<slug>/` (with rollback cleanup on Windows/POSIX).
6. **Lightweight Footprint**: No Electron. Keep `packages/web/dist` under **150 KB gzipped** (currently ~17 KB gzipped). Prefer actively maintained lightweight libraries (`@modelcontextprotocol/sdk`, `hono`, `zod`, `strip-ansi`, `commander`, `preact` + `vite`, built-in `node:sqlite` / `node:zlib`).
7. **Stdio MCP Cleanliness**: Never write logs to `stdout` in `core`, `adapters`, or `server` (breaks stdio MCP framing); use `stderr` only in `cli` when needed.

---

## 5. Coding & Testing Standards

### TypeScript & Style
- **Runtime**: ESM (`"type": "module"`), compatible with **Node 22+** and **Bun** (for Magpie host parity).
- **Strictness**: `strict: true`, zero `any` (use `unknown` + narrowing helpers).
- **Validate once at boundaries**: Validate untrusted JSON, external plugins (`AgentPluginSchema.safeParse` preserving the original instance/`this` binding), HTTP inputs, and MCP args at the boundary; pass typed values inward.
- **Control flow**: Prefer early returns over nested `else`; prefer `const` over `let`; keep helper functions small, focused, and colocated with their callers.
- **Cross-platform paths**: Handle Windows (`\`, `\\?\` extended-length prefix, case-insensitive drive/folder comparison, `file:///c%3A/...`) and POSIX paths uniformly.
- **UTF-8 & Markdown safety**: Always truncate strings via `truncateUtf8()` (never split CJK/emoji surrogate pairs) and wrap code blocks via `codeFence()` (dynamic backtick fence length).
- **Async UI state**: Guard all async fetches/exports in `packages/web` with monotonic request sequence IDs so stale responses never overwrite newer selections.

### Verification Commands (Must Pass Before Every Commit)
```bash
pnpm build       # Builds all 5 workspace packages (tsc + vite)
pnpm typecheck   # Checks src/ AND test/ across all 5 packages
pnpm test        # Runs Vitest suite against live workspace src/
```

### TDD & Testing Rules
- Write a failing test before implementing a feature or fixing a bug.
- Every adapter bug found against real local files MUST get a minimized synthetic fixture regression test in `packages/adapters/test/` — never rely on local user home files in tests.
- Never claim work is done or tests pass without freshly running `pnpm build`, `pnpm typecheck`, and `pnpm test` and confirming exit code `0`.

### Git Workflow
- Default branch: `main` (always keep `main` green and releasable).
- Use feature branches for multi-commit milestones (`feat/<topic>`, `fix/<topic>`).
- Commit messages follow Conventional Commits: `feat(scope): ...`, `fix(scope): ...`, `perf(scope): ...`, `refactor(scope): ...`, `docs: ...`, `test(scope): ...`, `chore: ...`.

---

## 6. Real-World Pitfalls & Lessons Learned (Do Not Regress)

| Agent / Area | Real-World Pitfall | Enforced Rule |
|---|---|---|
| **Codex** | Subagent `.jsonl.zst` files contain **two** `session_meta` lines (L0 = subagent ID, later line = parent ID), and `payload.session_id` equals the parent ID. | Identify rollout thread by `payload.id` from the **first** `session_meta` per file only (`sawFileSessionMeta`). Scan both `sessions/` and `archived_sessions/` for `.jsonl` and `.jsonl.zst`. |
| **Codex** | Server-side compaction encrypts summary in `type: "compaction"` `encrypted_content` (`gAAAAAB...`). | Never fabricate summaries; mark as encrypted, record `ENCRYPTED_COMPACTION_SUMMARY` in `losses`, list retained user prompts, and emit Ref/line-range index. |
| **Codex** | Projects bind multiple `rootPaths` across `.codex-global-state.json` and `state_5.sqlite` (`project_roots`). | Resolve project by: `thread-project-assignments` > `projectless-thread-ids` > unambiguous longest-prefix `rootPaths` match (stripping `\\?\`). |
| **Antigravity** | Failed tool calls emit `ERROR_MESSAGE` (not `GENERIC`); ignoring it desyncs FIFO pairing for all later calls. | Pair `ERROR_MESSAGE` as `kind: 'result'` (`isError: true`); mark flushed mid-turn calls `'interrupted'`. |
| **Antigravity** | `SELECT * FROM conversations_fts` throws `ERR_OUT_OF_RANGE` in `node:sqlite` on 64-bit nanosecond timestamps. | Select only `DISTINCT conversation_id, project` from `conversations_fts`. Exclude `parent_conversation_id != ''` / `nesting_depth > 0` from top-level sessions. |
| **DSH** | DSH v4 nests `toolCallId` and `content` under `data.message`, emits `compaction/summary` with `shadowedRange`, and links subagents via `subagent/catalog` (`childId`). | Support both v4 nested and legacy flat fields; read workspaces strictly from `~/.dsh/storages/workspace.json`. |
| **WorkBuddy** | Compactions live inside `type: "message"` (`providerData.isCompacted` + `<cb_summary>`) with `parentId: undefined`; lines form a `parentId` tree with `resend-fork-notice`. | Bridge `cmp_*` compaction nodes to `lastEmittedNodeId` while preserving real `parentId` fork branches; treat `WorkBuddy/YYYY-MM-DD-HH-MM-SS` folders as ungrouped. |
| **Exporter** | `verifyBundle` regex-counting headings in body text false-positives on chained handoffs. | Always verify against renderer-emitted structural markers (`<!-- ah:user:... -->`, `<!-- ah:pending:... -->`). |
| **Performance** | Re-scanning & decompressing hundreds of `.zst` files on every agent switch/filter freezes the UI. | Serve `/api/sessions` and `/api/projects` from `SessionCache` in memory; only rescan disk on explicit `?refresh=1` / `POST /api/refresh`. |

---

## 7. Technical Roadmap

- **V1 (Shipped — `v0.1.0` / `v0.1.1`)**:
  - Universal IR, 7-step pipeline, recursive multi-compaction + nested Ref/line-range index, 4-state `CallStatus`, bidirectional single/multi-subagent navigation, `PluginRegistry` + external JS plugin loader.
  - Phase 1 adapters (`antigravity`, `codex`, `workbuddy`, `dsh`) battle-tested on live sessions.
  - Guarded Hono HTTP API + `SessionCache` + stdio MCP server + lightweight Preact Web UI + standalone CLI (`list`, `export`, `ui`, `ui --app`, `mcp`, `plugins`).
- **V2.1 — Compression Config & Phase 2 Adapters**:
  - Persistent `~/.agent-handoff/config.json` + `/api/config` + Web UI settings panel.
  - Enhanced built-in RTK-style rules (duplicate log folding `× N`, package managers, linters, container tools) + optional `rtk log` / `rtk summary` stdin backend with automatic fallback.
  - Phase 2 adapters: `codebuddy` (shared engine with `workbuddy`, live-verified), `claude`, `opencode`, `pi`.
- **V2.2 — Magpie Page + Host Plugin (`packages/magpie-plugin`)**:
  - Thin `{ id, server }` wrapper mounting `packages/server` + `packages/web` directly inside Magpie's Bun plugin host and sidebar using existing `--magpie-*` tokens.
- **V2.3 — Cross-Platform Lightweight Desktop Client & Advanced Features**:
  - Tauri 2 desktop shell (Windows WebView2 / macOS WKWebView / Ubuntu WebKitGTK, ~5–10 MB, no Electron).
  - Interactive non-active branch export, Streamable HTTP MCP transport, optional native session write-back (`--resume`).
