**English** | [简体中文](../zh-CN/plugins.md) · [← Back to README](../../README.md)

# Adapters & Plugin SDK

`agent-handoff` separates **session discovery & parsing** (`AgentPlugin`) from **normalization, tree selection, compaction nesting, compression, and export** (`@agent-handoff/core`). This lets you add support for any custom or internal coding agent by writing a single ESM module—with zero changes to the core, server, or Web UI.

---

## Built-In Adapters Overview

All 8 built-in adapters live in `packages/adapters` and open local session stores strictly read-only:

| Adapter ID | Display Name | Default Data Path (Env Override) | Storage Format | Notable Capabilities |
| --- | --- | --- | --- | --- |
| `antigravity` | Antigravity | `~/.gemini/antigravity`, `~/.gemini/antigravity-cli` | JSONL + SQLite FTS | Multi-root projects, subagent tree, `ERROR_MESSAGE` call pairing |
| `codex` | Codex CLI | `~/.codex/sessions` (`$CODEX_HOME`) | JSONL & `.jsonl.zst` + SQLite | Active + archived rollouts, encrypted/plaintext compaction, recursive subagents |
| `claude` | Claude Code | `~/.claude/projects` (`$CLAUDE_CONFIG_DIR`) | JSONL | Workspace project grouping, multi-layer compact boundaries, subagent JSONL |
| `opencode` | OpenCode | `~/.local/share/opencode` (`$XDG_DATA_HOME`, `$OPENCODE_DB`) | SQLite (v1/v2) + legacy `storage/` JSON | Compaction markers, recursive child sessions, token usage |
| `pi` | Pi | `~/.pi/agent` (`$PI_CODING_AGENT_DIR`, `$PI_CODING_AGENT_SESSION_DIR`) | JSONL | `compaction` & `branch_summary` markers, nested subagents |
| `workbuddy` | WorkBuddy | `~/.workbuddy/projects`, `~/.workbuddy-ai/projects` (`$WORKBUDDY_CONFIG_DIR`) | OpenAI Agents SDK JSONL | `parentId` fork tree, `<cb_summary>` compaction, subagent graphs |
| `codebuddy` | CodeBuddy | `~/.codebuddy/projects` (`$CODEBUDDY_CONFIG_DIR`) | OpenAI Agents SDK JSONL | Shared buddy engine (deduplicated against WorkBuddy), `parentId` forks |
| `dsh` | DeepSeek Harness | `~/.dsh/sessions` (`$DSH_HOME`) | v4/legacy JSONL & `.zstd` | `workspace.json` grouping, `shadowedRange` compaction, `subagent/catalog` |

---

## The `AgentPlugin` Interface Contract

Every built-in adapter and external JS plugin implements the `AgentPlugin` interface (validated at runtime via `AgentPluginSchema` in `@agent-handoff/core`):

```ts
export interface AgentPlugin {
  id: string;
  displayName: string;
  version: string;
  detect(): Promise<boolean>;
  listProjects(): Promise<ProjectInfo[]>;
  listSessions(opts?: ListOptions): Promise<SessionSummary[]>;
  parseSession(sessionId: string): Promise<RawSessionGraph>;
}
```

### Design Rules for Adapters

1. **Steps 1–2 only:** Return a `RawSessionGraph` (`meta`, `nodes`, optional `subagents`, `usage`, `losses`). Leave tree leaf selection, abandoned branch extraction, compaction nesting, `interrupted` vs `pending` reconciliation, compression, and verification to `@agent-handoff/core`.
2. **Strictly read-only:** Never write to or lock source directories or SQLite files. Always open SQLite with `{ readOnly: true }` and close handles in `finally`.
3. **Fault isolation:** Never crash on corrupt JSONL lines, missing files, or unknown event types—skip gracefully and append a descriptive `LossEntry` to `losses`.
4. **Honest projects (`listProjects()`):** Return real projects only; leave `projectId` / `projectName` undefined on ungrouped sessions instead of guessing from `path.basename(cwd)`.

---

## How the Dynamic External Plugin Loader Works

On startup, CLI, Web UI, and MCP scan `~/.agent-handoff/plugins` (or `$AGENT_HANDOFF_PLUGINS_DIR`) via `PluginRegistry.loadExternalDir()`:

