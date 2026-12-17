import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRtkCompressor,
  getExportPreset,
  PluginRegistry,
  type AgentPlugin,
  type OutputCompressor,
  type ProjectInfo,
  type RawSessionGraph,
  type SessionSummary,
} from '@agent-handoff/core';
import { compressedOutputKey, SessionCache } from '@agent-handoff/server';

function makeTestPlugin(opts?: {
  sessions?: SessionSummary[];
  projects?: ProjectInfo[];
  listSessionsDelayMs?: number;
  failSessionsOnce?: boolean;
  failProjectsOnce?: boolean;
}): {
  plugin: AgentPlugin;
  counts: { listSessions: number; listProjects: number; parseSession: number };
} {
  const counts = { listSessions: 0, listProjects: 0, parseSession: 0 };
  let failSessions = Boolean(opts?.failSessionsOnce);
  let failProjects = Boolean(opts?.failProjectsOnce);

  const defaultSessions: SessionSummary[] = opts?.sessions ?? [
    {
      id: 's1',
      agent: 'codex',
      title: 'Auth refactor',
      cwd: 'C:\\Users\\Alice\\Repo\\',
      projectId: 'p1',
      projectName: 'CorePlatform',
      updatedAt: '2026-12-07T10:00:00Z',
      sourcePath: '/tmp/s1.jsonl',
    },
    {
      id: 's2',
      agent: 'codex',
      title: 'UI polish',
      cwd: '/workspace/web',
      projectId: 'p2',
      projectName: 'WebConsole',
      updatedAt: '2026-12-07T09:00:00Z',
      sourcePath: '/tmp/s2.jsonl',
    },
  ];

  const defaultProjects: ProjectInfo[] = opts?.projects ?? [
    { id: 'p1', agent: 'codex', name: 'CorePlatform', order: 1 },
    { id: 'p2', agent: 'codex', name: 'WebConsole', order: 2 },
  ];

  const plugin: AgentPlugin = {
    id: 'codex',
    displayName: 'Codex',
    version: '1.0.0',
    detect: async () => true,
    listSessions: async () => {
      counts.listSessions++;
      if (opts?.listSessionsDelayMs) {
        await new Promise((r) => setTimeout(r, opts.listSessionsDelayMs));
      }
      if (failSessions) {
        failSessions = false;
        throw new Error('Temporary listSessions failure');
      }
      return defaultSessions;
    },
    listProjects: async () => {
      counts.listProjects++;
      if (failProjects) {
        failProjects = false;
        throw new Error('Temporary listProjects failure');
      }
      return defaultProjects;
    },
    parseSession: async (sessionId: string): Promise<RawSessionGraph> => {
      counts.parseSession++;
      return {
        meta: {
          agent: 'codex',
          sessionId,
          title: 'Parsed',
          cwd: '/workspace/web',
          sourcePath: `/tmp/${sessionId}.jsonl`,
          parserVersion: '1.0.0',
        },
        nodes: [{ id: 'u1', kind: 'user', text: 'hello' }],
      };
    },
  };

  return { plugin, counts };
}

