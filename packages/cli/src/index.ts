#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuiltinPlugins } from '@agent-handoff/adapters';
import {
  CompressorModeSchema,
  createCompressorFromConfig,
  defaultConfigPath,
  defaultExportRoot,
  defaultPluginsDir,
  defaultStateDbPath,
  detectExportPreset,
  detectRtk,
  ExportDetailPresetSchema,
  exportSessionBundle,
  getExportPreset,
  HandoffConfigSchema,
  HandoffStateStore,
  loadConfig,
  mergeSession,
  PluginRegistry,
  resolveExportProfile,
  saveConfig,
  type ExportDetailPreset,
  type HandoffConfig,
  type NormalizedSession,
  type OutputCompressor,
} from '@agent-handoff/core';
import {
  recordExportedHandoff,
  resolveIncrementalPlan,
  SessionCache,
  startHttpServer,
  startStdioMcpServer,
  type StartedHttpServer,
} from '@agent-handoff/server';
import { Command } from 'commander';
import {
  findAppBrowser,
  openBrowser as defaultOpenBrowser,
  type FindBrowserOptions,
  type OpenBrowserOptions,
  type OpenBrowserResult,
} from './browser.js';
import { copyToClipboard as defaultCopyToClipboard } from './clipboard.js';

export {
  findAppBrowser,
  defaultOpenBrowser as openBrowser,
  type FindBrowserOptions,
  type OpenBrowserOptions,
  type OpenBrowserResult,
};

export interface CliDependencies {
  stdout?: (message: string) => void;
  stderr?: (message: string) => void;
  copyToClipboard?: (text: string) => Promise<boolean>;
  openBrowser?: (
    url: string,
    opts?: { app?: boolean },
  ) => Promise<OpenBrowserResult | void> | OpenBrowserResult | void;
  onUiStarted?: (server: StartedHttpServer) => Promise<void> | void;
  registry?: PluginRegistry;
  compressor?: OutputCompressor;
  configPath?: string;
  stateDbPath?: string;
}

/**
 * Resolves `packages/web/dist` relative to either `src/index.ts` or `dist/index.js`.
 */
export function resolveWebDistDir(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(currentDir, '..', '..', 'web', 'dist');
}

function splitCommandArgs(raw: string): string[] {
  const matches = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  if (!matches) {
    return [];
  }
  return matches.map((token) =>
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
      ? token.slice(1, -1)
      : token,
  );
}

function parseBoolFlag(raw: string): boolean | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  return null;
}

async function resolveRegistry(override?: PluginRegistry): Promise<PluginRegistry> {
  if (override) {
    return override;
  }
  const registry = new PluginRegistry();
  for (const plugin of createBuiltinPlugins()) {
    registry.register(plugin, 'builtin');
  }
  await registry.loadExternalDir(defaultPluginsDir());
  return registry;
}

