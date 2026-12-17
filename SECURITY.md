# Security Policy

## Security Architecture & Guarantees

`agent-handoff` processes local coding-agent session transcripts that may contain sensitive source code, file paths, or environment output. The codebase enforces the following security invariants:

- **Strictly Read-Only on Source Data**: All built-in adapters read local session files and SQLite databases strictly read-only (`{ readOnly: true }` for `node:sqlite`, closed in `finally`). `agent-handoff` never modifies, locks, or writes into source agent directories.
- **Zero-LLM / Zero-Telemetry / Offline Core**: Parsing, normalization, compression, indexing, and verification are 100% local and deterministic. No LLM API calls, telemetry, or external network requests are performed.
- **Loopback-Only HTTP Server & Auth (`packages/server`)**:
  - The Web UI server binds strictly to `127.0.0.1`.
  - Requests must pass a `Host` header allowlist (`127.0.0.1`, `localhost`, `[::1]`) to prevent DNS-rebinding attacks (`403` otherwise).
  - All `/api/*` endpoints require a per-session random Bearer token verified via constant-time `crypto.timingSafeEqual` on SHA-256 digests (`401` on failure).
  - Static asset serving, external plugin entry resolution, and exported asset lookups enforce `path.relative` + `realpath` containment checks.
- **Safe RTK Integration**: When `rtk-log` or `rtk-summary` compression mode is enabled, `agent-handoff` feeds recorded tool output text to `rtk` over `stdin` or a read-only temporary file (`execFile` without shell interpolation). It **never** re-executes commands found inside session transcripts.
- **Atomic Exports**: Exported handoff bundles are written to a sibling staging directory and atomically swapped into the target export directory (`~/.agent-handoff/exports/` by default).

## Reporting a Vulnerability

If you discover a security vulnerability in `agent-handoff`, **please do not open a public GitHub issue**.

Instead, report it privately using **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab). Please include:

- A description of the vulnerability and affected component/package
- Steps to reproduce or a minimal proof of concept
- Potential impact and any suggested remediation

We will acknowledge receipt promptly and coordinate a fix before public disclosure.