describe('SessionCache list caching', () => {
  it('deduplicates concurrent listSessions & listProjects loads and filters in-memory', async () => {
    const { plugin, counts } = makeTestPlugin({ listSessionsDelayMs: 15 });
    const registry = new PluginRegistry();
    registry.register(plugin);

    const otherPlugin: AgentPlugin = {
      id: 'dsh',
      displayName: 'DSH',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [
        {
          id: 'd1',
          agent: 'dsh',
          title: 'Deploy pipeline',
          cwd: 'c:/users/alice/repo',
          projectId: 'pd',
          projectName: 'InfraOps',
          updatedAt: '2026-12-07T11:00:00Z',
          sourcePath: '/tmp/d1.jsonl',
        },
      ],
      listProjects: async () => [{ id: 'pd', agent: 'dsh', name: 'InfraOps', order: 0 }],
      parseSession: async (id) => ({
        meta: {
          agent: 'dsh',
          sessionId: id,
          cwd: '/tmp',
          sourcePath: '/tmp/d1.jsonl',
          parserVersion: '1.0.0',
        },
        nodes: [],
      }),
    };
    registry.register(otherPlugin);

    const cache = new SessionCache(registry);

    // Concurrent calls share a single underlying scan
    const [all, codexOnly, limited] = await Promise.all([
      cache.listSessions(),
      cache.listSessions({ agent: 'codex' }),
      cache.listSessions({ limit: 1 }),
    ]);

    expect(counts.listSessions).toBe(1);
    expect(all.map((s) => s.id)).toEqual(['d1', 's1', 's2']);
    expect(codexOnly.map((s) => s.id)).toEqual(['s1', 's2']);
    expect(limited.map((s) => s.id)).toEqual(['d1']);

    // Query matches projectName as well as title/id/cwd/agent
    const byProjectName = await cache.listSessions({ query: 'coreplatform' });
    expect(byProjectName.map((s) => s.id)).toEqual(['s1']);

    // CWD normalization (slashes & trailing slash; case-insensitive on Windows)
    const cwdTarget = process.platform === 'win32' ? 'c:/users/alice/repo' : 'C:/Users/Alice/Repo';
    const byCwd = await cache.listSessions({ cwd: cwdTarget });
    expect(byCwd.map((s) => s.id)).toContain('s1');
    if (process.platform === 'win32') {
      expect(byCwd.map((s) => s.id)).toEqual(['d1', 's1']);
    }

    expect(counts.listSessions).toBe(1);

    // Concurrent project loads share a single scan
    const [allProjects, dshProjects] = await Promise.all([
      cache.listProjects(),
      cache.listProjects({ agent: 'dsh' }),
    ]);
    expect(counts.listProjects).toBe(1);
    expect(allProjects.map((p) => p.id)).toEqual(['pd', 'p1', 'p2']);
    expect(dshProjects.map((p) => p.id)).toEqual(['pd']);
  });

  it('refresh: true clears cachedSessions, cachedProjects, and parsed detail entries', async () => {
    const { plugin, counts } = makeTestPlugin();
    const registry = new PluginRegistry();
    registry.register(plugin);

    const cache = new SessionCache(registry);

    await cache.listSessions();
    await cache.listProjects();
    await cache.getSession('codex', 's1');
    expect(counts).toEqual({ listSessions: 1, listProjects: 1, parseSession: 1 });

    // Cached reads don't touch plugin
    await cache.listSessions();
    await cache.listProjects();
    await cache.getSession('codex', 's1');
    expect(counts).toEqual({ listSessions: 1, listProjects: 1, parseSession: 1 });

    // refresh: true clears all three caches
    await cache.listSessions({ refresh: true });
    expect(counts.listSessions).toBe(2);

    await cache.getSession('codex', 's1');
    expect(counts.parseSession).toBe(2);

    await cache.listProjects();
    expect(counts.listProjects).toBe(2);
  });

  it('warmUp triggers background load and swallows errors silently, and failed loads can retry', async () => {
    const { plugin, counts } = makeTestPlugin({ failSessionsOnce: true, failProjectsOnce: true });
    const registry = new PluginRegistry();
    // Spy on registry methods directly to test error recovery
    const listAllSessionsSpy = vi
      .spyOn(registry, 'listAllSessions')
      .mockRejectedValueOnce(new Error('boom sessions'))
      .mockResolvedValueOnce([]);
    const listAllProjectsSpy = vi
      .spyOn(registry, 'listAllProjects')
      .mockRejectedValueOnce(new Error('boom projects'))
      .mockResolvedValueOnce([]);
    registry.register(plugin);

    const cache = new SessionCache(registry);

    // Should not throw or produce unhandled rejection
    cache.warmUp();
    await new Promise((r) => setTimeout(r, 20));

    expect(listAllSessionsSpy).toHaveBeenCalledTimes(1);
    expect(listAllProjectsSpy).toHaveBeenCalledTimes(1);

    // Subsequent calls retry cleanly after failure
    await expect(cache.listSessions()).resolves.toEqual([]);
    await expect(cache.listProjects()).resolves.toEqual([]);
    expect(listAllSessionsSpy).toHaveBeenCalledTimes(2);
    expect(listAllProjectsSpy).toHaveBeenCalledTimes(2);
    expect(counts.listSessions).toBe(0);
  });

  it('computes compressedOutputKey, caches compressedOutputs across tree, and clears only rendered caches on setCompressor', async () => {
    expect(compressedOutputKey([], 'call-1')).toBe('call-1');
    expect(compressedOutputKey(['sub-a'], 'call-1')).toBe('sub-a::call-1');
    expect(compressedOutputKey(['sub-a', 'sub-b'], 'call-2')).toBe('sub-a/sub-b::call-2');

    let parseCount = 0;
    const registry = new PluginRegistry();
    registry.register({
      id: 'codex',
      displayName: 'Codex',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (sessionId: string): Promise<RawSessionGraph> => {
        parseCount++;
        return {
          meta: {
            agent: 'codex',
            sessionId,
            title: 'Tree compression',
            cwd: '/workspace/demo',
            sourcePath: '/tmp/nonexistent-virtual.jsonl',
            parserVersion: '1.0.0',
          },
          nodes: [
            { id: 'u0', kind: 'user', text: 'Pre-compaction prompt' },
            {
              id: 'c0',
              parentId: 'u0',
              kind: 'call',
              toolRaw: 'exec_command',
              shell: 'echo pre',
              callId: 'c0',
              result: Array.from({ length: 40 }, (_, i) => `pre line ${i + 1}`).join('\n'),
            },
            { id: 'cmp', parentId: 'c0', kind: 'compact', compactSummary: 'Compacted' },
            { id: 'u1', parentId: 'cmp', kind: 'user', text: 'Main prompt' },
            {
              id: 'c1',
              parentId: 'u1',
              kind: 'call',
              toolRaw: 'exec_command',
              shell: 'echo main',
              callId: 'c1',
              result: Array.from({ length: 40 }, (_, i) => `main line ${i + 1}`).join('\n'),
            },
            {
              id: 'b1',
              parentId: 'u1',
              kind: 'call',
              toolRaw: 'exec_command',
              shell: 'echo branch',
              callId: 'b1',
              result: 'branch output',
            },
            {
              id: 'a1',
              parentId: 'c1',
              kind: 'assistant',
              text: 'Done',
            },
          ],
          subagents: [
            {
              id: 'sub-1',
              graph: {
                meta: {
                  agent: 'codex',
                  sessionId: 'sub-1',
                  cwd: '/workspace/demo',
                  sourcePath: '/tmp/nonexistent-virtual-sub.jsonl',
                  parserVersion: '1.0.0',
                },
                nodes: [
                  {
                    id: 'sc1',
                    kind: 'call',
                    toolRaw: 'exec_command',
                    shell: 'echo sub',
                    callId: 'sc1',
                    result: Array.from({ length: 40 }, (_, i) => `sub line ${i + 1}`).join('\n'),
                  },
                ],
              },
            },
          ],
        };
      },
    });

    const firstCompressor: OutputCompressor = {
      name: 'first-engine',
      compress: ({ output }) => ({
        text: `FIRST:${output.split('\n')[0]}`,
        compressed: true,
        originalLines: output.split('\n').length,
        keptLines: 1,
      }),
    };

    const secondCompressor: OutputCompressor = {
      name: 'second-engine',
      compress: ({ output }) => ({
        text: `SECOND:${output.split('\n')[0]}`,
        compressed: true,
        originalLines: output.split('\n').length,
        keptLines: 1,
      }),
    };

    const cache = new SessionCache(registry, { compressor: firstCompressor });
    const rendered1 = await cache.getRendered('codex', 's1');
    expect(parseCount).toBe(1);
    expect(rendered1.compressedOutputs['call-1']).toMatchObject({
      text: 'FIRST:pre line 1',
      compressed: true,
      originalLines: 40,
      keptLines: 1,
      engine: 'first-engine',
    });
    expect(rendered1.compressedOutputs['call-2']).toMatchObject({
      text: 'FIRST:main line 1',
      engine: 'first-engine',
    });
    expect(rendered1.compressedOutputs['call-3']).toMatchObject({
      text: 'FIRST:branch output',
      engine: 'first-engine',
    });
    expect(rendered1.compressedOutputs['sub-1::call-1']).toMatchObject({
      text: 'FIRST:sub line 1',
      engine: 'first-engine',
    });

    const directOutputs = await cache.getCompressedOutputs('codex', 's1');
    expect(directOutputs).toEqual(rendered1.compressedOutputs);
    expect(parseCount).toBe(1);

    cache.setCompressor(secondCompressor);
    const rendered2 = await cache.getRendered('codex', 's1');
    // Parsed session is kept; only rendered + compressedOutputs are recomputed
    expect(parseCount).toBe(1);
    expect(rendered2.compressedOutputs['call-2']).toMatchObject({
      text: 'SECOND:main line 1',
      engine: 'second-engine',
    });
    expect(rendered2.compressedOutputs['sub-1::call-1']).toMatchObject({
      text: 'SECOND:sub line 1',
      engine: 'second-engine',
    });
  });

  it('prevents in-flight getRendered/getCompressedOutputs started before setCompressor from poisoning cache and falls back empty anchorId to item.id', async () => {
    const tempDirs: string[] = [];
    const makeMockRtk = async (): Promise<string> => {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'ah-cache-rtk-'));
      tempDirs.push(dir);
      const jsPath = path.join(dir, 'mock-rtk.cjs');
      await writeFile(
        jsPath,
        `let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>process.stdout.write('[rtk-log] ok'));`,
        'utf8',
      );
      if (process.platform === 'win32') {
        const cmdPath = path.join(dir, 'mock-rtk.cmd');
        await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`, 'utf8');
        return cmdPath;
      }
      const shPath = path.join(dir, 'mock-rtk');
      await writeFile(shPath, `#!/usr/bin/env node\nrequire(${JSON.stringify(jsPath)});\n`, 'utf8');
      await chmod(shPath, 0o755);
      return shPath;
    };

    try {
      const registry = new PluginRegistry();
      registry.register({
        id: 'codex',
        displayName: 'Codex',
        version: '1.0.0',
        detect: async () => true,
        listSessions: async () => [],
        listProjects: async () => [],
        parseSession: async (sessionId: string): Promise<RawSessionGraph> => ({
          meta: {
            agent: 'codex',
            sessionId,
            title: 'Race & anchor test',
            cwd: '/workspace/demo',
            sourcePath: '/tmp/nonexistent-race.jsonl',
            parserVersion: '1.0.0',
          },
          nodes: [
            { id: 'u1', kind: 'user', text: 'Run command' },
            {
              id: 'c1',
              parentId: 'u1',
              kind: 'call',
              toolRaw: 'exec_command',
              shell: 'cat big.log',
              callId: 'c1',
              result: Array.from({ length: 35 }, (_, i) => `log line ${i + 1}`).join('\n'),
            },
            {
              id: 'r-hash',
              parentId: 'c1',
              kind: 'result',
              toolRaw: 'exec_command',
              text: Array.from({ length: 35 }, (_, i) => `res line ${i + 1}`).join('\n'),
            },
          ],
        }),
      });

      let releaseSlow!: () => void;
      const slowStarted = new Promise<void>((resolve) => {
        // resolved inside slowCompressor
        void resolve;
      });
      void slowStarted;
      let signalSlowStarted!: () => void;
      const slowStartedPromise = new Promise<void>((resolve) => {
        signalSlowStarted = resolve;
      });
      const slowGate = new Promise<void>((resolve) => {
        releaseSlow = resolve;
      });

      const slowCompressor: OutputCompressor = {
        name: 'slow-stale',
        compress: async ({ output }) => {
          signalSlowStarted();
          await slowGate;
          return {
            text: `STALE:${output.split('\n')[0]}`,
            compressed: true,
            originalLines: output.split('\n').length,
            keptLines: 1,
          };
        },
      };

      const freshCompressor: OutputCompressor = {
        name: 'fresh-engine',
        compress: ({ output }) => ({
          text: `FRESH:${output.split('\n')[0]}`,
          compressed: true,
          originalLines: output.split('\n').length,
          keptLines: 1,
        }),
      };

      const cache = new SessionCache(registry, { compressor: slowCompressor });

      // Start in-flight getRendered with slowCompressor
      const inFlightRendered = cache.getRendered('codex', 's-race');
      await slowStartedPromise;

      // Switch compressor while slowCompressor is in flight
      cache.setCompressor(freshCompressor);
      releaseSlow();
      await inFlightRendered;

      // Next getRendered MUST NOT see stale output from slowCompressor (neither bundle nor compressedOutputs)
      const afterSwitch = await cache.getRendered('codex', 's-race');
      expect(afterSwitch.bundle.mainMd).toContain('FRESH:log line 1');
      expect(afterSwitch.bundle.mainMd).not.toContain('STALE:log line 1');
      expect(afterSwitch.compressedOutputs['call-1']?.text).toBe('FRESH:log line 1');
      expect(afterSwitch.compressedOutputs['call-1']?.engine).toBe('fresh-engine');

      // Test empty/hash anchorId fallback to item.id via normalized session mutation
      const session = await cache.getSession('codex', 's-race');
      session.mainChain[1].anchorId = '';
      session.mainChain[2].anchorId = '#';
      cache.setCompressor(freshCompressor);
      const outputsWithEmptyAnchors = await cache.getCompressedOutputs('codex', 's-race');
      expect(outputsWithEmptyAnchors['c1']?.text).toBe('FRESH:log line 1');
      expect(outputsWithEmptyAnchors['r-hash']?.text).toBe('FRESH:res line 1');

      // Unavailable rtk-log reports engine: 'builtin' on fallback; available rtk reports 'rtk-log'
      cache.setCompressor(
        createRtkCompressor({ mode: 'rtk-log', rtkPath: 'nonexistent-rtk-bin-xyz' }),
      );
      const fallbackOutputs = await cache.getCompressedOutputs('codex', 's-race');
      expect(fallbackOutputs['c1']?.engine).toBe('builtin');

      const mockRtkBin = await makeMockRtk();
      cache.setCompressor(createRtkCompressor({ mode: 'rtk-log', rtkPath: mockRtkBin }));
      const rtkOutputs = await cache.getCompressedOutputs('codex', 's-race');
      expect(rtkOutputs['c1']?.engine).toBe('rtk-log');
    } finally {
      await Promise.all(tempDirs.map((d) => rm(d, { recursive: true, force: true })));
    }
  });

  it('getRendered caches separate bundles per export detail profile and clears all profile entries on setCompressor', async () => {
    let parseCount = 0;
    const registry = new PluginRegistry();
    registry.register({
      id: 'codex',
      displayName: 'Codex',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (sessionId: string): Promise<RawSessionGraph> => {
        parseCount++;
        return {
          meta: {
            agent: 'codex',
            sessionId,
            title: 'Profile cache test',
            cwd: '/workspace/demo',
            sourcePath: '/tmp/nonexistent-profile-cache.jsonl',
            parserVersion: '1.0.0',
          },
          nodes: [
            { id: 'u1', kind: 'user', text: 'Inspect logs' },
            {
              id: 'a-think',
              parentId: 'u1',
              kind: 'assistant',
              thinking: 'SECRET_THINKING_STEP',
              text: 'Checking log file now.',
            },
            {
              id: 'c1',
              parentId: 'a-think',
              kind: 'call',
              toolRaw: 'exec_command',
              shell: 'cat big.log',
              callId: 'c1',
              result: Array.from({ length: 40 }, (_, i) => `PROF_LINE_${i + 1}`).join('\n'),
            },
            { id: 'a2', parentId: 'c1', kind: 'assistant', text: 'Final answer.' },
          ],
        };
      },
    });

    const firstCompressor: OutputCompressor = {
      name: 'first-comp',
      compress: ({ output }) => ({
        text: `FIRST:${output.split('\n')[0]}`,
        compressed: true,
        originalLines: output.split('\n').length,
        keptLines: 1,
      }),
    };
    const secondCompressor: OutputCompressor = {
      name: 'second-comp',
      compress: ({ output }) => ({
        text: `SECOND:${output.split('\n')[0]}`,
        compressed: true,
        originalLines: output.split('\n').length,
        keptLines: 1,
      }),
    };

    const cache = new SessionCache(registry, { compressor: firstCompressor });

    const convRes1 = await cache.getRendered('codex', 's-prof', {
      exportProfile: getExportPreset('conversation'),
    });
    expect(parseCount).toBe(1);
    expect(convRes1.bundle.mainMd).toContain('Final answer.');
    expect(convRes1.bundle.mainMd).not.toContain('cat big.log');
    expect(convRes1.bundle.mainMd).not.toContain('PROF_LINE_20');
    expect(convRes1.bundle.mainMd).not.toContain('SECRET_THINKING_STEP');

    const fullRes1 = await cache.getRendered('codex', 's-prof', {
      exportProfile: getExportPreset('full'),
    });
    expect(parseCount).toBe(1);
    expect(fullRes1.bundle.mainMd).toContain('PROF_LINE_20');
    expect(fullRes1.bundle.mainMd).toContain('SECRET_THINKING_STEP');

    const cleanRes1 = await cache.getRendered('codex', 's-prof', {
      exportProfile: getExportPreset('clean'),
    });
    expect(cleanRes1.bundle.mainMd).toContain('FIRST:PROF_LINE_1');

    // Separate profile entries do not clobber each other
    const convRes2 = await cache.getRendered('codex', 's-prof', {
      exportProfile: getExportPreset('conversation'),
    });
    const fullRes2 = await cache.getRendered('codex', 's-prof', {
      exportProfile: getExportPreset('full'),
    });
    expect(convRes2.bundle).toBe(convRes1.bundle);
    expect(fullRes2.bundle).toBe(fullRes1.bundle);
    expect(parseCount).toBe(1);

    // setCompressor() clears all profile entries
    cache.setCompressor(secondCompressor);
    const convAfter = await cache.getRendered('codex', 's-prof', {
      exportProfile: getExportPreset('conversation'),
    });
    const fullAfter = await cache.getRendered('codex', 's-prof', {
      exportProfile: getExportPreset('full'),
    });
    const cleanAfter = await cache.getRendered('codex', 's-prof', {
      exportProfile: getExportPreset('clean'),
    });
    expect(parseCount).toBe(1);
    expect(convAfter.bundle).not.toBe(convRes1.bundle);
    expect(fullAfter.bundle).not.toBe(fullRes1.bundle);
    expect(cleanAfter.bundle.mainMd).toContain('SECOND:PROF_LINE_1');
  });
});
