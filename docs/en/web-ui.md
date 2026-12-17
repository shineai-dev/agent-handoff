**English** | [简体中文](../zh-CN/web-ui.md) · [← Back to README](../../README.md)

# Web UI & Standalone App

`agent-handoff` includes a zero-bloat Preact + Vite Web UI (**~25 KB gzipped** total JS + CSS) for browsing sessions across all local coding agents, inspecting normalized conversations, configuring compression and detail presets, binding partner sessions, and previewing or exporting handoff bundles.

---

## Launching the Web UI

Start the local server and open the UI in your default browser:

```bash
agent-handoff ui
```

### Standalone App Window (`--app`)

Launch the UI as an isolated, chromeless desktop window using your system's existing Chromium-based browser (Edge, Chrome, Brave, or Chromium) — **zero Electron runtime required**:

```bash
agent-handoff ui --app
```

If no Chromium-based binary is detected on your machine (`msedge.exe` / `chrome.exe` / `brave.exe` on Windows, `.app` bundles on macOS, or `google-chrome` / `chromium` / `microsoft-edge` / `brave-browser` on Linux), `--app` automatically falls back to opening your default browser.

### Options

| Flag | Description |
| --- | --- |
| `--port <port>` | Bind to a specific port on `127.0.0.1` (`0` uses an ephemeral OS-assigned port, which is the default). |
| `--app` | Open in standalone Chromium `--app=<url>` window mode. |
| `--no-open` | Start the HTTP server and print the authenticated URL without launching a browser. |

```bash
# Fixed port in headless / manual-open mode
agent-handoff ui --port 4310 --no-open
```

---

## Security Model

The Web UI server (`packages/server`) is hardened for local-only operation:

1. **Loopback-only binding:** The Hono HTTP server listens exclusively on `127.0.0.1`.
2. **DNS-rebinding protection:** Every request must carry an allowed `Host` header (`127.0.0.1`, `localhost`, or `[::1]`); all other `Host` values receive `403 Forbidden`.
3. **Per-session Bearer token:** On startup, the server generates a random token and prints `http://127.0.0.1:<port>/?token=<token>`. On first page load, the frontend reads `?token=`, stores it in `window.sessionStorage` (`agent-handoff-token`), and immediately strips `?token=` from the browser address bar via `history.replaceState` so it isn't leaked in copied URLs. All `/api/*` requests authenticate via `Authorization: Bearer <token>` using constant-time `crypto.timingSafeEqual` on SHA-256 digests (`401 Unauthorized` on failure).
4. **Path containment:** Static asset serving and exported image/asset lookups enforce `path.relative` + `realpath` containment checks.

---

## Interface Walkthrough

### 1. Session Explorer & Standard Conversation View

![Web UI Session Explorer and Conversation View](../assets/screenshots/web-chat-view.png)

- **Project grouping & filtering:** The left sidebar groups sessions by real agent projects (`listProjects()`), keeping ungrouped sessions in a dedicated group without guessing project names from directory basenames. Filter by agent ID, working directory (`cwd`), or free-text search.
- **In-memory `SessionCache` + manual refresh:** Session discovery and parsed graphs are served from memory so switching agents or filters is instantaneous even with hundreds of compressed `.jsonl.zst` files. Click the **Refresh** button in the sidebar whenever you want to rescan disk (`POST /api/refresh` / `?refresh=1`).
- **Standard Agent Conversation View:**
  - **Collapsed execution steps:** Each turn groups the user prompt, a collapsible execution trace (intermediate thinking, tool calls, and semantic context notices), and the final assistant reply (with thinking blocks placed cleanly before reply text).
  - **4-state tool status:** Every `ToolCard` clearly distinguishes `ok`, `error`, `pending` (unpaired call at the active session tail — rendered with a warning badge and checked by `verifyBundle`), and `interrupted` (unpaired call superseded by later conversation turns).
  - **Compressed `ToolCard` with raw toggle:** Long outputs are deterministically folded (`builtin`, `rtk-log`, `rtk-summary`, or `external`), displaying the active compressor engine and line reduction count alongside a one-click toggle to inspect the raw uncompressed output.
  - **Recursive compaction fences:** Compaction points (`#compact-N`) render as collapsible, nested Russian-doll segments so pre-compaction context stays inspectable without cluttering the active chain.
  - **Bidirectional parent ↔ subagent jump:** Click any spawning `ToolCard` (single or parallel multi-spawn) to open the isomorphic subagent view, and use the back button in the tree bar (`↩`) to jump straight back to the spawning `ToolCard`.
  - **Abandoned fork branches:** Unchosen `parentId` fork branches remain inspectable from the session tree bar without polluting the active `mainChain`.

### 2. Live Markdown Preview & Export Detail Selector

![Web UI Live Incremental Preview](../assets/screenshots/web-incremental-preview.png)

- Switch to the **Markdown Preview** tab to inspect the exact `main.md` that will be exported before writing anything to disk.
- Pick any of the 5 export detail presets directly in the preview/export bar: `conversation`, `clean`, `standard`, `full`, or `custom` (automatically reflected when you customize atomic flags in Settings).
- When a target session is selected or bound, the preview automatically switches to **incremental mode**, showing the detected intersection tier, cut turn index, any auto-merged intermediate hops, and a toggle to switch back to `full` export at any time.
- Export with one click to write the atomic 3-layer bundle to disk and copy the paste-and-go handoff prompt.

### 3. Target Session & Cross-Agent 1-to-1 Binding Modal

![Web UI Target Binding Modal](../assets/screenshots/web-target-binding-modal.png)

- Open the **Target Session / Binding** modal to pick a target session on another agent for incremental handoff.
- **Temporary target vs. persistent binding:** Select a target for a one-off incremental diff, or click **Bind** to persist a 1-to-1 partner binding in `~/.agent-handoff/state.sqlite`.
- **Per-agent 1-to-1 semantics:** A session can bind to at most one session per partner agent (e.g., `claude:s1 ↔ codex:s2` and `claude:s1 ↔ antigravity:s3` can coexist, while binding `claude:s1` to a different Codex session replaces the previous Codex binding).
- Manage or unbind existing partners directly from the modal without leaving the UI.

### 4. Settings Modal (Compressor, RTK & Export Profile)

![Web UI Settings Modal](../assets/screenshots/web-settings-modal.png)

Changes saved in the Settings modal persist atomically to `~/.agent-handoff/config.json`:

- **Automatic local `rtk` detection:** Displays whether `rtk` is available on your `PATH` (or custom `rtkPath`) along with its detected version.
- **Compressor mode:** Choose between `builtin` (default, zero dependencies), `rtk-log` (`stdin` pipeline, zero side effects), `rtk-summary` (read-only temp file), or `external` (custom shell-free command). If `rtk` is unavailable, compression automatically falls back to `builtin`.
- **RTK thresholds & timeout:** Tune `minLinesForRtk` (default `20` lines) and `timeoutMs` (`100`–`60000` ms, default `3000`).
- **Default export directory:** Override `~/.agent-handoff/exports` or leave blank to use the default root.
- **Default detail preset & fine-grained switches:** Choose a built-in preset (`conversation`, `clean`, `standard`, `full`) or toggle the 6 atomic flags (`toolCalls`, `toolOutputs`, `includeFailedCalls`, `includeThinking`, `includeNotices`, `onlyFinalAssistant`), which automatically switches the profile to `custom` when modified.
