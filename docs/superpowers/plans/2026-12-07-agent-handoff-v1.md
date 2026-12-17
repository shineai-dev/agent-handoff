# agent-handoff V1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `agent-handoff` V1 — a lightweight, zero-LLM local cross-agent session handoff tool with Universal IR, recursive 3-layer Markdown export (`main.md`, `history-full.md`, recursive `subagents/`), pluggable JS adapters (Phase 1: `antigravity`, `codex`, `workbuddy`, `dsh`), standalone CLI, Magpie-compatible lightweight Web UI, and stdio MCP server.

**Architecture:** Four-layer pnpm monorepo (`packages/core` → `packages/adapters` → `packages/server` → `packages/web` & `packages/cli`). Plugins only discover/parse into `RawSessionGraph`; `core` owns normalization, tree/leaf selection, fork/branch/compaction/subagent merging, pluggable RTK-style deterministic compression, recursive bundle rendering, and verification. `server` exposes a loopback Hono HTTP API (token + `Host` guarded for future Magpie Page + Host embedding) and a stdio MCP server backed by an mtime-keyed in-memory cache.

**Tech Stack:** TypeScript (ESM, Node 22+ & Bun compatible), pnpm workspaces, Vitest, `zod`, `strip-ansi`, `hono`, `@modelcontextprotocol/sdk`, `commander`, `preact` + `vite`, Node built-in `node:sqlite`.

**Spec:** `docs/superpowers/specs/2026-12-07-agent-handoff-design.md`

---

## Global Constraints

- Read-only against all source agent session files and SQLite databases (never mutate or lock source stores).
- Zero LLM calls: all compression, folding, and rendering are local deterministic rules.
- Runtime: TypeScript ESM compatible with Node 22+ and Bun; no Electron; Web UI bundle target < 150KB gzipped.
- HTTP server binds `127.0.0.1` only, enforces per-launch bearer/query token auth and `Host` header validation (`127.0.0.1` / `localhost`).
- Web UI styles use CSS custom properties compatible with `--magpie-*` variables.
- Unknown fields and malformed JSONL lines must never crash parsing; skip and record in `losses`.
- Atomic file writes (`tmp` + `rename`) for all exported artifacts; repeated export of the same `agent + sessionId` atomically replaces the same export directory under `~/.agent-handoff/exports/`.
- Default shared export root: `~/.agent-handoff/exports/` (overridable via `AGENT_HANDOFF_EXPORT_DIR` or `--out`).

## Review Focus

1. **Broken/partial JSONL lines & unknown event types** — parsers must skip malformed lines, preserve unknown types as `notice` or `losses`, and never abort the whole session. (Pinned in Tasks 2, 6, 7)
2. **UTF-8 multi-byte characters & nested triple backticks in tool output** — truncation must never split surrogate pairs / CJK characters, and Markdown code fences must dynamically exceed the longest backtick run in content. (Pinned in Task 3)
3. **Unfinished tool calls (`pending`) & unfinished subagents (`pending`/`aborted`)** — calls without matching results must render explicit `⚠️ 未完成` warnings and pass Verify count checks; never misclassify as `ok` or `error`. (Pinned in Tasks 2, 4)
4. **Recursive nested subagents (subagent spawning sub-subagent)** — exporter must recursively create identical `main.md` + `history-full.md` + `manifest.json` + `subagents/` trees without infinite loops on cyclic parent pointers. (Pinned in Tasks 2, 4)
5. **Security & isolation on local HTTP API + external JS plugins** — HTTP routes must reject missing/wrong tokens and non-loopback `Host` headers (401/403); a throwing or invalid external plugin in `~/.agent-handoff/plugins/` must be isolated and reported without crashing the host. (Pinned in Tasks 5, 8)

---

## File Structure

