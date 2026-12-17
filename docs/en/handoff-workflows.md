**English** | [简体中文](../zh-CN/handoff-workflows.md) · [← Back to README](../../README.md)

# Handoff & Incremental Workflows

`agent-handoff` supports both **zero-to-one full handoffs** (moving a fresh session to a new agent) and **incremental ping-pong / multi-hop handoffs** (bouncing work across agents without repeating shared context).

---

## 1. Zero-to-One Full Handoff

### 3-Layer Recursive Bundle Anatomy

Every export writes atomically (via a sibling staging directory swap) to `~/.agent-handoff/exports/<agent>-<project>-<shortId>/`:

```text
<agent>-<project>-<shortId>/
├── main.md                 # High-signal timeline, compressed tool cards, & Ref index
├── history-full.md         # Lossless archive: raw outputs, pre-compaction & abandoned branches
├── manifest.json           # Format metadata, losses, verify report, & handoff lineage
├── assets/                 # Deduplicated images referenced from main.md / history-full.md
└── subagents/
    └── 01-<subagentId>/    # Fully isomorphic 3-layer bundle (supports arbitrary nesting)
        ├── main.md
        ├── history-full.md
        ├── manifest.json
        └── subagents/
```

- **`main.md`**: Contains only the effective `mainChain` (plus pinned system notices and the latest compaction marker), deterministic compressed tool outputs, and dynamic backtick fences (`3+` backticks) so nested diffs or markdown never break the document.
- **`history-full.md` + Nested `[R001]` Ref Index**: Assigns deterministic sequential reference IDs (`[R001]`, `[R002]`, ...) with exact 1-based line ranges (`[R001 | L12-L48]`). Compaction points embed a precision index (Ref ID, line range, touched files, key user prompts, and tail conclusions) and link inner compactions recursively (`R011` → `R001..R010`), so the receiving agent only reads the exact lines it needs.
- **Isomorphic `subagents/`**: Every spawned subagent gets its own `main.md`, `history-full.md`, `manifest.json`, and nested `subagents/` directory, cross-linked bidirectionally with the parent `ToolCard`.
- **`manifest.json` & `verifyBundle` Self-Check**: Records declared losses (`losses`), token usage, handoff lineage (`handoff`), and a 4-point structural verification report (`verifyBundle` checks `user_count`, `pending_calls`, `subagent_count`, and `asset_count` against rendered `<!-- ah:... -->` structural markers).

### Paste-and-Go Prompt

After exporting (via Web UI or `agent-handoff export ... --copy-prompt --print-prompt`), `agent-handoff` generates a ready-to-paste prompt pointing the target agent to `main.md`, `history-full.md`, `subagents/`, and the original `cwd`, with explicit instructions to resume the last unfinished request (and never assume `⚠️` pending calls succeeded). The prompt also appends a compact `ah:handoff` stamp so future exports can trace lineage automatically.

---

## 2. Export Detail Levels & Compression

### Detail Presets & Atomic Profile Flags

Choose between **4 built-in presets** or customize all **6 atomic flags** (`custom` mode):

| Preset | `toolCalls` | `toolOutputs` | `includeFailedCalls` | `includeThinking` | `includeNotices` | `onlyFinalAssistant` | Best For |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `conversation` | `none` | `omitted` | `false` | `false` | `false` | `true` | Pure Q&A / lightweight context transfer |
| `clean` | `effective` | `compressed` | `false` | `false` | `false` | `false` | Noise-free execution without failed/interrupted calls |
| `standard` *(default)* | `all` | `compressed` | `true` | `false` | `true` | `false` | Balanced everyday handoffs with full error visibility |
| `full` | `all` | `raw` | `true` | `true` | `true` | `false` | Maximum fidelity: raw outputs, thinking, & notices |
| `custom` | Any (`none` \| `mutations` \| `effective` \| `all`) | Any (`omitted` \| `compressed` \| `raw`) | `boolean` | `boolean` | `boolean` | `boolean` | Fine-tuned per-team or per-workflow profiles |

- `toolCalls` options:
  - `none`: Omit tool calls entirely.
  - `mutations`: Keep file-write, edit, and shell command calls.
  - `effective`: Keep successful/relevant calls while filtering failed or interrupted noise.
  - `all`: Include every tool call in the chain.
- `toolOutputs` options:
  - `omitted`: Show command/arguments and status only.
  - `compressed`: Run outputs through the active `OutputCompressor` (and link raw lines in `history-full.md`).
  - `raw`: Embed full uncompressed tool outputs directly in `main.md`.

### Compressor Modes (Builtin & Local `rtk`)

