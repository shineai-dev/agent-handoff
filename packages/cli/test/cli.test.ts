import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getExportPreset, PluginRegistry } from '@agent-handoff/core';
import { createHttpApp } from '@agent-handoff/server';
import { copyToClipboard } from '../src/clipboard.js';
import {
  createCliProgram,
  findAppBrowser,
  openBrowser,
  resolveWebDistDir,
} from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createCodexFixture(codexHome: string): Promise<{ sessionId: string; cwd: string }> {
  const dayDir = path.join(codexHome, 'sessions', '2026', '12', '07');
  await mkdir(dayDir, { recursive: true });

  const sessionId = 'sess-e2e-main';
  const cwd = '/workspace/e2e-project';
  const mainFile = path.join(dayDir, `rollout-2026-12-07T10-00-00-${sessionId}.jsonl`);
  const subFile = path.join(dayDir, 'rollout-2026-12-07T10-01-00-sess-e2e-sub.jsonl');

  const mainLines = [
    JSON.stringify({
      timestamp: '2026-12-07T10:00:00.000Z',
      type: 'session_meta',
      payload: {
        id: sessionId,
        session_id: sessionId,
        cwd,
        source: 'cli',
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-07T10:00:01.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Implement feature X and verify tests' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-07T10:00:02.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        call_id: 'call-1',
        arguments: JSON.stringify({ cmd: 'pnpm test', workdir: cwd }),
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-07T10:00:03.000Z',
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: 'call-1',
        output: 'Tests passed cleanly',
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-07T10:00:04.000Z',
      type: 'compacted',
      payload: {
        message: 'Compacted earlier exploration logs.',
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-07T10:00:05.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Feature X implemented and verified.' }],
      },
    }),
  ];

  const subLines = [
    JSON.stringify({
      timestamp: '2026-12-07T10:00:06.000Z',
      type: 'session_meta',
      payload: {
        id: 'sess-e2e-sub',
        session_id: 'sess-e2e-sub',
        parent_thread_id: sessionId,
        cwd,
        agent_nickname: 'reviewer',
        source: {
          subagent: {
            thread_spawn: {
              parent_thread_id: sessionId,
            },
          },
        },
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-07T10:00:07.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: 'Review implementation' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-12-07T10:00:08.000Z',
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Review complete with zero issues.' }],
      },
    }),
  ];

  await writeFile(mainFile, mainLines.join('\n'), 'utf8');
  await writeFile(subFile, subLines.join('\n'), 'utf8');
  return { sessionId, cwd };
}

function runCli(args: string[], extraDeps: Parameters<typeof createCliProgram>[0] = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const program = createCliProgram({
    stdout: (msg) => out.push(msg),
    stderr: (msg) => err.push(msg),
    ...extraDeps,
  });
  program.exitOverride();
  return program
    .parseAsync(['node', 'agent-handoff', ...args])
    .then(() => ({ out: out.join('\n'), err: err.join('\n') }));
}

describe('packages/cli E2E', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    for (const key of [
      'CODEX_HOME',
      'AGENT_HANDOFF_PLUGINS_DIR',
      'AGENT_HANDOFF_EXPORT_DIR',
      'AGENT_HANDOFF_COMPRESSOR_CMD',
      'AGENT_HANDOFF_CONFIG_PATH',
      'AGENT_HANDOFF_COMPRESSOR_MODE',
      'AGENT_HANDOFF_USE_RTK',
      'AGENT_HANDOFF_STATE_DB',
    ]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    const isolatedDbDir = await makeTempDir('ah-cli-state-');
    process.env.AGENT_HANDOFF_STATE_DB = path.join(isolatedDbDir, 'state.sqlite');
  });

  afterEach(async () => {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = val;
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('lists Codex fixture session via `list --json` with exact metadata', async () => {
    const codexHome = await makeTempDir('ah-cli-codex-');
    const pluginsDir = await makeTempDir('ah-cli-plugins-');
    process.env.CODEX_HOME = codexHome;
    process.env.AGENT_HANDOFF_PLUGINS_DIR = pluginsDir;

    const { sessionId, cwd } = await createCodexFixture(codexHome);

    const { out } = await runCli(['list', '--agent', 'codex', '--json']);
    const parsed = JSON.parse(out) as Array<Record<string, unknown>>;
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      id: sessionId,
      agent: 'codex',
      cwd,
      subagentCount: 1,
      hasCompaction: true,
    });
  });

  it('exports bundle via `export codex:<id> --out <dir> --print-prompt` and outputs full prompt', async () => {
    const codexHome = await makeTempDir('ah-cli-codex-');
    const pluginsDir = await makeTempDir('ah-cli-plugins-');
    const exportRoot = await makeTempDir('ah-cli-export-');
    process.env.CODEX_HOME = codexHome;
    process.env.AGENT_HANDOFF_PLUGINS_DIR = pluginsDir;

    const { sessionId, cwd } = await createCodexFixture(codexHome);
    let copiedText: string | undefined;

    const { out } = await runCli(
      ['export', `codex:${sessionId}`, '--out', exportRoot, '--print-prompt', '--copy-prompt'],
      {
        copyToClipboard: async (text) => {
          copiedText = text;
          return true;
        },
      },
    );

    const expectedExportDir = path.join(exportRoot, 'codex-e2e-project-sess-e2e-main');
    const mainMd = await readFile(path.join(expectedExportDir, 'main.md'), 'utf8');
    const historyMd = await readFile(path.join(expectedExportDir, 'history-full.md'), 'utf8');
    const manifest = JSON.parse(
      await readFile(path.join(expectedExportDir, 'manifest.json'), 'utf8'),
    ) as { verify: { ok: boolean }; subagents: Array<{ dir: string }> };

    expect(manifest.verify.ok).toBe(true);
    expect(manifest.subagents).toHaveLength(1);
    await access(path.join(expectedExportDir, manifest.subagents[0].dir, 'main.md'));
    expect(mainMd).toContain('Feature X implemented');
    expect(historyMd).toContain('Compacted earlier exploration logs.');

    expect(out).toContain(cwd);
    expect(out).toContain('main.md');
    expect(out).toContain('history-full.md');
    expect(out).toContain('subagents/');
    expect(copiedText).toBeDefined();
    expect(copiedText).toContain(cwd);
    expect(copiedText).toContain('main.md');
    expect(copiedText).toContain('history-full.md');
    expect(copiedText).toContain('subagents/');
  });

  it('lists all 8 built-in plugins plus external .mjs plugin via `plugins --json`', async () => {
    const pluginsDir = await makeTempDir('ah-cli-plugins-');
    process.env.AGENT_HANDOFF_PLUGINS_DIR = pluginsDir;

    const extPluginPath = path.join(pluginsDir, 'custom-ext.mjs');
    await writeFile(
      extPluginPath,
      [
        'export default {',
        '  id: "custom-ext",',
        '  displayName: "Custom External",',
        '  version: "0.1.0",',
        '  async detect() { return true; },',
        '  async listSessions() { return []; },',
        '  async listProjects() { return []; },',
        '  async parseSession(id) { throw new Error("missing: " + id); },',
        '};',
      ].join('\n'),
      'utf8',
    );

    const { out } = await runCli(['plugins', '--json']);
    const parsed = JSON.parse(out) as {
      plugins: Array<{ id: string; source: string; detected: boolean }>;
      loadErrors: Array<{ source: string; message: string }>;
    };

    const ids = parsed.plugins.map((p) => p.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'antigravity',
        'codex',
        'workbuddy',
        'dsh',
        'codebuddy',
        'claude',
        'opencode',
        'pi',
        'custom-ext',
      ]),
    );
    const ext = parsed.plugins.find((p) => p.id === 'custom-ext');
    expect(ext).toBeDefined();
    expect(ext?.detected).toBe(true);
    expect(ext?.source).toBe(extPluginPath);
    expect(parsed.loadErrors).toEqual([]);
  });

  it('exits with non-zero code on invalid export target or unknown agent', async () => {
    const pluginsDir = await makeTempDir('ah-cli-plugins-');
    process.env.AGENT_HANDOFF_PLUGINS_DIR = pluginsDir;

    await expect(runCli(['export', 'missing-colon'])).rejects.toMatchObject({
      exitCode: 1,
    });

    await expect(runCli(['export', 'codex:'])).rejects.toMatchObject({
      exitCode: 1,
    });

    await expect(runCli(['export', 'unknown-agent:sess-1'])).rejects.toMatchObject({
      exitCode: 1,
    });
  });

  it('parses session IDs containing colons by splitting on the first colon', async () => {
    const pluginsDir = await makeTempDir('ah-cli-plugins-');
    const exportRoot = await makeTempDir('ah-cli-export-');
    process.env.AGENT_HANDOFF_PLUGINS_DIR = pluginsDir;

    await writeFile(
      path.join(pluginsDir, 'colon-agent.mjs'),
      [
        'export default {',
        '  id: "colon-agent",',
        '  displayName: "Colon Agent",',
        '  version: "1.0.0",',
        '  async detect() { return true; },',
        '  async listSessions() { return []; },',
        '  async listProjects() { return []; },',
        '  async parseSession(id) {',
        '    return {',
        '      meta: {',
        '        agent: "colon-agent",',
        '        sessionId: id,',
        '        cwd: "/workspace/colon-test",',
        '        sourcePath: "/tmp/colon.json",',
        '        parserVersion: "1.0.0",',
        '      },',
        '      nodes: [',
        '        { id: "n1", kind: "user", text: "Session id is " + id },',
        '        { id: "n2", parentId: "n1", kind: "assistant", text: "Acknowledged" },',
        '      ],',
        '    };',
        '  },',
        '};',
      ].join('\n'),
      'utf8',
    );

    const { out } = await runCli([
      'export',
      'colon-agent:ns:sub:42',
      '--out',
      exportRoot,
      '--json',
    ]);
    const parsed = JSON.parse(out) as { manifestPath: string; verify: { ok: boolean } };
    expect(parsed.verify.ok).toBe(true);
    const manifest = JSON.parse(await readFile(parsed.manifestPath, 'utf8')) as {
      source: { sessionId: string };
    };
    expect(manifest.source.sessionId).toBe('ns:sub:42');
  });

  it('`config --json` reads default/saved config with rtk detection and persists updates across calls', async () => {
    const tmpDir = await makeTempDir('ah-cli-cfg-');
    const configPath = path.join(tmpDir, 'config.json');
    const customExportDir = path.join(tmpDir, 'exports');

    const { out: initialOut } = await runCli(['config', '--json'], { configPath });
    const initialParsed = JSON.parse(initialOut) as {
      configPath: string;
      config: {
        exportDir?: string;
        export: { rawOutputs: boolean };
        compressor: {
          mode: string;
          rtkPath: string;
          minLinesForRtk: number;
          timeoutMs: number;
          externalCommand: string[];
        };
      };
      rtk: { available: boolean; path: string };
    };
    expect(initialParsed.configPath).toBe(configPath);
    expect(initialParsed.config.compressor.mode).toBe('builtin');
    expect(initialParsed.config.export.rawOutputs).toBe(false);
    expect(typeof initialParsed.rtk.available).toBe('boolean');

    const { out: updatedOut } = await runCli(
      [
        'config',
        '--mode',
        'rtk-log',
        '--raw-outputs',
        'true',
        '--export-dir',
        customExportDir,
        '--min-lines',
        '25',
        '--timeout',
        '4500',
        '--json',
      ],
      { configPath },
    );
    const updatedParsed = JSON.parse(updatedOut) as typeof initialParsed;
    expect(updatedParsed.config.compressor.mode).toBe('rtk-log');
    expect(updatedParsed.config.compressor.minLinesForRtk).toBe(25);
    expect(updatedParsed.config.compressor.timeoutMs).toBe(4500);
    expect(updatedParsed.config.export.rawOutputs).toBe(true);
    expect(updatedParsed.config.exportDir).toBe(customExportDir);

    // Persists on subsequent read
    const { out: rereadOut } = await runCli(['config', '--json'], { configPath });
    const rereadParsed = JSON.parse(rereadOut) as typeof initialParsed;
    expect(rereadParsed.config).toEqual(updatedParsed.config);

    // Human-readable output includes fallback note when rtk binary is missing
    const { out: humanOut } = await runCli(
      ['config', '--rtk-path', 'nonexistent-rtk-bin-xyz'],
      { configPath },
    );
    expect(humanOut).toContain('Compressor mode:  rtk-log');
    expect(humanOut).toContain('not found (nonexistent-rtk-bin-xyz)');
    expect(humanOut).toContain('automatically fall back to builtin');

    // Clear exportDir via --clear-export-dir
    const { out: clearedOut } = await runCli(['config', '--clear-export-dir', '--json'], {
      configPath,
    });
    const clearedParsed = JSON.parse(clearedOut) as typeof initialParsed;
    expect(clearedParsed.config.exportDir).toBeUndefined();

    // Invalid option values exit with exitCode 1
    await expect(runCli(['config', '--mode', 'invalid-mode'], { configPath })).rejects.toMatchObject({
      exitCode: 1,
    });
    await expect(runCli(['config', '--raw-outputs', 'maybe'], { configPath })).rejects.toMatchObject({
      exitCode: 1,
    });
    await expect(runCli(['config', '--min-lines', '0'], { configPath })).rejects.toMatchObject({
      exitCode: 1,
    });
  });

  it('`config` mutation does not bake temporary env overrides into config.json while inspection still reflects them', async () => {
    const tmpDir = await makeTempDir('ah-cli-cfg-env-');
    const configPath = path.join(tmpDir, 'config.json');

    process.env.AGENT_HANDOFF_EXPORT_DIR = path.join(tmpDir, 'temp-env-exports');
    process.env.AGENT_HANDOFF_USE_RTK = '1';

    await runCli(['config', '--raw-outputs', 'true', '--json'], { configPath });

    const persisted = JSON.parse(await readFile(configPath, 'utf8')) as {
      exportDir?: string;
      export: { rawOutputs: boolean };
      compressor: { mode: string };
    };
    expect(persisted.exportDir).toBeUndefined();
    expect(persisted.export.rawOutputs).toBe(true);
    expect(persisted.compressor.mode).toBe('builtin');

    const { out: inspectedOut } = await runCli(['config', '--json'], { configPath });
    const inspected = JSON.parse(inspectedOut) as { config: typeof persisted };
    expect(inspected.config.exportDir).toBe(process.env.AGENT_HANDOFF_EXPORT_DIR);
    expect(inspected.config.compressor.mode).toBe('rtk-log');
  });

  it('`export --raw` writes uncompressed tool outputs to main.md', async () => {
    const tmpDir = await makeTempDir('ah-cli-raw-');
    const exportRoot = path.join(tmpDir, 'exports');
    const configPath = path.join(tmpDir, 'config.json');

    const registry = new PluginRegistry();
    registry.register({
      id: 'raw-agent',
      displayName: 'Raw Agent',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (id) => ({
        meta: {
          agent: 'raw-agent',
          sessionId: id,
          cwd: '/workspace/raw-test',
          sourcePath: '/tmp/raw.json',
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'u1', kind: 'user', text: 'Show long log' },
          {
            id: 'c1',
            parentId: 'u1',
            kind: 'call',
            toolRaw: 'exec_command',
            shell: 'cat app.log',
            callId: 'c1',
            result: Array.from({ length: 45 }, (_, i) => `RAW_LINE_${i + 1}`).join('\n'),
          },
          { id: 'a1', parentId: 'c1', kind: 'assistant', text: 'Done.' },
        ],
      }),
    });

    // Without --raw: compressed (middle line omitted)
    const { out: compressedOut } = await runCli(
      ['export', 'raw-agent:s1', '--out', exportRoot, '--json'],
      { configPath, registry },
    );
    const compressedResult = JSON.parse(compressedOut) as { mainMdPath: string };
    const compressedMain = await readFile(compressedResult.mainMdPath, 'utf8');
    expect(compressedMain).not.toContain('RAW_LINE_20');

    // With --raw: uncompressed (all lines present)
    const { out: rawOut } = await runCli(
      ['export', 'raw-agent:s1', '--out', exportRoot, '--raw', '--json'],
      { configPath, registry },
    );
    const rawResult = JSON.parse(rawOut) as { mainMdPath: string };
    const rawMain = await readFile(rawResult.mainMdPath, 'utf8');
    expect(rawMain).toContain('RAW_LINE_20');
  });

  it('resolves packages/web/dist and starts/serves ui command cleanly', async () => {
    const webDist = resolveWebDistDir();
    await access(path.join(webDist, 'index.html'));

    let startedUrl = '';
    let startedPort = 0;
    let startedToken = '';
    let closeFn: (() => Promise<void>) | undefined;
    let browserOpened = false;

    const { out } = await runCli(['ui', '--port', '0', '--no-open'], {
      openBrowser: () => {
        browserOpened = true;
      },
      onUiStarted: async (started) => {
        startedPort = started.port;
        startedToken = started.token;
        startedUrl = `${started.url}/?token=${started.token}`;
        closeFn = started.close;
      },
    });

    try {
      expect(browserOpened).toBe(false);
      expect(startedPort).toBeGreaterThan(0);
      expect(startedToken).toMatch(/^[a-f0-9]{32,}$/i);
      expect(out).toContain(startedUrl);

      const app = createHttpApp({
        registry: new PluginRegistry(),
        token: startedToken,
        staticDir: webDist,
      });
      const res = await app.request('http://127.0.0.1/');
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html.toLowerCase()).toContain('<!doctype html');
    } finally {
      if (closeFn) {
        await closeFn();
      }
    }
  });

  it('opens browser on ui command by default and supports AGENT_HANDOFF_COMPRESSOR_CMD fallback', async () => {
    const codexHome = await makeTempDir('ah-cli-codex-');
    const pluginsDir = await makeTempDir('ah-cli-plugins-');
    const exportRoot = await makeTempDir('ah-cli-export-');
    process.env.CODEX_HOME = codexHome;
    process.env.AGENT_HANDOFF_PLUGINS_DIR = pluginsDir;
    process.env.AGENT_HANDOFF_COMPRESSOR_CMD = 'nonexistent-compressor-binary-xyz --mode compact';

    const { sessionId } = await createCodexFixture(codexHome);
    const { out: exportOut } = await runCli([
      'export',
      `codex:${sessionId}`,
      '--out',
      exportRoot,
      '--json',
    ]);
    const exportResult = JSON.parse(exportOut) as { verify: { ok: boolean } };
    expect(exportResult.verify.ok).toBe(true);

    let openedUrl: string | undefined;
    let closeFn: (() => Promise<void>) | undefined;
    await runCli(['ui', '--port', '0'], {
      openBrowser: (url) => {
        openedUrl = url;
      },
      onUiStarted: async (started) => {
        closeFn = started.close;
      },
    });

    try {
      expect(openedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]+$/i);
    } finally {
      if (closeFn) {
        await closeFn();
      }
    }
  });

  it('copyToClipboard resolves to a boolean without throwing', async () => {
    const ok = await copyToClipboard('agent-handoff test');
    expect(typeof ok).toBe('boolean');
  });

  it('parses `ui --app` flag and forwards { app: true } to openBrowser', async () => {
    const pluginsDir = await makeTempDir('ah-cli-plugins-');
    process.env.AGENT_HANDOFF_PLUGINS_DIR = pluginsDir;

    let capturedUrl: string | undefined;
    let capturedOpts: { app?: boolean } | undefined;
    let closeFn: (() => Promise<void>) | undefined;

    await runCli(['ui', '--port', '0', '--app'], {
      openBrowser: async (url, opts) => {
        capturedUrl = url;
        capturedOpts = opts;
        return { mode: 'app', browser: 'mock-edge' };
      },
      onUiStarted: async (started) => {
        closeFn = started.close;
      },
    });

    try {
      expect(capturedUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[a-f0-9]+$/i);
      expect(capturedOpts).toEqual({ app: true });
    } finally {
      if (closeFn) {
        await closeFn();
      }
    }

    let skippedOpen = true;
    await runCli(['ui', '--port', '0', '--app', '--no-open'], {
      openBrowser: () => {
        skippedOpen = false;
      },
      onUiStarted: async (started) => {
        await started.close();
      },
    });
    expect(skippedOpen).toBe(true);
  });

  it('findAppBrowser probes Chromium executables in order across win32, darwin, and linux', async () => {
    // Windows: Edge (x86) preferred over Chrome and Brave
    const winEdgeX86 = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
    const winChrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const winBrave =
      'C:\\Users\\test\\AppData\\Local\\BraveSoftware\\Brave-Browser\\Application\\brave.exe';
    const winEnv = {
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      ProgramFiles: 'C:\\Program Files',
      LocalAppData: 'C:\\Users\\test\\AppData\\Local',
    };

    expect(
      await findAppBrowser({
        platform: 'win32',
        env: winEnv,
        exists: (p) => p === winEdgeX86 || p === winChrome,
      }),
    ).toBe(winEdgeX86);

    expect(
      await findAppBrowser({
        platform: 'win32',
        env: winEnv,
        exists: (p) => p === winChrome || p === winBrave,
      }),
    ).toBe(winChrome);

    expect(
      await findAppBrowser({
        platform: 'win32',
        env: winEnv,
        exists: (p) => p === winBrave,
      }),
    ).toBe(winBrave);

    expect(
      await findAppBrowser({
        platform: 'win32',
        env: winEnv,
        exists: () => false,
      }),
    ).toBeUndefined();

    // macOS
    const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const macBrave = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
    expect(
      await findAppBrowser({
        platform: 'darwin',
        exists: (p) => p === macChrome || p === macBrave,
      }),
    ).toBe(macChrome);
    expect(
      await findAppBrowser({
        platform: 'darwin',
        exists: (p) => p === macBrave,
      }),
    ).toBe(macBrave);
    expect(
      await findAppBrowser({
        platform: 'darwin',
        exists: () => false,
      }),
    ).toBeUndefined();

    // Linux
    expect(
      await findAppBrowser({
        platform: 'linux',
        env: { PATH: '/usr/local/bin:/usr/bin' },
        exists: (p) => p === '/usr/bin/chromium' || p === '/usr/local/bin/brave-browser',
      }),
    ).toBe('/usr/bin/chromium');
    expect(
      await findAppBrowser({
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        exists: () => false,
      }),
    ).toBeUndefined();
  });

  it('openBrowser launches --app=<url> when found and falls back to OS browser otherwise', async () => {
    const calls: Array<{
      cmd: string;
      args: string[];
      options: unknown;
      unrefCalled: boolean;
    }> = [];

    const mockSpawn = ((cmd: string, args: string[], options: unknown) => {
      const entry = { cmd, args, options, unrefCalled: false };
      calls.push(entry);
      return {
        on: () => undefined,
        unref: () => {
          entry.unrefCalled = true;
        },
      };
    }) as unknown as Parameters<typeof openBrowser>[1] extends { spawnFn?: infer S } ? S : never;

    const url = 'http://127.0.0.1:4321/?token=abc';
    const macEdge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';

    const appRes = await openBrowser(url, {
      app: true,
      platform: 'darwin',
      exists: (p) => p === macEdge,
      spawnFn: mockSpawn,
    });
    expect(appRes).toEqual({ mode: 'app', browser: macEdge });
    expect(calls[0]).toMatchObject({
      cmd: macEdge,
      args: [`--app=${url}`],
      options: { detached: true, stdio: 'ignore' },
      unrefCalled: true,
    });

    const fallbackRes = await openBrowser(url, {
      app: true,
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      exists: () => false,
      spawnFn: mockSpawn,
    });
    expect(fallbackRes).toEqual({ mode: 'browser' });
    expect(calls[1]).toMatchObject({
      cmd: 'xdg-open',
      args: [url],
      options: { detached: true, stdio: 'ignore' },
      unrefCalled: true,
    });

    const defaultWinRes = await openBrowser(url, {
      platform: 'win32',
      spawnFn: mockSpawn,
    });
    expect(defaultWinRes).toEqual({ mode: 'browser' });
    expect(calls[2]).toMatchObject({
      cmd: 'cmd',
      args: ['/c', 'start', '', url],
      unrefCalled: true,
    });

    const failRes = await openBrowser(url, {
      platform: 'linux',
      spawnFn: (() => {
        throw new Error('spawn failed');
      }) as never,
    });
    expect(failRes).toEqual({ mode: 'none' });
  });

  it('`export --detail conversation` omits tool calls and validates invalid detail values', async () => {
    const tmpDir = await makeTempDir('ah-cli-detail-export-');
    const exportRoot = path.join(tmpDir, 'exports');
    const configPath = path.join(tmpDir, 'config.json');

    const registry = new PluginRegistry();
    registry.register({
      id: 'detail-agent',
      displayName: 'Detail Agent',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (id) => ({
        meta: {
          agent: 'detail-agent',
          sessionId: id,
          cwd: '/workspace/detail-test',
          sourcePath: '/tmp/detail.json',
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'u1', kind: 'user', text: 'Check service logs' },
          {
            id: 'c1',
            parentId: 'u1',
            kind: 'call',
            toolRaw: 'exec_command',
            shell: 'cat service.log',
            callId: 'c1',
            result: Array.from({ length: 40 }, (_, i) => `DETAIL_LOG_${i + 1}`).join('\n'),
          },
          { id: 'a1', parentId: 'c1', kind: 'assistant', text: 'Service is healthy.' },
        ],
      }),
    });

    const { out: exportOut } = await runCli(
      ['export', 'detail-agent:s1', '--out', exportRoot, '--detail', 'conversation', '--json'],
      { configPath, registry },
    );
    const exportResult = JSON.parse(exportOut) as { mainMdPath: string };
    const mainMd = await readFile(exportResult.mainMdPath, 'utf8');
    expect(mainMd).toContain('Service is healthy.');
    expect(mainMd).not.toContain('cat service.log');
    expect(mainMd).not.toContain('DETAIL_LOG_1');

    await expect(
      runCli(['export', 'detail-agent:s1', '--detail', 'bogus'], { configPath, registry }),
    ).rejects.toMatchObject({ exitCode: 1 });
  });

  it('`config --detail clean` updates detail, profile, rawOutputs, and persists across reads', async () => {
    const tmpDir = await makeTempDir('ah-cli-detail-cfg-');
    const configPath = path.join(tmpDir, 'config.json');

    const { out: cfgOut } = await runCli(['config', '--detail', 'clean', '--json'], { configPath });
    const cfgParsed = JSON.parse(cfgOut) as {
      config: {
        export: {
          detail: string;
          profile: ReturnType<typeof getExportPreset>;
          rawOutputs: boolean;
        };
      };
    };
    expect(cfgParsed.config.export.detail).toBe('clean');
    expect(cfgParsed.config.export.profile).toEqual(getExportPreset('clean'));
    expect(cfgParsed.config.export.rawOutputs).toBe(false);

    const { out: humanCfgOut } = await runCli(['config'], { configPath });
    expect(humanCfgOut).toContain('Export detail:    clean');

    const { out: fullCfgOut } = await runCli(['config', '--detail', 'full', '--json'], {
      configPath,
    });
    const fullCfgParsed = JSON.parse(fullCfgOut) as typeof cfgParsed;
    expect(fullCfgParsed.config.export.detail).toBe('full');
    expect(fullCfgParsed.config.export.rawOutputs).toBe(true);

    const { out: customCfgOut } = await runCli(['config', '--raw-outputs', 'false', '--json'], {
      configPath,
    });
    const customCfgParsed = JSON.parse(customCfgOut) as typeof cfgParsed;
    expect(customCfgParsed.config.export.detail).toBe('custom');
    expect(customCfgParsed.config.export.profile.preset).toBe('custom');
    expect(customCfgParsed.config.export.profile.toolOutputs).toBe('compressed');
    expect(customCfgParsed.config.export.rawOutputs).toBe(false);

    await expect(runCli(['config', '--detail', 'bogus'], { configPath })).rejects.toMatchObject({
      exitCode: 1,
    });
  }, 25_000);

  it('supports `bind`, `bindings --json`, and `unbind` using isolated stateDbPath', async () => {
    const tmpDir = await makeTempDir('ah-cli-bind-');
    const stateDbPath = path.join(tmpDir, 'state.sqlite');

    const { out: bindOut } = await runCli(['bind', 'codex:s1', 'claude:c1'], { stateDbPath });
    expect(bindOut).toContain('codex:s1');
    expect(bindOut).toContain('claude:c1');

    // Cross-agent 1-to-1 replacement for claude, plus a distinct binding for dsh
    await runCli(['bind', 'codex:s1', 'dsh:d1'], { stateDbPath });
    await runCli(['bind', 'codex:s1', 'claude:c2'], { stateDbPath });

    const { out: listOut } = await runCli(
      ['bindings', '--agent', 'codex', '--session', 's1', '--json'],
      { stateDbPath },
    );
    const bindings = JSON.parse(listOut) as Array<{
      agentA: string;
      sessionA: string;
      agentB: string;
      sessionB: string;
    }>;
    expect(bindings).toHaveLength(2);
    const partners = bindings.map((b) =>
      b.agentA === 'codex' ? `${b.agentB}:${b.sessionB}` : `${b.agentA}:${b.sessionA}`,
    );
    expect(partners.sort()).toEqual(['claude:c2', 'dsh:d1']);

    await runCli(['unbind', 'codex:s1', '--target-agent', 'claude'], { stateDbPath });
    const { out: afterUnbindOne } = await runCli(['bindings', '--json'], { stateDbPath });
    expect(JSON.parse(afterUnbindOne)).toHaveLength(1);

    await runCli(['unbind', 'codex:s1'], { stateDbPath });
    const { out: afterUnbindAll } = await runCli(['bindings', '--json'], { stateDbPath });
    expect(JSON.parse(afterUnbindAll)).toEqual([]);

    await expect(runCli(['bind', 'codex:s1', 'codex:s1'], { stateDbPath })).rejects.toMatchObject({
      exitCode: 1,
    });
  });

  it('`export --to`, `--incremental`, `--since-turn`, and `--full` support incremental handoffs', async () => {
    const tmpDir = await makeTempDir('ah-cli-incr-export-');
    const exportRoot = path.join(tmpDir, 'exports');
    const configPath = path.join(tmpDir, 'config.json');
    const stateDbPath = path.join(tmpDir, 'state.sqlite');

    const registry = new PluginRegistry();
    registry.register({
      id: 'codex',
      displayName: 'Codex',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (id) => ({
        meta: {
          agent: 'codex',
          sessionId: id,
          cwd: '/workspace/cli-incr',
          sourcePath: `/tmp/nonexistent-cli-${id}.jsonl`,
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'u1', kind: 'user', text: 'Shared initial requirement across sessions' },
          { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'Initial plan agreed.' },
          { id: 'u2', parentId: 'a1', kind: 'user', text: 'Follow-up work in codex' },
          { id: 'a2', parentId: 'u2', kind: 'assistant', text: 'Follow-up complete.' },
        ],
      }),
    });
    registry.register({
      id: 'claude',
      displayName: 'Claude',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (id) => ({
        meta: {
          agent: 'claude',
          sessionId: id,
          cwd: '/workspace/cli-incr',
          sourcePath: `/tmp/nonexistent-cli-claude-${id}.jsonl`,
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'cu1', kind: 'user', text: 'Shared initial requirement across sessions' },
          { id: 'ca1', parentId: 'cu1', kind: 'assistant', text: 'Initial plan agreed.' },
        ],
      }),
    });

    // 1. --incremental without binding errors with exitCode 1
    await expect(
      runCli(['export', 'codex:s1', '--incremental', '--out', exportRoot], {
        configPath,
        registry,
        stateDbPath,
      }),
    ).rejects.toMatchObject({ exitCode: 1 });

    // 2. --to codex -> claude exports incrementally (skipping turn 1)
    const { out: toOut } = await runCli(
      ['export', 'codex:s1', '--to', 'claude:c1', '--out', exportRoot, '--json'],
      { configPath, registry, stateDbPath },
    );
    const toRes = JSON.parse(toOut) as {
      mode: string;
      sinceTurn: number;
      mainMdPath: string;
      handoffId: string;
    };
    expect(toRes.mode).toBe('incremental');
    expect(toRes.sinceTurn).toBe(2);
    expect(toRes.handoffId).toMatch(/^hf_/);
    const toMain = await readFile(toRes.mainMdPath, 'utf8');
    expect(toMain).toContain('Follow-up work in codex');
    expect(toMain).not.toContain('Shared initial requirement across sessions');

    // 3. Bind and use --incremental without --to
    await runCli(['bind', 'codex:s1', 'claude:c1'], { stateDbPath });
    const { out: boundOut } = await runCli(
      ['export', 'codex:s1', '--incremental', '--out', exportRoot, '--json'],
      { configPath, registry, stateDbPath },
    );
    const boundRes = JSON.parse(boundOut) as { mode: string; sinceTurn: number };
    expect(boundRes.mode).toBe('incremental');
    expect(boundRes.sinceTurn).toBe(2);

    // 4. --since-turn manual override
    const { out: sinceOut } = await runCli(
      ['export', 'codex:s1', '--since-turn', '2', '--out', exportRoot, '--json'],
      { configPath, registry, stateDbPath },
    );
    const sinceRes = JSON.parse(sinceOut) as { mode: string; sinceTurn: number };
    expect(sinceRes.mode).toBe('incremental');
    expect(sinceRes.sinceTurn).toBe(2);

    // 5. --full forces full export even with --to
    const { out: fullOut } = await runCli(
      ['export', 'codex:s1', '--to', 'claude:c1', '--full', '--out', exportRoot, '--json'],
      { configPath, registry, stateDbPath },
    );
    const fullRes = JSON.parse(fullOut) as { mode: string; sinceTurn: number; mainMdPath: string };
    expect(fullRes.mode).toBe('full');
    expect(fullRes.sinceTurn).toBe(1);
    const fullMain = await readFile(fullRes.mainMdPath, 'utf8');
    expect(fullMain).toContain('Shared initial requirement across sessions');
  });
});
