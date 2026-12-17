# Contributing to `agent-handoff`

Thank you for your interest in contributing! Before submitting code, please read the authoritative engineering contract in [AGENTS.md](AGENTS.md).

## Prerequisites

- **Node.js** `>= 22.13` (for unflagged `node:sqlite` and modern ESM support)
- **pnpm** `>= 9` (CI runs pnpm 10)

## Workspace Layout

```text
packages/
├── core/       # Universal IR, 7-step pipeline, compressors, exporter + verify, PluginRegistry
├── adapters/   # Built-in AgentPlugin adapters (Steps 1–2 parse only)
├── server/     # SessionCache, guarded Hono HTTP API, stdio MCP server
├── web/        # Preact + Vite Web UI (< 150 KB gzipped)
└── cli/        # Commander CLI (`list`, `export`, `ui`, `mcp`, `plugins`, `config`, `bindings`)
```

Strict unidirectional dependency flow: `cli` / `web` → `server` → `adapters` → `core`. Keep `core`, `server`, and `web` 100% agent-agnostic.

## Development Commands

Install dependencies once:

```bash
pnpm install
```

Run build, typechecking, tests, and release checks:

```bash
pnpm build           # Build all 5 workspace packages (tsc + vite)
pnpm typecheck       # Typecheck src/ and test/ across all 5 packages
pnpm test            # Run the Vitest suite
pnpm check:privacy   # Verify no secrets, forbidden files, or personal home paths are tracked
pnpm check:bundle    # Verify packages/web/dist stays under 150 KB gzipped
pnpm check:adapters  # Verify CLI registers all 8 built-in adapters with 0 load errors
pnpm check:docs      # Verify relative Markdown links and image paths
```

## Adding a Built-In Adapter or External Plugin

### External JS Plugin (Zero Build)

For personal or experimental agents, drop an `.mjs` or `.js` file into `~/.agent-handoff/plugins/` (or `$AGENT_HANDOFF_PLUGINS_DIR`) exporting a default `AgentPlugin` object (`id`, `displayName`, `version`, `detect`, `listProjects`, `listSessions`, `parseSession`). See [README.md](README.md) for a complete template.

### Built-In Adapter (`packages/adapters`)

1. Implement `AgentPlugin` in `packages/adapters/src/<agent>.ts` covering **Steps 1–2 only** (`detect`, `listProjects`, `listSessions`, `parseSession` returning `RawSessionGraph`).
2. Keep source file and SQLite access strictly read-only (`{ readOnly: true }`, closed in `finally`). Never crash on malformed lines or missing directories — record issues in `losses`.
3. Register the factory in `packages/adapters/src/index.ts`.
4. Add minimized **synthetic** fixture tests in `packages/adapters/test/<agent>.test.ts` using placeholder paths (e.g. `/Users/alice/...` or `C:\Users\alice\...`) — never real local user files or personal names.

## Pull Request Checklist

- [ ] Followed TDD (regression test added for bug fixes and new behaviors)
- [ ] Preserved package boundaries and security invariants in [AGENTS.md](AGENTS.md)
- [ ] All checks pass locally: `pnpm build`, `pnpm typecheck`, `pnpm test`, `pnpm check:privacy`, `pnpm check:bundle`, `pnpm check:adapters`, `pnpm check:docs`
- [ ] Commit messages follow Conventional Commits (`feat(scope): ...`, `fix(scope): ...`, `docs: ...`, `chore: ...`)