1. **Supported entries:**
   - Top-level `.js` or `.mjs` files (e.g. `~/.agent-handoff/plugins/my-agent.mjs`).
   - Subdirectories containing a `package.json` with `exports` (`.` / `import` / `node` / `default`) or `main`.
2. **Path containment:** Package entry paths are resolved against the plugin directory using `path.relative`—entries that escape the plugin root (e.g. `../outside.js`) are rejected.
3. **Flexible exports:** Each module may export `export default plugin`, `export const plugin = ...`, or `export function createPlugin() { ... }` (async supported).
4. **Validation & fault isolation:** Candidates are validated with `AgentPluginSchema.safeParse()` while preserving the original instance's `this` binding. Broken modules, invalid shapes, or throwing plugins are isolated in `registry.loadErrors` without crashing discovery or blocking built-in adapters.

---

## Custom External Plugin Example (`.mjs`)

Save the following file as `~/.agent-handoff/plugins/my-agent.mjs` (zero build step required):

```js
// ~/.agent-handoff/plugins/my-agent.mjs
import { access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DATA_DIR = path.join(os.homedir(), '.my-agent', 'sessions');

export default {
  id: 'my-agent',
  displayName: 'My Custom Agent',
  version: '0.1.0',

  async detect() {
    try {
      await access(DATA_DIR);
      return true;
    } catch {
      return false;
    }
  },

  async listProjects() {
    return [
      {
        id: 'demo-repo',
        agent: 'my-agent',
        name: 'demo-repo',
        rootPaths: ['/workspace/demo-repo'],
      },
    ];
  },

  async listSessions(opts = {}) {
    const sessions = [
      {
        id: 'sess-001',
        agent: 'my-agent',
        title: 'Refactor auth middleware',
        cwd: '/workspace/demo-repo',
        projectId: 'demo-repo',
        projectName: 'demo-repo',
        sourcePath: path.join(DATA_DIR, 'sess-001.jsonl'),
        updatedAt: '2026-12-12T10:00:00.000Z',
      },
    ];

    return sessions.filter((s) => {
      if (opts.cwd && s.cwd !== opts.cwd) return false;
      if (opts.query && !s.title.toLowerCase().includes(opts.query.toLowerCase())) return false;
      return true;
    }).slice(0, opts.limit ?? sessions.length);
  },

  async parseSession(sessionId) {
    return {
      meta: {
        agent: 'my-agent',
        sessionId,
        title: 'Refactor auth middleware',
        cwd: '/workspace/demo-repo',
        projectId: 'demo-repo',
        projectName: 'demo-repo',
        sourcePath: path.join(DATA_DIR, `${sessionId}.jsonl`),
        parserVersion: '0.1.0',
      },
      nodes: [
        {
          id: 'n1',
          kind: 'user',
          time: '2026-12-12T10:00:00.000Z',
          text: 'Inspect the auth middleware and add unit tests.',
        },
        {
          id: 'n2',
          parentId: 'n1',
          kind: 'call',
          callId: 'c1',
          toolRaw: 'shell',
          shell: 'pnpm test',
          time: '2026-12-12T10:00:02.000Z',
        },
        {
          id: 'n3',
          parentId: 'n2',
          kind: 'result',
          callId: 'c1',
          isError: false,
          result: '12 passed (12)',
          time: '2026-12-12T10:00:04.000Z',
        },
        {
          id: 'n4',
          parentId: 'n3',
          kind: 'assistant',
          time: '2026-12-12T10:00:06.000Z',
          text: 'All 12 unit tests pass after updating the middleware.',
        },
      ],
      losses: [],
    };
  },
};
```

---

## Testing & Troubleshooting Your Plugin

```bash
# 1. Verify your plugin loads with zero loadErrors and check detect() status
agent-handoff plugins
agent-handoff plugins --json

# 2. Test session discovery
agent-handoff list --agent my-agent --json

# 3. Test full parsing, normalization, export, and verifyBundle self-check
agent-handoff export my-agent:sess-001 --out /workspace/test-handoff --print-prompt
```

Tips:
- Use `AGENT_HANDOFF_PLUGINS_DIR=/workspace/dev-plugins` while iterating so you don't pollute `~/.agent-handoff/plugins`.
- Never write `console.log(...)` inside an adapter or plugin—stdout output breaks `agent-handoff mcp` stdio JSON-RPC framing.
- For built-in adapter contributions to `packages/adapters`, see [CONTRIBUTING.md](../../CONTRIBUTING.md).