| Mode | Behavior |
| --- | --- |
| `builtin` *(default)* | Zero-dependency deterministic rules: strips ANSI escapes, folds repeated log lines (`× N`), summarizes verbose test/build/git/lint/container outputs. |
| `rtk-log` | Pipes outputs with `>= minLinesForRtk` lines (default `20`) to local `rtk log` via `stdin` (zero side effects). Falls back automatically to `builtin` if `rtk` is missing or times out. |
| `rtk-summary` | Writes large outputs to a read-only temporary file and invokes `rtk summary` via `execFile` (no shell interpolation, never re-executes transcript commands). |
| `external` | Invokes a custom command configured via `--external-cmd` or `AGENT_HANDOFF_COMPRESSOR_CMD`, falling back to `builtin` on non-zero exit or timeout. |

---

## 3. Incremental Ping-Pong & Multi-Hop Handoff

When bouncing a task back and forth across agents, exporting the entire history every time wastes context window and confuses the receiving agent with turns it already ran. Incremental mode exports **only the new turns** since the last shared point.

![Web UI Live Incremental Preview](../assets/screenshots/web-incremental-preview.png)

### Cross-Agent 1-to-1 Session Bindings

Bindings are stored locally in `~/.agent-handoff/state.sqlite` (`AGENT_HANDOFF_STATE_DB`).

- **Rule:** A session can have **at most one bound partner per target agent**.
  - **Allowed:** `claude:s1 ↔ codex:s2` and `claude:s1 ↔ antigravity:s3` can coexist simultaneously.
  - **Replaced:** Binding `claude:s1` to `codex:s9` automatically replaces the previous `claude:s1 ↔ codex:s2` binding.
- Manage bindings via `agent-handoff bind` / `unbind` / `bindings` or directly in the Web UI modal:

![Web UI Target Binding Modal](../assets/screenshots/web-target-binding-modal.png)

### Direct Ping-Pong (`A → B → A`) & Multi-Hop Auto-Merge (`A → B → C → A`)

```mermaid
sequenceDiagram
  autonumber
  participant A as Agent A (Turns 1..5)
  participant B as Agent B
  participant C as Agent C

  Note over A,B: Handoff H1 (Turns 1..5)
  A->>B: Full export H1 -> B runs Turns 6..8
  Note over B,C: Handoff H2 (Turns 6..8, parent: H1)
  B->>C: Incremental export H2 -> C runs Turns 9..11
  Note over C,A: Returning to Agent A (which already has Turns 1..5)
  C->>A: Incremental export H3 auto-merges H2 (B Turns 6..8) + C Turns 9..11 into one main.md
```

When you return from **Agent C** back to **Agent A**:
1. The detector finds `H1` in the lineage (where A was the source at Turn 5).
2. Turns `1..5` are skipped because Agent A already holds them.
3. Intermediate hop `H2` (Agent B's Turns `6..8`) is loaded from its `exportDir/main.md` (or re-rendered from `SessionCache`) and **automatically merged** ahead of Agent C's Turns `9..11` in a single clean `main.md` for Agent A.

---

### Cascading Intersection Detection (4 Tiers)

When exporting incrementally (via `--to`, `--incremental`, `--since-turn`, or Web UI / MCP), `detectIntersection` walks a strict cascade to find the exact cut point:

| Priority | Tier ID | Mechanism | When It Triggers |
| --- | --- | --- | --- |
| **Tier 1** | `stamp-db` | **SQLite Lineage:** Scans `ah:handoff` stamps and export directory hints against `state.sqlite` lineage records to find the shared ancestor and any intermediate hops. | Default when exporting on the same machine with `state.sqlite` intact. |
| **Tier 2** | `stamp-stateless` | **Zero-DB Stateless Stamp + `manifest.json`:** Reads embedded `ah:handoff` stamps and `exportDir/manifest.json` lineage directly from disk—works even if `state.sqlite` was cleared or moved. | When `state.sqlite` has no matching record, or `--state-db` is unavailable. |
| **Tier 3** | `turn-hash` | **Pure Session Turn Multi-Hash:** Matches normalized per-turn SHA-256 prefixes (`dialogHash` + `execHash` tie-breaker, falling back to `userHash` for substantial/consecutive prompts). | When sessions share conversation turns without embedded handoff stamps (e.g., manual copy-paste). |
| **Tier 4** | `manual` | **Manual Override (`--since-turn <n>`):** Slices deterministically from the user-specified 1-based turn index, bypassing automatic intersection detection. | Whenever `--since-turn <n>` (CLI) or `sinceTurn` (MCP/Web UI) is explicitly provided. |

If no intersection is found across Tiers 1–3 and no manual turn is provided (`tier: 'none'`), `agent-handoff` safely falls back to a full export (`sinceTurn: 1`) rather than dropping context.