function parseTarget(target: string): { agent: string; sessionId: string } | null {
  const colonIdx = target.indexOf(':');
  if (colonIdx <= 0 || colonIdx === target.length - 1) {
    return null;
  }
  return {
    agent: target.slice(0, colonIdx),
    sessionId: target.slice(colonIdx + 1),
  };
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Creates the `agent-handoff` Commander program with injectable dependencies for testing.
 */
export function createCliProgram(deps: CliDependencies = {}): Command {
  const stdout = deps.stdout ?? ((msg: string) => console.log(msg));
  const stderr = deps.stderr ?? ((msg: string) => console.error(msg));
  const copyClipboard = deps.copyToClipboard ?? defaultCopyToClipboard;
  const openBrowser = deps.openBrowser ?? defaultOpenBrowser;

  const program = new Command();
  program
    .name('agent-handoff')
    .description('Zero-LLM local cross-agent session handoff CLI')
    .version('0.1.0')
    .configureOutput({
      writeOut: (str) => stdout(str.replace(/\r?\n$/, '')),
      writeErr: (str) => stderr(str.replace(/\r?\n$/, '')),
    });

  program
    .command('list')
    .description('List discovered agent sessions')
    .option('--agent <id>', 'Filter by agent plugin id')
    .option('--cwd <path>', 'Filter by working directory')
    .option('--query <q>', 'Filter by text query')
    .option('--limit <n>', 'Limit maximum number of results')
    .option('--json', 'Output JSON')
    .action(
      async (opts: {
        agent?: string;
        cwd?: string;
        query?: string;
        limit?: string;
        json?: boolean;
      }) => {
        let limit: number | undefined;
        if (opts.limit !== undefined) {
          const parsed = Number(opts.limit);
          if (!Number.isInteger(parsed) || parsed < 0) {
            return program.error(
              `Invalid --limit value "${opts.limit}": expected a non-negative integer`,
              { exitCode: 1 },
            );
          }
          limit = parsed;
        }

        const registry = await resolveRegistry(deps.registry);
        const sessions = await registry.listAllSessions({
          agent: opts.agent,
          cwd: opts.cwd,
          query: opts.query,
          limit,
        });

        if (opts.json) {
          stdout(JSON.stringify(sessions, null, 2));
          return;
        }

        if (sessions.length === 0) {
          stdout('No sessions found.');
          return;
        }

        for (const s of sessions) {
          const badges: string[] = [];
          if (s.subagentCount) badges.push(`subagents=${s.subagentCount}`);
          if (s.hasCompaction) badges.push('compacted');
          if (s.pendingCallCount) badges.push(`pending=${s.pendingCallCount}`);
          const meta = badges.length > 0 ? ` [${badges.join(', ')}]` : '';
          const time = s.updatedAt ?? s.startedAt ?? '';
          stdout(`${s.agent}:${s.id} | ${s.cwd || '-'} | ${s.title || '(untitled)'}${meta}${time ? ` (${time})` : ''}`);
        }
      },
    );

  program
    .command('export')
    .description('Export a session bundle for handoff')
    .argument('<target>', 'Session target in <agent>:<sessionId> format')
    .option('--out <dir>', 'Export root directory')
    .option('--detail <level>', 'Export detail level (conversation | clean | standard | full)')
    .option('--raw', 'Export raw uncompressed tool outputs in main.md')
    .option('--to <agent:sessionId>', 'Target session for incremental intersection')
    .option('--incremental', 'Use bound partner session (or --to) for incremental handoff')
    .option('--since-turn <n>', 'Manual 1-based start turn override for incremental export')
    .option('--full', 'Force full export even when --to or binding exists')
    .option('--copy-prompt', 'Copy the handoff prompt to the system clipboard')
    .option('--print-prompt', 'Print the full paste-and-go handoff prompt')
    .option('--json', 'Output JSON')
    .action(
      async (
        target: string,
        opts: {
          out?: string;
          detail?: string;
          raw?: boolean;
          to?: string;
          incremental?: boolean;
          sinceTurn?: string;
          full?: boolean;
          copyPrompt?: boolean;
          printPrompt?: boolean;
          json?: boolean;
        },
      ) => {
        const parsedTarget = parseTarget(target);
        if (!parsedTarget) {
          return program.error(`Invalid target "${target}": expected <agent>:<sessionId>`, {
            exitCode: 1,
          });
        }

        if (opts.full && opts.incremental) {
          return program.error('Cannot combine --full and --incremental', { exitCode: 1 });
        }

        let parsedTo: { agent: string; sessionId: string } | undefined;
        if (opts.to !== undefined) {
          const maybeTo = parseTarget(opts.to);
          if (!maybeTo) {
            return program.error(`Invalid --to value "${opts.to}": expected <agent>:<sessionId>`, {
              exitCode: 1,
            });
          }
          parsedTo = maybeTo;
        }

        let manualSinceTurn: number | undefined;
        if (opts.sinceTurn !== undefined) {
          const parsedTurn = Number(opts.sinceTurn);
          if (!Number.isInteger(parsedTurn) || parsedTurn < 1) {
            return program.error(
              `Invalid --since-turn value "${opts.sinceTurn}": expected a positive integer`,
              { exitCode: 1 },
            );
          }
          manualSinceTurn = parsedTurn;
        }

        let detail: ExportDetailPreset | undefined;
        if (opts.detail !== undefined) {
          const parsedDetail = ExportDetailPresetSchema.safeParse(opts.detail.trim());
          if (!parsedDetail.success) {
            return program.error(
              `Invalid --detail value "${opts.detail}": expected conversation | clean | standard | full`,
              { exitCode: 1 },
            );
          }
          detail = parsedDetail.data;
        }

        const registry = await resolveRegistry(deps.registry);
        const plugin = registry.get(parsedTarget.agent);
        if (!plugin) {
          return program.error(`Unknown agent plugin "${parsedTarget.agent}"`, { exitCode: 1 });
        }

        let rawGraph;
        try {
          rawGraph = await plugin.parseSession(parsedTarget.sessionId);
        } catch (err) {
          return program.error(`Failed to parse session ${target}: ${formatError(err)}`, {
            exitCode: 1,
          });
        }

        const merged = mergeSession(rawGraph);
        const config = await loadConfig(deps.configPath);
        const compressor = deps.compressor ?? createCompressorFromConfig(config);
        const outRoot = opts.out ?? config.exportDir ?? defaultExportRoot();
        const exportProfile = detail
          ? resolveExportProfile({ detail, ...(opts.raw ? { rawOutputs: true } : {}) })
          : resolveExportProfile({
              exportProfile: config.export.profile,
              ...(opts.raw ? { rawOutputs: true } : {}),
            });

        const store = new HandoffStateStore(deps.stateDbPath ?? defaultStateDbPath());
        try {
          let targetEndpoint = opts.full ? undefined : parsedTo;
          if (!targetEndpoint && opts.incremental && !opts.full) {
            const bound = store.getBoundPartner(parsedTarget);
            if (!bound) {
              return program.error(
                `No bound partner found for ${target}; bind a target session or pass --to <agent>:<sessionId>`,
                { exitCode: 1 },
              );
            }
            targetEndpoint = bound;
          }

          let targetSession: NormalizedSession | undefined;
          if (targetEndpoint && !opts.full) {
            const targetPlugin = registry.get(targetEndpoint.agent);
            if (!targetPlugin) {
              return program.error(`Unknown target agent plugin "${targetEndpoint.agent}"`, {
                exitCode: 1,
              });
            }
            try {
              const targetGraph = await targetPlugin.parseSession(targetEndpoint.sessionId);
              targetSession = mergeSession(targetGraph);
            } catch (err) {
              return program.error(
                `Failed to parse target session ${targetEndpoint.agent}:${targetEndpoint.sessionId}: ${formatError(err)}`,
                { exitCode: 1 },
              );
            }
          }

          const mode: 'full' | 'incremental' = opts.full
            ? 'full'
            : targetSession !== undefined || manualSinceTurn !== undefined
              ? 'incremental'
              : 'full';

          const cache = new SessionCache(registry, { compressor });
          const plan = await resolveIncrementalPlan({
            sourceSession: merged,
            targetSession,
            store,
            cache,
            exportProfile,
            compressor,
            mode,
            manualSinceTurn,
          });

          const result = await exportSessionBundle(plan.effectiveSession, {
            outRoot,
            compressor,
            exportProfile,
            incremental: plan.incremental,
            turnFingerprints: plan.sourceTurns,
          });

          recordExportedHandoff(store, plan, result.exportDir);

          const prompt = result.prompt;
          let copied: boolean | undefined;
          if (opts.copyPrompt) {
            copied = await copyClipboard(prompt);
          }

          if (opts.json) {
            stdout(
              JSON.stringify(
                {
                  exportDir: result.exportDir,
                  mainMdPath: result.mainMdPath,
                  historyFullMdPath: result.historyFullMdPath,
                  manifestPath: result.manifestPath,
                  verify: result.verify,
                  prompt,
                  handoffId: result.handoffId,
                  mode: plan.incremental.mode,
                  cutTurnIndex: plan.incremental.cutTurnIndex,
                  sinceTurn: plan.incremental.sinceTurn,
                  ...(plan.incremental.matchedTier !== undefined
                    ? { matchedTier: plan.incremental.matchedTier }
                    : {}),
                  ...(copied !== undefined ? { copied } : {}),
                },
                null,
                2,
              ),
            );
            return;
          }

          const failedChecks = result.verify.checks.filter((c) => !c.passed).length;
          stdout(`Exported: ${result.exportDir}`);
          stdout(`Main MD:  ${result.mainMdPath}`);
          stdout(
            `Mode:     ${plan.incremental.mode} (${result.handoffId}, turns ${plan.incremental.sinceTurn}..${plan.incremental.endTurnIndex})`,
          );
          stdout(
            `Verify:   ${result.verify.ok ? 'ok' : `failed (${failedChecks} check(s) failed)`}`,
          );
          if (opts.copyPrompt) {
            stdout(
              copied
                ? 'Prompt copied to clipboard.'
                : 'Clipboard unavailable; pass --print-prompt to view the handoff prompt.',
            );
          }
          if (opts.printPrompt) {
            stdout('');
            stdout(prompt);
          }
        } finally {
          store.close();
        }
      },
    );

  program
    .command('bind')
    .description('Bind two sessions 1-to-1 across agents for incremental handoff')
    .argument('<source>', 'Source session in <agent>:<sessionId> format')
    .argument('<target>', 'Target session in <agent>:<sessionId> format')
    .option('--json', 'Output JSON')
    .action((source: string, target: string, opts: { json?: boolean }) => {
      const parsedSource = parseTarget(source);
      if (!parsedSource) {
        return program.error(`Invalid source "${source}": expected <agent>:<sessionId>`, {
          exitCode: 1,
        });
      }
      const parsedTarget = parseTarget(target);
      if (!parsedTarget) {
        return program.error(`Invalid target "${target}": expected <agent>:<sessionId>`, {
          exitCode: 1,
        });
      }
      if (
        parsedSource.agent === parsedTarget.agent &&
        parsedSource.sessionId === parsedTarget.sessionId
      ) {
        return program.error(`Cannot bind a session to itself: ${source}`, { exitCode: 1 });
      }

      const store = new HandoffStateStore(deps.stateDbPath ?? defaultStateDbPath());
      try {
        const binding = store.upsertBinding(parsedSource, parsedTarget);
        if (opts.json) {
          stdout(JSON.stringify(binding, null, 2));
          return;
        }
        stdout(
          `Bound ${parsedSource.agent}:${parsedSource.sessionId} <-> ${parsedTarget.agent}:${parsedTarget.sessionId}`,
        );
      } finally {
        store.close();
      }
    });

  program
    .command('unbind')
    .description('Remove persisted session bindings')
    .argument('<source>', 'Session in <agent>:<sessionId> format')
    .option('--target-agent <agent>', 'Only remove binding with this partner agent')
    .option('--json', 'Output JSON')
    .action((source: string, opts: { targetAgent?: string; json?: boolean }) => {
      const parsedSource = parseTarget(source);
      if (!parsedSource) {
        return program.error(`Invalid source "${source}": expected <agent>:<sessionId>`, {
          exitCode: 1,
        });
      }

      const store = new HandoffStateStore(deps.stateDbPath ?? defaultStateDbPath());
      try {
        const targetAgent = opts.targetAgent?.trim() || undefined;
        const removed = store.removeBinding(parsedSource, targetAgent);
        if (opts.json) {
          stdout(JSON.stringify({ removed }, null, 2));
          return;
        }
        stdout(
          `Removed ${removed} binding(s) for ${parsedSource.agent}:${parsedSource.sessionId}.`,
        );
      } finally {
        store.close();
      }
    });

  program
    .command('bindings')
    .description('List persisted cross-agent session bindings')
    .option('--agent <id>', 'Filter by agent plugin id')
    .option('--session <id>', 'Filter by session id')
    .option('--json', 'Output JSON')
    .action((opts: { agent?: string; session?: string; json?: boolean }) => {
      const store = new HandoffStateStore(deps.stateDbPath ?? defaultStateDbPath());
      try {
        const bindings = store.listBindings({
          ...(opts.agent ? { agent: opts.agent } : {}),
          ...(opts.session ? { sessionId: opts.session } : {}),
        });
        if (opts.json) {
          stdout(JSON.stringify(bindings, null, 2));
          return;
        }
        if (bindings.length === 0) {
          stdout('No bindings found.');
          return;
        }
        for (const b of bindings) {
          stdout(`${b.agentA}:${b.sessionA} <-> ${b.agentB}:${b.sessionB} (${b.updatedAt})`);
        }
      } finally {
        store.close();
      }
    });

  program
    .command('ui')
    .description('Start the local Web UI server')
    .option('--port <port>', 'Port to listen on (0 for ephemeral)')
    .option('--app', 'Open in a standalone Chromium app window (falls back to default browser)')
    .option('--no-open', 'Do not automatically open the browser')
    .action(async (opts: { port?: string; app?: boolean; open?: boolean }) => {
      let port: number | undefined;
      if (opts.port !== undefined) {
        const parsed = Number(opts.port);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
          return program.error(
            `Invalid --port value "${opts.port}": expected integer 0..65535`,
            { exitCode: 1 },
          );
        }
        port = parsed;
      }

      const staticDir = resolveWebDistDir();
      if (!existsSync(path.join(staticDir, 'index.html'))) {
        return program.error(`Web UI assets not found at ${staticDir}; run web build first`, {
          exitCode: 1,
        });
      }

      const registry = await resolveRegistry(deps.registry);
      const config = await loadConfig(deps.configPath);
      const compressor = deps.compressor ?? createCompressorFromConfig(config);
      const started = await startHttpServer({
        registry,
        staticDir,
        compressor,
        config,
        stateDbPath: deps.stateDbPath ?? defaultStateDbPath(),
        ...(deps.configPath !== undefined ? { configPath: deps.configPath } : {}),
        ...(port !== undefined ? { port } : {}),
      });

      const uiUrl = `${started.url}/?token=${started.token}`;
      stdout(`Web UI listening at ${uiUrl}`);

      if (opts.open !== false) {
        await openBrowser(uiUrl, { app: opts.app });
      }

      if (deps.onUiStarted) {
        await deps.onUiStarted(started);
        return;
      }

      const shutdown = () => {
        void started.close().finally(() => {
          process.exit(0);
        });
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    });

  program
    .command('mcp')
    .description('Start the stdio MCP server')
    .option('--out <dir>', 'Default export root directory')
    .action(async (opts: { out?: string }) => {
      const registry = await resolveRegistry(deps.registry);
      const config = await loadConfig(deps.configPath);
      const compressor = deps.compressor ?? createCompressorFromConfig(config);
      await startStdioMcpServer({
        registry,
        exportRoot: opts.out ?? config.exportDir ?? defaultExportRoot(),
        compressor,
        exportProfile: config.export.profile,
        rawOutputs: config.export.rawOutputs,
      });
    });

  program
    .command('config')
    .description('Inspect or update persistent compression and export configuration')
    .option('--mode <mode>', 'Compressor mode (builtin | rtk-log | rtk-summary | external)')
    .option('--rtk-path <path>', 'Path to rtk binary')
    .option('--min-lines <n>', 'Minimum output lines before invoking rtk')
    .option('--timeout <ms>', 'External/rtk compressor timeout in milliseconds (100..60000)')
    .option('--export-dir <dir>', 'Default export root directory (pass "" to unset)')
    .option('--clear-export-dir', 'Unset configured default export directory')
    .option('--detail <level>', 'Default export detail level (conversation | clean | standard | full)')
    .option('--raw-outputs <bool>', 'Default raw outputs flag (true | false)')
    .option('--external-cmd <cmd>', 'External compressor command (whitespace/quote-split)')
    .option('--json', 'Output JSON')
    .action(
      async (opts: {
        mode?: string;
        rtkPath?: string;
        minLines?: string;
        timeout?: string;
        exportDir?: string;
        clearExportDir?: boolean;
        detail?: string;
        rawOutputs?: string;
        externalCmd?: string;
        json?: boolean;
      }) => {
        const hasMutation =
          opts.mode !== undefined ||
          opts.rtkPath !== undefined ||
          opts.minLines !== undefined ||
          opts.timeout !== undefined ||
          opts.exportDir !== undefined ||
          Boolean(opts.clearExportDir) ||
          opts.detail !== undefined ||
          opts.rawOutputs !== undefined ||
          opts.externalCmd !== undefined;

        const currentConfig = hasMutation
          ? await loadConfig(deps.configPath, { applyEnv: false })
          : await loadConfig(deps.configPath);
        let effectiveConfig: HandoffConfig = currentConfig;

        if (hasMutation) {
          const nextConfig: HandoffConfig = {
            ...(currentConfig.exportDir !== undefined
              ? { exportDir: currentConfig.exportDir }
              : {}),
            export: {
              detail: currentConfig.export.detail,
              profile: { ...currentConfig.export.profile },
              rawOutputs: currentConfig.export.rawOutputs,
            },
            compressor: {
              ...currentConfig.compressor,
              externalCommand: [...currentConfig.compressor.externalCommand],
            },
          };

          if (opts.mode !== undefined) {
            const parsedMode = CompressorModeSchema.safeParse(opts.mode.trim());
            if (!parsedMode.success) {
              return program.error(
                `Invalid --mode value "${opts.mode}": expected builtin | rtk-log | rtk-summary | external`,
                { exitCode: 1 },
              );
            }
            nextConfig.compressor.mode = parsedMode.data;
          }

          if (opts.rtkPath !== undefined) {
            const trimmedPath = opts.rtkPath.trim();
            if (trimmedPath.length === 0) {
              return program.error('Invalid --rtk-path value: expected a non-empty path', {
                exitCode: 1,
              });
            }
            nextConfig.compressor.rtkPath = trimmedPath;
          }

          if (opts.minLines !== undefined) {
            const parsedMinLines = Number(opts.minLines);
            if (!Number.isInteger(parsedMinLines) || parsedMinLines < 1) {
              return program.error(
                `Invalid --min-lines value "${opts.minLines}": expected an integer >= 1`,
                { exitCode: 1 },
              );
            }
            nextConfig.compressor.minLinesForRtk = parsedMinLines;
          }

          if (opts.timeout !== undefined) {
            const parsedTimeout = Number(opts.timeout);
            if (
              !Number.isInteger(parsedTimeout) ||
              parsedTimeout < 100 ||
              parsedTimeout > 60_000
            ) {
              return program.error(
                `Invalid --timeout value "${opts.timeout}": expected an integer 100..60000`,
                { exitCode: 1 },
              );
            }
            nextConfig.compressor.timeoutMs = parsedTimeout;
          }

          if (opts.clearExportDir || (opts.exportDir !== undefined && opts.exportDir.trim() === '')) {
            delete nextConfig.exportDir;
          } else if (opts.exportDir !== undefined) {
            nextConfig.exportDir = opts.exportDir.trim();
          }

          if (opts.detail !== undefined) {
            const parsedDetail = ExportDetailPresetSchema.safeParse(opts.detail.trim());
            if (!parsedDetail.success) {
              return program.error(
                `Invalid --detail value "${opts.detail}": expected conversation | clean | standard | full`,
                { exitCode: 1 },
              );
            }
            const presetProfile = getExportPreset(parsedDetail.data);
            nextConfig.export = {
              detail: parsedDetail.data,
              profile: presetProfile,
              rawOutputs: presetProfile.toolOutputs === 'raw',
            };
          }

          if (opts.rawOutputs !== undefined) {
            const parsedRaw = parseBoolFlag(opts.rawOutputs);
            if (parsedRaw === null) {
              return program.error(
                `Invalid --raw-outputs value "${opts.rawOutputs}": expected true or false`,
                { exitCode: 1 },
              );
            }
            nextConfig.export.profile.toolOutputs = parsedRaw ? 'raw' : 'compressed';
            nextConfig.export.profile.preset = detectExportPreset(nextConfig.export.profile);
            nextConfig.export.detail = nextConfig.export.profile.preset;
            nextConfig.export.rawOutputs = parsedRaw;
          }

          if (opts.externalCmd !== undefined) {
            nextConfig.compressor.externalCommand = splitCommandArgs(opts.externalCmd);
          }

          const validated = HandoffConfigSchema.safeParse(nextConfig);
          if (!validated.success) {
            return program.error(`Invalid configuration: ${validated.error.message}`, {
              exitCode: 1,
            });
          }

          effectiveConfig = await saveConfig(validated.data, deps.configPath);
        }

        const resolvedConfigPath = deps.configPath ?? defaultConfigPath();
        const rtk = await detectRtk(effectiveConfig.compressor.rtkPath);

        if (opts.json) {
          stdout(
            JSON.stringify(
              {
                config: effectiveConfig,
                rtk,
                configPath: resolvedConfigPath,
              },
              null,
              2,
            ),
          );
          return;
        }

        stdout(`Config path:      ${resolvedConfigPath}`);
        stdout(`Compressor mode:  ${effectiveConfig.compressor.mode}`);
        stdout(
          `RTK binary:       ${
            rtk.available
              ? `available (${rtk.path}${rtk.version ? `, ${rtk.version}` : ''})`
              : `not found (${rtk.path}) — install rtk (https://github.com/rtk-ai/rtk) to enable rtk modes`
          }`,
        );
        if (
          (effectiveConfig.compressor.mode === 'rtk-log' ||
            effectiveConfig.compressor.mode === 'rtk-summary') &&
          !rtk.available
        ) {
          stdout('Fallback note:    rtk is unavailable; compressor will automatically fall back to builtin.');
        }
        stdout(`Export dir:       ${effectiveConfig.exportDir ?? `(default: ${defaultExportRoot()})`}`);
        stdout(`Export detail:    ${effectiveConfig.export.detail}`);
        stdout(`Raw outputs:      ${String(effectiveConfig.export.rawOutputs)}`);
      },
    );

  program
    .command('plugins')
    .description('List built-in and external plugins with detection status')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      const registry = await resolveRegistry(deps.registry);
      const plugins = await registry.listPlugins();
      const loadErrors = registry.loadErrors;

      if (opts.json) {
        stdout(JSON.stringify({ plugins, loadErrors }, null, 2));
        return;
      }

      for (const p of plugins) {
        const status = p.detected ? 'detected' : 'not-detected';
        const err = p.error ? ` (error: ${p.error})` : '';
        stdout(`${p.id} (${p.displayName} v${p.version}) [${p.source}] - ${status}${err}`);
      }

      if (loadErrors.length > 0) {
        stdout('');
        stdout('Load errors:');
        for (const err of loadErrors) {
          stdout(`- ${err.source}: ${err.message}`);
        }
      }
    });

  return program;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  const program = createCliProgram();
  program.parseAsync(process.argv).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