```text
agent-handoff/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── vitest.config.ts
├── packages/
│   ├── core/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── types.ts              # Universal IR, RawSessionGraph, AgentPlugin, OutputCompressor
│   │       ├── schemas.ts            # Zod schemas for plugin & manifest validation
│   │       ├── pipeline/
│   │       │   ├── normalize.ts      # Step 3: RawSessionGraph -> Items, notice, assets
│   │       │   ├── select.ts         # Step 4: tree build, active leaf backtrack, fork/branch split
│   │       │   ├── merge.ts          # Step 5: compaction segments, subagent status (done/pending/aborted)
│   │       │   └── run.ts            # Orchestrates Steps 3-5 -> NormalizedSession
│   │       ├── compressor/
│   │       │   ├── default.ts        # Built-in RTK-style deterministic OutputCompressor
│   │       │   ├── external.ts       # External CLI filter slot wrapper
│   │       │   └── markdown.ts       # UTF-8 safe truncation + dynamic code fence helper
│   │       ├── exporter/
│   │       │   ├── render-main.ts    # Renders main.md (header, guide, compressed chain, index, losses)
│   │       │   ├── render-full.ts    # Renders history-full.md (anchors, pre-compaction, raw outputs, branches)
│   │       │   ├── prompt.ts         # Generates paste-and-go handoff prompt
│   │       │   ├── verify.ts         # Step 7: consistency self-check
│   │       │   └── export.ts         # Recursive exportSessionBundle() + atomic write
│   │       └── plugins/
│   │           └── registry.ts       # PluginRegistry + ~/.agent-handoff/plugins/ ESM loader
│   ├── adapters/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts              # Exports Phase 1 built-in plugins array
│   │       ├── shared/
│   │       │   ├── jsonl.ts          # Streaming/safe JSONL reader with malformed-line tracking
│   │       │   └── sqlite.ts         # Thin read-only node:sqlite / bun:sqlite wrapper
│   │       ├── codex.ts              # Codex rollout JSONL adapter
│   │       ├── workbuddy.ts          # WorkBuddy OpenAI Agents SDK JSONL adapter
│   │       ├── antigravity.ts        # Antigravity (agy) transcript + summaries DB adapter
│   │       └── dsh.ts                # DeepSeek Harness JSONL/zstd adapter
│   ├── server/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   └── src/
│   │       ├── index.ts
│   │       ├── cache.ts              # mtime/size-keyed in-memory session & rendered bundle cache
│   │       ├── http.ts               # Hono local HTTP API (token + Host guard, static Web UI)
│   │       └── mcp.ts                # Stdio MCP Server (@modelcontextprotocol/sdk)
│   ├── web/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── vite.config.ts
│   │   ├── index.html
│   │   └── src/
│   │       ├── main.tsx
│   │       ├── styles.css            # --magpie-* compatible CSS variables
│   │       ├── api.ts                # Typed fetch client with token header
│   │       ├── App.tsx               # Magpie-style split pane shell
│   │       └── components/
│   │           ├── SessionList.tsx   # Filterable sidebar (agent/cwd/query + badges)
│   │           ├── TreeBar.tsx       # Collapsible fork/branch/compaction/subagent tree
│   │           ├── ChatView.tsx      # Standard agent conversation stream + subagent drill-down
│   │           ├── ToolCard.tsx      # Structured tool/command card (compressed/raw toggle)
│   │           └── MarkdownPreview.tsx
│   └── cli/
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── index.ts              # Commander CLI: list, export, ui, mcp, plugins
│           └── clipboard.ts          # Cross-platform clipboard copy helper
```

---

### Task 1: Monorepo Setup & Core Contracts (`packages/core`)

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`
- Create: `packages/core/package.json`, `packages/core/tsconfig.json`
- Create: `packages/core/src/types.ts`, `packages/core/src/schemas.ts`, `packages/core/src/index.ts`
- Test: `packages/core/test/schemas.test.ts`

**Interfaces:**
- Consumes: none
- Produces:
  - `packages/core`: `RawNode`, `RawSessionGraph`, `SessionSummary`, `Item`, `ItemKind`, `NormalizedTool`, `CallStatus`, `SubagentStatus`, `CompactionSegment`, `BranchRecord`, `LossEntry`, `UsageStats`, `NormalizedSession`, `AgentPlugin`, `OutputCompressor`, `CompressInput`, `CompressResult`, `Manifest`, `AgentPluginSchema`, `ManifestSchema`

- [ ] **Step 1: Initialize git repo and workspace config files**
  Create `pnpm-workspace.yaml` (`packages/*`), root `package.json` (ESM `"type": "module"`, scripts `build`, `test`, `typecheck`, devDeps `typescript`, `vitest`, `@types/node`), `tsconfig.base.json` (`target: "ES2023"`, `module: "NodeNext"`, `strict: true`), `vitest.config.ts`, and `packages/core/package.json` (deps `zod`, `strip-ansi`). Run `git init` in `agent-handoff` and install deps with `pnpm install`.

- [ ] **Step 2: Write failing schema validation tests**
  In `packages/core/test/schemas.test.ts`, test:
  - `AgentPluginSchema` accepts a valid plugin object (`id`, `displayName`, `version`, `detect`, `listSessions`, `parseSession`) and rejects missing `parseSession` or empty `id`.
  - `ManifestSchema` accepts a valid `format: "agent-handoff/1"` manifest with `source.cwd`, `losses`, `subagents`, `verify` and rejects missing `source.cwd`.

- [ ] **Step 3: Run test to verify failure**
  Run: `pnpm test packages/core/test/schemas.test.ts`
  Expected: FAIL (modules not found).

- [ ] **Step 4: Implement `packages/core/src/types.ts`, `schemas.ts`, and `index.ts`**
  Define all IR interfaces (`RawNode`, `RawSessionGraph`, `Item` with `kind: 'user' | 'assistant' | 'call' | 'result' | 'notice' | 'compact'`, `thinking?: string`, `anchorId`, `SubagentStatus = 'done' | 'pending' | 'aborted'`, recursive `NormalizedSession` with `subagents: SubagentSession[]`, `AgentPlugin`, `OutputCompressor`) and matching Zod schemas in `schemas.ts`.

- [ ] **Step 5: Run tests and typecheck**
  Run: `pnpm test packages/core/test/schemas.test.ts` and `pnpm typecheck`
  Expected: PASS.

- [ ] **Step 6: Commit**
  `git add . && git commit -m "chore: scaffold monorepo and core IR contracts"`

---

### Task 2: Core Pipeline Steps 3–5 (`Normalize`, `Select`, `Merge`)

**Files:**
- Create: `packages/core/src/pipeline/normalize.ts`
- Create: `packages/core/src/pipeline/select.ts`
- Create: `packages/core/src/pipeline/merge.ts`
- Create: `packages/core/src/pipeline/run.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/pipeline.test.ts`

**Interfaces:**
- Consumes: `RawSessionGraph`, `RawNode`, `Item`, `NormalizedSession` from Task 1
- Produces:
  - `normalizeGraph(graph: RawSessionGraph): NormalizedNode[]`
  - `selectMainChain(nodes: NormalizedNode[], preferredLeafId?: string): { mainChain: Item[]; abandonedBranches: BranchRecord[]; leaves: string[]; chosenLeafId: string }`
  - `mergeSession(graph: RawSessionGraph, nowMs?: number): NormalizedSession`

- [ ] **Step 1: Write failing pipeline tests**
  In `packages/core/test/pipeline.test.ts`, test:
  1. **Tree & rewind selection**: graph with 2 leaves backtracks from latest leaf into `mainChain`; discarded branch goes to `abandonedBranches`.
  2. **Compaction splitting**: node with `kind: 'compact'` splits pre-compaction items into `preCompactionHistory` while placing a `compact` marker in `mainChain` referencing the segment.
  3. **Pending call detection**: a `call` node with no matching `result` gets `status: 'pending'`; matched error gets `status: 'error'`; matched ok gets `status: 'ok'`.
  4. **Subagent status & recursion**: subagent with final assistant reply → `done`; subagent with recent mtime (< 2 min) and unpaired call → `pending`; subagent with stale mtime and unpaired call → `aborted`; nested sub-subagent preserved recursively; cyclic parent pointer broken cleanly with a `losses` entry.
  5. **Noise & unknown types**: `<system-reminder>` and unknown raw types become `notice` items rather than throwing.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test packages/core/test/pipeline.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `normalize.ts`, `select.ts`, `merge.ts`, and `run.ts`**
  - `normalize.ts`: map `RawNode` → `Item`, assign deterministic `anchorId` (`#item-N` / `#call-N` / `#compact-N`), pair `call` and `result` by `callId` (unpaired → `status: 'pending'`), classify tool names (`shell | read | write | edit | search | other`), route unknown types & harness reminders to `notice`.
  - `select.ts`: build `id -> node` map with cycle guard (`visited` Set), find all leaves, select latest by timestamp (fallback: last node), backtrack to root to build `mainChain`, collect non-main subtrees into `abandonedBranches`.
  - `merge.ts` + `run.ts`: split `preCompactionHistory` around `compact` markers, recursively process `graph.subagents` with a `seenSessionIds` cycle guard, compute subagent status (`done | pending | aborted`), aggregate `usage` and `losses`.

- [ ] **Step 4: Run tests**
  Run: `pnpm test packages/core/test/pipeline.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add packages/core && git commit -m "feat(core): implement normalize, tree-select, and merge pipeline"`

---

### Task 3: Pluggable RTK-Style Deterministic `OutputCompressor`

**Files:**
- Create: `packages/core/src/compressor/markdown.ts`
- Create: `packages/core/src/compressor/default.ts`
- Create: `packages/core/src/compressor/external.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/compressor.test.ts`

**Interfaces:**
- Consumes: `OutputCompressor`, `CompressInput`, `CompressResult` from Task 1
- Produces:
  - `truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean }`
  - `codeFence(content: string, lang?: string): string`
  - `createDefaultCompressor(opts?: DefaultCompressorOptions): OutputCompressor`
  - `createExternalCompressor(command: string[], fallback?: OutputCompressor): OutputCompressor`

- [ ] **Step 1: Write failing compressor tests**
  In `packages/core/test/compressor.test.ts`, test:
  1. `strip-ansi` removes ANSI color codes and carriage-return progress bars (`\r`).
  2. `read` tool with 200-line file content collapses to `[Read] <path> (200 lines)` + `#anchor` pointer.
  3. `shell` with passing `vitest` / `pytest` / `git status` folds verbose passing lines into a concise summary.
  4. `shell` with non-zero exit / error (`status: 'error'`) preserves error lines and tail stack trace.
  5. `truncateUtf8` never splits a CJK character or emoji surrogate pair, and `codeFence` uses 4+ backticks when content contains ```` ``` ````.
  6. `createExternalCompressor` falls back cleanly to `default` if the external command fails or is missing.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test packages/core/test/compressor.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `markdown.ts`, `default.ts`, and `external.ts`**
  Use `strip-ansi` for ANSI stripping; implement tool-aware rules (`read`, `edit`/`write`, `search`, `shell` sub-rules for `git`, test runners, generic head+tail); ensure `createExternalCompressor` passes JSON `{ tool, toolRaw, shell, status, output }` via stdin with a short timeout and falls back on non-zero exit.

- [ ] **Step 4: Run tests**
  Run: `pnpm test packages/core/test/compressor.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add packages/core && git commit -m "feat(core): add pluggable RTK-style deterministic output compressor"`

---

### Task 4: Recursive Session Bundle Exporter, Handoff Prompt & Self-Check (`Verify`)

**Files:**
- Create: `packages/core/src/exporter/render-main.ts`
- Create: `packages/core/src/exporter/render-full.ts`
- Create: `packages/core/src/exporter/prompt.ts`
- Create: `packages/core/src/exporter/verify.ts`
- Create: `packages/core/src/exporter/export.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/exporter.test.ts`

**Interfaces:**
- Consumes: `NormalizedSession`, `OutputCompressor`, `codeFence` from Tasks 1–3
- Produces:
  - `renderSessionBundle(session: NormalizedSession, compressor?: OutputCompressor): RenderedBundle` (in-memory, used by both disk exporter and MCP)
  - `exportSessionBundle(session: NormalizedSession, opts: { outRoot?: string; compressor?: OutputCompressor }): Promise<ExportResult>`
  - `buildHandoffPrompt(result: { agent: string; cwd: string; exportDir: string; subagentCount: number; hasCompaction: boolean }): string`
  - `verifyBundle(session: NormalizedSession, bundle: RenderedBundle): VerifyReport`

- [ ] **Step 1: Write failing exporter & verify tests**
  In `packages/core/test/exporter.test.ts`, test:
  1. `exportSessionBundle` writes `main.md`, `history-full.md`, `manifest.json` atomically to `<outRoot>/<agent>-<project>-<shortId>/`, and overwrites cleanly on repeat export.
  2. `main.md` contains `cwd`, self-describing "怎么读这份文档" guide, `【压缩点】` pointing to `history-full.md#compact-1`, `⚠️ 未完成` for pending calls, compressed tool outputs with `#call-N` anchors, subagent index table, and `losses` section.
  3. `history-full.md` contains full pre-compaction messages, full uncompressed tool outputs with matching `#call-N` anchors, thinking blocks, and abandoned branches.
  4. **Recursive subagents**: a session with a subagent that has a sub-subagent writes `subagents/01-<id>/main.md`, `history-full.md`, `manifest.json`, and `subagents/01-<id>/subagents/01-<childId>/main.md`.
  5. `buildHandoffPrompt` includes `cwd`, `main.md` path, `history-full.md` anchor instructions, `subagents/` recursive explanation, MCP `read_supplement` hint, and `⚠️ 未完成` warning.
  6. `verifyBundle` passes on consistent bundle and flags mismatch when user count or pending call count disagrees.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test packages/core/test/exporter.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `render-main.ts`, `render-full.ts`, `prompt.ts`, `verify.ts`, and `export.ts`**
  Keep `renderSessionBundle` pure/in-memory (recursive over `session.subagents`) so `packages/server` MCP can call it without touching disk; `exportSessionBundle` materializes files + `assets/` via temp staging + rename.

- [ ] **Step 4: Run tests**
  Run: `pnpm test packages/core/test/exporter.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add packages/core && git commit -m "feat(core): add recursive bundle exporter, handoff prompt, and self-check"`

---

### Task 5: `PluginRegistry` & External JS Plugin Loader

**Files:**
- Create: `packages/core/src/plugins/registry.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/registry.test.ts`

**Interfaces:**
- Consumes: `AgentPlugin`, `AgentPluginSchema` from Task 1
- Produces:
  - `class PluginRegistry` (`register(plugin)`, `loadExternalDir(dir)`, `listPlugins()`, `get(id)`, `discoverAll()`, `listAllSessions(filter?)`, `loadErrors: PluginLoadError[]`)

- [ ] **Step 1: Write failing plugin loader tests**
  In `packages/core/test/registry.test.ts`, test:
  1. Loads a valid `.mjs` external plugin from a temp directory and exposes its sessions alongside built-in plugins.
  2. Isolates a broken plugin (syntax error / missing `parseSession` / throws in `detect()`) — records in `loadErrors` without crashing other plugins.
  3. Rejects duplicate plugin IDs with a clear warning while keeping the first registered plugin.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test packages/core/test/registry.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `packages/core/src/plugins/registry.ts`**
  Use `pathToFileURL` + dynamic `import()` for `.mjs`/`.js` files and subdirectories with `package.json` `main`/`exports`; validate exports with `AgentPluginSchema`; wrap `detect()` and `listSessions()` in per-plugin try/catch.

- [ ] **Step 4: Run tests**
  Run: `pnpm test packages/core/test/registry.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add packages/core && git commit -m "feat(core): add PluginRegistry and isolated external JS plugin loader"`

---

### Task 6: Phase 1 Adapters — `codex` & `workbuddy` (`packages/adapters`)

**Files:**
- Create: `packages/adapters/package.json`, `packages/adapters/tsconfig.json`
- Create: `packages/adapters/src/shared/jsonl.ts`
- Create: `packages/adapters/src/codex.ts`
- Create: `packages/adapters/src/workbuddy.ts`
- Create: `packages/adapters/src/index.ts`
- Test: `packages/adapters/test/codex.test.ts`, `packages/adapters/test/workbuddy.test.ts`, `packages/adapters/test/fixtures/`

**Interfaces:**
- Consumes: `AgentPlugin`, `RawSessionGraph`, `SessionSummary` from `packages/core`
- Produces:
  - `readJsonlSafe(filePath: string): Promise<{ lines: unknown[]; malformedCount: number }>`
  - `createCodexPlugin(opts?: { rootDir?: string }): AgentPlugin`
  - `createWorkbuddyPlugin(opts?: { rootDir?: string }): AgentPlugin`

- [ ] **Step 1: Create `packages/adapters` package config and failing tests with realistic fixtures**
  Reference `magpie/internal/sessions/codex.go` and `workbuddy.go` for exact schemas:
  - `codex.test.ts`: fixture with `session_meta` (`cwd`, `session_id`), `response_item` user/assistant/function_call/function_call_output, `compacted` event (`replacement_history` and `message` variants), `ParentSession` subagent file, `forked_from_id` fork, and 1 malformed JSONL line. Assert `cwd`, compaction marker, subagent linkage, and `losses` count.
  - `workbuddy.test.ts`: fixture under `projects/<proj>/<id>.jsonl` + `<id>.meta.json` (`cwd`) + `<id>/subagents/sub.jsonl` with OpenAI Agents SDK items (`message`, `reasoning`, `function_call`, `function_call_result`, `ai-title`). Assert `cwd`, title, thinking capture, tool call pairing, and subagent discovery.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test packages/adapters/test/codex.test.ts packages/adapters/test/workbuddy.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `jsonl.ts`, `codex.ts`, and `workbuddy.ts`**
  Default dirs: Codex `$CODEX_HOME/sessions` or `~/.codex/sessions`; WorkBuddy `$WORKBUDDY_CONFIG_DIR/projects` or `~/.workbuddy/projects` (plus `~/.workbuddy-ai/projects` if distinct). Support `opts.rootDir` override for deterministic testing.

- [ ] **Step 4: Run tests**
  Run: `pnpm test packages/adapters/test/codex.test.ts packages/adapters/test/workbuddy.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add packages/adapters && git commit -m "feat(adapters): add codex and workbuddy adapters"`

---

### Task 7: Phase 1 Adapters — `antigravity` & `dsh` (`packages/adapters`)

**Files:**
- Create: `packages/adapters/src/shared/sqlite.ts`
- Create: `packages/adapters/src/antigravity.ts`
- Create: `packages/adapters/src/dsh.ts`
- Modify: `packages/adapters/src/index.ts`
- Test: `packages/adapters/test/antigravity.test.ts`, `packages/adapters/test/dsh.test.ts`

**Interfaces:**
- Consumes: `AgentPlugin`, `RawSessionGraph`, `readJsonlSafe` from Tasks 1 & 6
- Produces:
  - `querySqliteReadOnly<T>(dbPath: string, sql: string): Promise<T[]>`
  - `createAntigravityPlugin(opts?: { rootDirs?: string[] }): AgentPlugin`
  - `createDshPlugin(opts?: { rootDir?: string }): AgentPlugin`
  - `createBuiltinPlugins(opts?): AgentPlugin[]` (returns `[antigravity, codex, workbuddy, dsh]`)

- [ ] **Step 1: Write failing tests with fixtures for `antigravity` and `dsh`**
  Reference `magpie/internal/sessions/agy.go` and `dsh.go`:
  - `antigravity.test.ts`: fixture directory `brain/<id>/.system_generated/logs/transcript_full.jsonl` with `USER_INPUT` (`<USER_REQUEST>`), `PLANNER_RESPONSE` (`thinking`, `tool_calls`), `GENERIC` tool result, `SYSTEM` notice, plus a temp SQLite `conversation_summaries.db` (`title`, `workspace_uris` `file://` → `cwd`). Also verify graceful fallback when `conversation_summaries.db` is absent.
  - `dsh.test.ts`: fixture directory `sessions/<cwdHash>/<id>/session.v2.jsonl` (picking latest `vN` over older `session.jsonl`) with header (`id`, `cwd`, `parentSession`, `delegationDepth`, `seedLength`, `isSeeded`), `user/message`, `assistant/message`, `tool/call`, `tool/result`, `session/end-seed`, and a child subagent session linked via `parentSession`.

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test packages/adapters/test/antigravity.test.ts packages/adapters/test/dsh.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement `sqlite.ts`, `antigravity.ts`, `dsh.ts`, and update `index.ts`**
  - `sqlite.ts`: open SQLite read-only (`{ readOnly: true }`) via `node:sqlite` (`DatabaseSync`), catching missing/locked DB cleanly.
  - `antigravity.ts`: scan `~/.gemini/antigravity/brain/` and `~/.gemini/antigravity-cli/brain/` (configurable via `rootDirs`), strip `<USER_REQUEST>` wrapper cleanly, preserve `thinking` and `tool_calls`.
  - `dsh.ts`: scan `$DSH_HOME/sessions/*/*` or `~/.dsh/sessions/*/*`; support plain `.jsonl` (and `.jsonl.zstd` via Node's built-in `zlib.zstdDecompressSync` when available, otherwise record in `losses`).

- [ ] **Step 4: Run tests**
  Run: `pnpm test packages/adapters`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add packages/adapters && git commit -m "feat(adapters): add antigravity and dsh adapters"`

---

### Task 8: Local HTTP Service & Stdio MCP Server (`packages/server`)

**Files:**
- Create: `packages/server/package.json`, `packages/server/tsconfig.json`
- Create: `packages/server/src/cache.ts`
- Create: `packages/server/src/http.ts`
- Create: `packages/server/src/mcp.ts`
- Create: `packages/server/src/index.ts`
- Test: `packages/server/test/http.test.ts`, `packages/server/test/mcp.test.ts`

**Interfaces:**
- Consumes: `PluginRegistry`, `mergeSession`, `renderSessionBundle`, `exportSessionBundle`, `buildHandoffPrompt` from `packages/core`
- Produces:
  - `class SessionCache` (`getSession(agent, id)`, `getRendered(agent, id)`, mtime/size invalidation)
  - `createHttpApp(opts: { registry: PluginRegistry; token: string; staticDir?: string; exportRoot?: string }): Hono`
  - `startHttpServer(opts): Promise<{ url: string; token: string; close(): Promise<void> }>` (binds `127.0.0.1` only)
  - `createMcpServer(opts: { registry: PluginRegistry; exportRoot?: string }): McpServer`

- [ ] **Step 1: Write failing HTTP security/API tests and MCP tool tests**
  - `http.test.ts`:
    - Rejects requests without valid token (`401`) or with non-loopback `Host: evil.com` (`403`).
    - `GET /api/sessions` supports `?agent=`, `?cwd=`, `?q=` filters.
    - `GET /api/sessions/:agent/:id` returns full `NormalizedSession` (tree, items, thinking, compaction, subagents) + `mainMd`.
    - `POST /api/sessions/:agent/:id/export` writes to temp export dir and returns `{ exportDir, prompt, manifest }`.
    - `GET /api/plugins` returns loaded plugins + `loadErrors`.
  - `mcp.test.ts`:
    - Tests `list_sessions`, `read_handoff` (side-effect-free, uses cache), `read_supplement` (by `anchorId`, `query`, `startLine`/`endLine`, and nested `subagentPath`), and `export_session` (writes to disk and returns paths + prompt).

- [ ] **Step 2: Run tests to verify failure**
  Run: `pnpm test packages/server`
  Expected: FAIL.

- [ ] **Step 3: Implement `cache.ts`, `http.ts`, `mcp.ts`, and `index.ts`**
  Use `hono` for HTTP routes + middleware (`Host` allowlist `127.0.0.1`/`localhost`, bearer token or `?token=` for initial page bootstrap); use `@modelcontextprotocol/sdk` (`McpServer`, `StdioServerTransport`) with `zod` schemas for the 4 tools.

- [ ] **Step 4: Run tests**
  Run: `pnpm test packages/server`
  Expected: PASS.

- [ ] **Step 5: Commit**
  `git add packages/server && git commit -m "feat(server): add guarded local HTTP API and stdio MCP server"`

---

### Task 9: Lightweight Standard Agent Conversation Window Web UI (`packages/web`)

**Files:**
- Create: `packages/web/package.json`, `packages/web/tsconfig.json`, `packages/web/vite.config.ts`, `packages/web/index.html`
- Create: `packages/web/src/styles.css`, `packages/web/src/api.ts`, `packages/web/src/main.tsx`, `packages/web/src/App.tsx`
- Create: `packages/web/src/components/SessionList.tsx`, `TreeBar.tsx`, `ChatView.tsx`, `ToolCard.tsx`, `MarkdownPreview.tsx`
- Test: `packages/web/test/ui.test.tsx`

**Interfaces:**
- Consumes: HTTP API endpoints from Task 8 (`/api/sessions`, `/api/sessions/:agent/:id`, `/api/sessions/:agent/:id/export`, `/api/plugins`)
- Produces: static build in `packages/web/dist/` served by `packages/server` (and future Magpie Page)

- [ ] **Step 1: Setup `packages/web` with Preact + Vite and write component tests**
  In `packages/web/test/ui.test.tsx` (using `@testing-library/preact` or lightweight DOM render), verify:
  1. `SessionList` filters by agent/cwd/query and shows compaction/subagent/pending badges.
  2. `ChatView` renders user/assistant messages, collapsible `thinking` block, `ToolCard` toggling between compressed summary and full raw output, inline `【压缩点】` banner expanding pre-compaction history, `⚠️ 未完成` pending call badge, and clickable subagent card drilling down into child session (with breadcrumb back to parent).
  3. Top action bar triggers Export and Copy Handoff Prompt.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test packages/web`
  Expected: FAIL.

- [ ] **Step 3: Implement styles and components**
  Define theme tokens in `styles.css` with `--magpie-*` fallbacks (`var(--magpie-bg, #0f1115)` etc.); implement Magpie-like split pane (`SessionList` left, `TreeBar` + `ChatView` / `MarkdownPreview` toggle right, persistent Export / Copy Prompt buttons).

- [ ] **Step 4: Run tests and verify production bundle size**
  Run: `pnpm test packages/web` and `pnpm --filter @agent-handoff/web build`
  Expected: PASS, and `packages/web/dist/` total gzipped size < 150KB.

- [ ] **Step 5: Commit**
  `git add packages/web && git commit -m "feat(web): add lightweight standard agent conversation window UI"`

---

### Task 10: Standalone CLI & End-to-End Integration (`packages/cli`)

**Files:**
- Create: `packages/cli/package.json`, `packages/cli/tsconfig.json`
- Create: `packages/cli/src/clipboard.ts`, `packages/cli/src/index.ts`
- Test: `packages/cli/test/cli.test.ts`

**Interfaces:**
- Consumes: `PluginRegistry`, `exportSessionBundle`, `buildHandoffPrompt` (`core`), `createBuiltinPlugins` (`adapters`), `startHttpServer`, `createMcpServer` (`server`), `packages/web/dist`
- Produces: executable bin `agent-handoff` (`list`, `export`, `ui`, `mcp`, `plugins`)

- [ ] **Step 1: Write failing CLI E2E tests**
  In `packages/cli/test/cli.test.ts`, run CLI against temp fixture dirs (`CODEX_HOME`, `AGENT_HANDOFF_EXPORT_DIR`):
  1. `agent-handoff list --json` lists fixture sessions with `cwd` and metadata.
  2. `agent-handoff export codex:<id> --out <tmpDir>` produces verified `main.md`, `history-full.md`, `manifest.json`, and `subagents/` and prints the handoff prompt when `--copy-prompt` or `--print-prompt` is passed.
  3. `agent-handoff plugins` prints the 4 Phase 1 built-in plugins and any external plugin status.

- [ ] **Step 2: Run test to verify failure**
  Run: `pnpm test packages/cli`
  Expected: FAIL.

- [ ] **Step 3: Implement `clipboard.ts` and `index.ts`**
  Wire `commander` subcommands (`list`, `export`, `ui`, `mcp`, `plugins`), auto-load built-in Phase 1 plugins + `~/.agent-handoff/plugins/`, open browser on `ui` with `?token=<token>` (unless `--no-open`), and run stdio MCP on `mcp`.

- [ ] **Step 4: Run full workspace test suite, typecheck, and build**
  Run: `pnpm build; pnpm typecheck; pnpm test`
  Expected: ALL PASS with zero errors.

- [ ] **Step 5: Commit**
  `git add packages/cli && git commit -m "feat(cli): wire standalone CLI and end-to-end tests"`
