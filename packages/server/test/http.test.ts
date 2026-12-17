import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  getExportPreset,
  HandoffStateStore,
  loadConfig,
  PluginRegistry,
  type AgentPlugin,
  type ExportProfile,
  type HandoffConfig,
  type ProjectInfo,
  type RawSessionGraph,
  type SessionSummary,
} from '@agent-handoff/core';
import { createHttpApp, startHttpServer, type CompressedOutputEntry } from '@agent-handoff/server';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agent-handoff-http-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function createFixtureRegistry(): {
  registry: PluginRegistry;
  parseCounts: Record<string, number>;
} {
  const registry = new PluginRegistry();
  const parseCounts: Record<string, number> = {};

  const codexPlugin: AgentPlugin = {
    id: 'codex',
    displayName: 'Codex CLI',
    version: '1.0.0',
    detect: async () => true,
    listSessions: async (): Promise<SessionSummary[]> => [
      {
        id: 'codex-s1',
        agent: 'codex',
        title: 'Refactor auth middleware',
        cwd: '/workspace/alpha',
        sourcePath: '/tmp/codex-s1.jsonl',
        updatedAt: '2026-01-02T10:00:00.000Z',
      },
      {
        id: 'codex-s2',
        agent: 'codex',
        title: 'Fix CSS layout',
        cwd: '/workspace/beta',
        sourcePath: '/tmp/codex-s2.jsonl',
        updatedAt: '2026-01-01T10:00:00.000Z',
      },
    ],
    listProjects: async (): Promise<ProjectInfo[]> => [
      { id: 'proj-alpha', agent: 'codex', name: 'Alpha', order: 0 },
      { id: 'proj-beta', agent: 'codex', name: 'Beta', order: 2 },
    ],
    parseSession: async (sessionId: string): Promise<RawSessionGraph> => {
      parseCounts[sessionId] = (parseCounts[sessionId] ?? 0) + 1;
      if (sessionId !== 'codex-s1' && sessionId !== 'codex-s2') {
        throw new Error(`Codex session "${sessionId}" not found`);
      }
      return {
        meta: {
          agent: 'codex',
          sessionId,
          title: sessionId === 'codex-s1' ? 'Refactor auth middleware' : 'Fix CSS layout',
          cwd: sessionId === 'codex-s1' ? '/workspace/alpha' : '/workspace/beta',
          sourcePath: `/tmp/${sessionId}.jsonl`,
          parserVersion: '1.0.0',
        },
        nodes: [
          {
            id: 'u1',
            kind: 'user',
            time: '2026-01-02T10:00:00.000Z',
            text: `Please handle ${sessionId}`,
          },
          {
            id: 'c1',
            parentId: 'u1',
            kind: 'call',
            toolRaw: 'exec_command',
            shell: 'pnpm test',
            callId: 'call-1',
            result: 'All tests passed',
          },
          {
            id: 'a1',
            parentId: 'c1',
            kind: 'assistant',
            text: 'Completed the task.',
          },
        ],
      };
    },
  };

  const dshPlugin: AgentPlugin = {
    id: 'dsh',
    displayName: 'DSH Agent',
    version: '1.0.0',
    detect: async () => true,
    listSessions: async (): Promise<SessionSummary[]> => [
      {
        id: 'dsh-s1',
        agent: 'dsh',
        title: 'Auth database migration',
        cwd: '/workspace/alpha',
        sourcePath: '/tmp/dsh-s1.jsonl',
        updatedAt: '2026-01-03T10:00:00.000Z',
      },
    ],
    listProjects: async (): Promise<ProjectInfo[]> => [
      { id: 'proj-dsh', agent: 'dsh', name: 'DSH Alpha', order: 1 },
    ],
    parseSession: async (sessionId: string): Promise<RawSessionGraph> => {
      parseCounts[sessionId] = (parseCounts[sessionId] ?? 0) + 1;
      throw new Error(`DSH session "${sessionId}" not found`);
    },
  };

  registry.register(codexPlugin);
  registry.register(dshPlugin);
  // Trigger a loadError to verify /api/plugins surfaces loadErrors too
  registry.register({ id: '' } as unknown as AgentPlugin, 'broken-plugin.mjs');

  return { registry, parseCounts };
}

describe('HTTP API & security middleware', () => {
  it('rejects /api/sessions without token (401), with wrong token (401), and rejects Host: evil.com (403)', async () => {
    const { registry } = createFixtureRegistry();
    const app = createHttpApp({ registry, token: 'secret-token-123' });

    // Missing token -> 401
    const noAuth = await app.request('http://127.0.0.1:4000/api/sessions');
    expect(noAuth.status).toBe(401);

    // Wrong token -> 401
    const wrongAuth = await app.request('http://127.0.0.1:4000/api/sessions', {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(wrongAuth.status).toBe(401);

    // Wrong length token -> 401 (no RangeError from timingSafeEqual)
    const shortAuth = await app.request('http://127.0.0.1:4000/api/sessions', {
      headers: { 'X-Handoff-Token': 'x' },
    });
    expect(shortAuth.status).toBe(401);

    // Evil Host header -> 403 (even with valid token)
    const evilHost = await app.request('http://127.0.0.1:4000/api/sessions', {
      headers: {
        Host: 'evil.com',
        Authorization: 'Bearer secret-token-123',
      },
    });
    expect(evilHost.status).toBe(403);

    // Allowed hosts & token transports
    const byBearer = await app.request('http://localhost:4000/api/health', {
      headers: { Host: 'localhost:4000', Authorization: 'Bearer secret-token-123' },
    });
    expect(byBearer.status).toBe(200);
    expect(await byBearer.json()).toEqual({ ok: true });

    const byHeader = await app.request('http://[::1]:4000/api/health', {
      headers: { Host: '[::1]:4000', 'X-Handoff-Token': 'secret-token-123' },
    });
    expect(byHeader.status).toBe(200);

    const byQuery = await app.request(
      'http://127.0.0.1:4000/api/health?token=secret-token-123',
      { headers: { Host: '127.0.0.1:4000' } },
    );
    expect(byQuery.status).toBe(200);
  });

  it('serves staticDir index.html and assets without auth and blocks path traversal', async () => {
    const { registry } = createFixtureRegistry();
    const staticDir = await makeTempDir('agent-handoff-static-');
    const outsideDir = await makeTempDir('agent-handoff-outside-');
    await writeFile(path.join(staticDir, 'index.html'), '<html><body>UI</body></html>', 'utf8');
    await mkdir(path.join(staticDir, 'assets'), { recursive: true });
    await writeFile(path.join(staticDir, 'assets', 'app.js'), 'console.log("ok");', 'utf8');
    await writeFile(path.join(outsideDir, 'secret.txt'), 'TOP_SECRET', 'utf8');

    const app = createHttpApp({
      registry,
      token: 'secret-token-123',
      staticDir,
    });

    const indexRes = await app.request('http://127.0.0.1:4000/?token=secret-token-123', {
      headers: { Host: '127.0.0.1:4000' },
    });
    expect(indexRes.status).toBe(200);
    expect(await indexRes.text()).toContain('UI');

    const assetRes = await app.request('http://127.0.0.1:4000/assets/app.js', {
      headers: { Host: '127.0.0.1:4000' },
    });
    expect(assetRes.status).toBe(200);
    expect(await assetRes.text()).toContain('console.log');

    const traversalRes = await app.request(
      `http://127.0.0.1:4000/..%2f${path.basename(outsideDir)}%2fsecret.txt`,
      { headers: { Host: '127.0.0.1:4000' } },
    );
    expect([403, 404]).toContain(traversalRes.status);
    expect(await traversalRes.text()).not.toContain('TOP_SECRET');
  });

  it('GET /api/sessions filters by agent, cwd, q, and limit', async () => {
    const { registry } = createFixtureRegistry();
    const app = createHttpApp({ registry, token: 'tok' });

    const allRes = await app.request('http://127.0.0.1/api/sessions', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(allRes.status).toBe(200);
    const allJson = (await allRes.json()) as { sessions: SessionSummary[] };
    expect(allJson.sessions.map((s) => s.id)).toEqual(['dsh-s1', 'codex-s1', 'codex-s2']);

    const filteredRes = await app.request(
      'http://127.0.0.1/api/sessions?agent=codex&cwd=%2Fworkspace%2Falpha&q=auth',
      { headers: { Authorization: 'Bearer tok' } },
    );
    expect(filteredRes.status).toBe(200);
    const filteredJson = (await filteredRes.json()) as { sessions: SessionSummary[] };
    expect(filteredJson.sessions).toHaveLength(1);
    expect(filteredJson.sessions[0]?.id).toBe('codex-s1');

    const limitedRes = await app.request('http://127.0.0.1/api/sessions?limit=2', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(limitedRes.status).toBe(200);
    const limitedJson = (await limitedRes.json()) as { sessions: SessionSummary[] };
    expect(limitedJson.sessions).toHaveLength(2);
  });

  it('GET /api/sessions/:agent/:id returns session, mainMd, manifest, and 404 on unknown agent/session', async () => {
    const { registry } = createFixtureRegistry();
    const app = createHttpApp({ registry, token: 'tok' });

    const okRes = await app.request('http://127.0.0.1/api/sessions/codex/codex-s1', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      session: { meta: { sessionId: string } };
      mainMd: string;
      manifest: { format: string; verify: { ok: boolean } };
    };
    expect(body.session.meta.sessionId).toBe('codex-s1');
    expect(body.mainMd).toContain('Please handle codex-s1');
    expect(body.manifest.format).toBe('agent-handoff/1');
    expect(body.manifest.verify.ok).toBe(true);

    const unknownAgent = await app.request('http://127.0.0.1/api/sessions/unknown/s1', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(unknownAgent.status).toBe(404);

    const unknownSession = await app.request('http://127.0.0.1/api/sessions/codex/missing', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(unknownSession.status).toBe(404);
  });

  it('POST /api/sessions/:agent/:id/export writes bundle to temp exportRoot and returns exportDir & prompt', async () => {
    const { registry } = createFixtureRegistry();
    const exportRoot = await makeTempDir('agent-handoff-export-');
    const customOutRoot = await makeTempDir('agent-handoff-custom-export-');
    const app = createHttpApp({ registry, token: 'tok', exportRoot });

    const res = await app.request('http://127.0.0.1/api/sessions/codex/codex-s1/export', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ outRoot: customOutRoot }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      exportDir: string;
      mainMdPath: string;
      historyFullMdPath: string;
      manifestPath: string;
      prompt: string;
      manifest: { source: { sessionId: string } };
      verify: { ok: boolean };
    };

    expect(body.exportDir.startsWith(customOutRoot)).toBe(true);
    expect(body.prompt).toContain(body.exportDir);
    expect(body.manifest.source.sessionId).toBe('codex-s1');
    expect(body.verify.ok).toBe(true);
    expect((await stat(body.mainMdPath)).isFile()).toBe(true);
    expect((await stat(body.historyFullMdPath)).isFile()).toBe(true);
    expect((await stat(body.manifestPath)).isFile()).toBe(true);
    const writtenMain = await readFile(body.mainMdPath, 'utf8');
    expect(writtenMain).toContain('Please handle codex-s1');

    // Default exportRoot when body is omitted
    const defaultRes = await app.request('http://127.0.0.1/api/sessions/codex/codex-s1/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok' },
    });
    expect(defaultRes.status).toBe(200);
    const defaultBody = (await defaultRes.json()) as { exportDir: string };
    expect(defaultBody.exportDir.startsWith(exportRoot)).toBe(true);
  });

  it('GET /api/plugins returns plugins and loadErrors', async () => {
    const { registry } = createFixtureRegistry();
    const app = createHttpApp({ registry, token: 'tok' });

    const res = await app.request('http://127.0.0.1/api/plugins', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      plugins: Array<{ id: string; detected: boolean }>;
      loadErrors: Array<{ source: string; message: string }>;
    };
    expect(body.plugins.map((p) => p.id)).toEqual(['codex', 'dsh']);
    expect(body.plugins.every((p) => p.detected)).toBe(true);
    expect(body.loadErrors).toHaveLength(1);
    expect(body.loadErrors[0]?.source).toBe('broken-plugin.mjs');
  });

  it('GET /api/projects returns projects sorted by order asc and supports ?agent= filter', async () => {
    const { registry } = createFixtureRegistry();
    const app = createHttpApp({ registry, token: 'tok' });

    const noAuth = await app.request('http://127.0.0.1/api/projects');
    expect(noAuth.status).toBe(401);

    const allRes = await app.request('http://127.0.0.1/api/projects', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { projects: ProjectInfo[] };
    expect(allBody.projects.map((p) => p.id)).toEqual(['proj-alpha', 'proj-dsh', 'proj-beta']);

    const codexRes = await app.request('http://127.0.0.1/api/projects?agent=codex', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(codexRes.status).toBe(200);
    const codexBody = (await codexRes.json()) as { projects: ProjectInfo[] };
    expect(codexBody.projects.map((p) => p.id)).toEqual(['proj-alpha', 'proj-beta']);
  });

  it('startHttpServer binds strictly to 127.0.0.1, generates a random hex token when omitted, and closes cleanly', async () => {
    const { registry } = createFixtureRegistry();
    const serverA = await startHttpServer({ registry });
    const serverB = await startHttpServer({ registry, token: 'explicit-token' });

    try {
      expect(serverA.port).toBeGreaterThan(0);
      expect(serverA.url).toBe(`http://127.0.0.1:${serverA.port}`);
      expect(serverA.token).toMatch(/^[a-f0-9]{32,}$/i);

      expect(serverB.port).toBeGreaterThan(0);
      expect(serverB.url).toBe(`http://127.0.0.1:${serverB.port}`);
      expect(serverB.token).toBe('explicit-token');
      expect(serverA.token).not.toBe(serverB.token);
    } finally {
      await serverA.close();
      await serverB.close();
    }
  });

  it('returns 400 for invalid export JSON body or invalid limit, and 404 for unknown export session', async () => {
    const { registry } = createFixtureRegistry();
    const app = createHttpApp({ registry, token: 'tok' });

    const badLimit = await app.request('http://127.0.0.1/api/sessions?limit=-1', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(badLimit.status).toBe(400);

    const badJson = await app.request('http://127.0.0.1/api/sessions/codex/codex-s1/export', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer tok',
        'Content-Type': 'application/json',
      },
      body: '{invalid-json',
    });
    expect(badJson.status).toBe(400);

    const missingSession = await app.request('http://127.0.0.1/api/sessions/codex/missing/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok' },
    });
    expect(missingSession.status).toBe(404);
  });

  it('caches GET /api/sessions and GET /api/projects across filters and re-scans on ?refresh=1 or POST /api/refresh', async () => {
    const registry = new PluginRegistry();
    let listSessionsCalls = 0;
    let listProjectsCalls = 0;
    let parseSessionCalls = 0;
    const codexSessions: SessionSummary[] = [
      {
        id: 'codex-1',
        agent: 'codex',
        title: 'First codex session',
        cwd: '/workspace/alpha',
        projectId: 'p-alpha',
        projectName: 'AlphaProj',
        sourcePath: '/tmp/codex-1.jsonl',
        updatedAt: '2026-01-02T10:00:00.000Z',
      },
    ];
    const codexProjects: ProjectInfo[] = [
      { id: 'p-alpha', agent: 'codex', name: 'AlphaProj', order: 0 },
    ];

    registry.register({
      id: 'codex',
      displayName: 'Codex CLI',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => {
        listSessionsCalls++;
        return [...codexSessions];
      },
      listProjects: async () => {
        listProjectsCalls++;
        return [...codexProjects];
      },
      parseSession: async (sessionId: string) => {
        parseSessionCalls++;
        return {
          meta: {
            agent: 'codex',
            sessionId,
            title: 'First codex session',
            cwd: '/workspace/alpha',
            sourcePath: `/tmp/${sessionId}.jsonl`,
            parserVersion: '1.0.0',
          },
          nodes: [{ id: 'u1', kind: 'user', text: 'hi' }],
        };
      },
    });

    registry.register({
      id: 'dsh',
      displayName: 'DSH',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [
        {
          id: 'dsh-1',
          agent: 'dsh',
          title: 'DSH task',
          cwd: '/workspace/beta',
          sourcePath: '/tmp/dsh-1.jsonl',
          updatedAt: '2026-01-03T10:00:00.000Z',
        },
      ],
      listProjects: async () => [{ id: 'p-dsh', agent: 'dsh', name: 'DSHProj', order: 1 }],
      parseSession: async () => {
        throw new Error('not found');
      },
    });

    const app = createHttpApp({ registry, token: 'tok' });

    // Initial GET /api/sessions + filtered GET /api/sessions?agent=... -> plugin.listSessions() called ONCE
    const res1 = await app.request('http://127.0.0.1/api/sessions', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(res1.status).toBe(200);
    expect(((await res1.json()) as { sessions: SessionSummary[] }).sessions).toHaveLength(2);
    expect(listSessionsCalls).toBe(1);

    const res2 = await app.request('http://127.0.0.1/api/sessions?agent=codex', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as { sessions: SessionSummary[] }).sessions.map((s) => s.id)).toEqual([
      'codex-1',
    ]);
    expect(listSessionsCalls).toBe(1);

    const res3 = await app.request('http://127.0.0.1/api/sessions?agent=dsh', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(res3.status).toBe(200);
    expect(((await res3.json()) as { sessions: SessionSummary[] }).sessions.map((s) => s.id)).toEqual([
      'dsh-1',
    ]);
    expect(listSessionsCalls).toBe(1);

    // Populate detail cache and project cache
    await app.request('http://127.0.0.1/api/sessions/codex/codex-1', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(parseSessionCalls).toBe(1);

    await app.request('http://127.0.0.1/api/projects', {
      headers: { Authorization: 'Bearer tok' },
    });
    await app.request('http://127.0.0.1/api/projects?agent=codex', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(listProjectsCalls).toBe(1);

    // Mutate underlying data and request ?refresh=1 -> invokes plugin.listSessions() a second time
    codexSessions.push({
      id: 'codex-2',
      agent: 'codex',
      title: 'Second codex session',
      cwd: '/workspace/alpha',
      sourcePath: '/tmp/codex-2.jsonl',
      updatedAt: '2026-01-04T10:00:00.000Z',
    });
    const refreshRes = await app.request('http://127.0.0.1/api/sessions?refresh=1', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = (await refreshRes.json()) as { sessions: SessionSummary[] };
    expect(refreshBody.sessions.map((s) => s.id)).toEqual(['codex-2', 'dsh-1', 'codex-1']);
    expect(listSessionsCalls).toBe(2);

    // Detail cache was cleared on refresh=1
    await app.request('http://127.0.0.1/api/sessions/codex/codex-1', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(parseSessionCalls).toBe(2);

    // POST /api/refresh clears cache and reloads both sessions and projects
    codexProjects.push({ id: 'p-gamma', agent: 'codex', name: 'GammaProj', order: 2 });
    const postRefresh = await app.request('http://127.0.0.1/api/refresh', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok' },
    });
    expect(postRefresh.status).toBe(200);
    expect(await postRefresh.json()).toEqual({
      ok: true,
      sessionCount: 3,
      projectCount: 3,
    });
    expect(listSessionsCalls).toBe(3);
    expect(listProjectsCalls).toBe(2);
  });

  it('startHttpServer warms caches on startup unless warmUp is false', async () => {
    let warmSessionsCalls = 0;
    let warmProjectsCalls = 0;
    const warmRegistry = new PluginRegistry();
    warmRegistry.register({
      id: 'codex',
      displayName: 'Codex CLI',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => {
        warmSessionsCalls++;
        return [];
      },
      listProjects: async () => {
        warmProjectsCalls++;
        return [];
      },
      parseSession: async () => {
        throw new Error('not found');
      },
    });

    const serverWarm = await startHttpServer({ registry: warmRegistry, token: 'tok' });
    try {
      await new Promise((r) => setTimeout(r, 20));
      expect(warmSessionsCalls).toBe(1);
      expect(warmProjectsCalls).toBe(1);
    } finally {
      await serverWarm.close();
    }

    const serverCold = await startHttpServer({
      registry: warmRegistry,
      token: 'tok',
      warmUp: false,
    });
    try {
      await new Promise((r) => setTimeout(r, 20));
      expect(warmSessionsCalls).toBe(1);
      expect(warmProjectsCalls).toBe(1);
    } finally {
      await serverCold.close();
    }
  });

  it('GET /api/config and PUT /api/config validate, persist, switch active compressor, and refresh compressedOutputs', async () => {
    const tmpDir = await makeTempDir('agent-handoff-http-cfg-');
    const configPath = path.join(tmpDir, 'config.json');

    const registry = new PluginRegistry();
    registry.register({
      id: 'codex',
      displayName: 'Codex CLI',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (sessionId: string): Promise<RawSessionGraph> => ({
        meta: {
          agent: 'codex',
          sessionId,
          title: 'Compression config test',
          cwd: '/workspace/demo',
          sourcePath: '/tmp/nonexistent-cfg-session.jsonl',
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'u1', kind: 'user', text: 'Run noisy command' },
          {
            id: 'c1',
            parentId: 'u1',
            kind: 'call',
            toolRaw: 'exec_command',
            shell: 'cat big.log',
            callId: 'c1',
            result: Array.from({ length: 45 }, (_, i) => `log line ${i + 1}: payload`).join('\n'),
          },
          { id: 'a1', parentId: 'c1', kind: 'assistant', text: 'Done.' },
        ],
        subagents: [
          {
            id: 'sub-worker',
            role: 'worker',
            graph: {
              meta: {
                agent: 'codex',
                sessionId: 'sub-worker',
                cwd: '/workspace/demo',
                sourcePath: '/tmp/nonexistent-cfg-sub.jsonl',
                parserVersion: '1.0.0',
              },
              nodes: [
                {
                  id: 'sc1',
                  kind: 'call',
                  toolRaw: 'exec_command',
                  shell: 'cat sub.log',
                  callId: 'sc1',
                  result: Array.from({ length: 45 }, (_, i) => `sub log ${i + 1}`).join('\n'),
                },
              ],
            },
          },
        ],
      }),
    });

    const app = createHttpApp({
      registry,
      token: 'tok',
      configPath,
    });

    // 1. GET /api/config returns default config and rtk status
    const getRes = await app.request('http://127.0.0.1/api/config', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as {
      config: HandoffConfig;
      rtk: { available: boolean; path: string };
    };
    expect(getBody.config).toEqual(DEFAULT_CONFIG);
    expect(typeof getBody.rtk.available).toBe('boolean');
    expect(getBody.rtk.path).toBe('rtk');

    // 2. GET /api/sessions/:agent/:id returns compressedOutputs for root and nested subagent calls
    const sessBeforeRes = await app.request('http://127.0.0.1/api/sessions/codex/s1', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(sessBeforeRes.status).toBe(200);
    const sessBefore = (await sessBeforeRes.json()) as {
      compressedOutputs: Record<string, CompressedOutputEntry>;
    };
    expect(sessBefore.compressedOutputs['call-1']).toMatchObject({
      compressed: true,
      originalLines: 45,
      engine: 'builtin',
    });
    expect(sessBefore.compressedOutputs['sub-worker::call-1']).toMatchObject({
      compressed: true,
      originalLines: 45,
      engine: 'builtin',
    });

    // 3. PUT /api/config rejects invalid JSON / invalid schema with 400
    const badJson = await app.request('http://127.0.0.1/api/config', {
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);

    const invalidMode = await app.request('http://127.0.0.1/api/config', {
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        export: { rawOutputs: false },
        compressor: {
          mode: 'bogus-mode',
          rtkPath: 'rtk',
          minLinesForRtk: 20,
          timeoutMs: 3000,
          externalCommand: [],
        },
      }),
    });
    expect(invalidMode.status).toBe(400);

    // 4. PUT /api/config persists valid config, switches compressor, and updates compressedOutputs
    const nextConfig: HandoffConfig = {
      export: {
        detail: 'standard',
        profile: getExportPreset('standard'),
        rawOutputs: false,
      },
      compressor: {
        mode: 'external',
        rtkPath: 'rtk',
        minLinesForRtk: 20,
        timeoutMs: 3000,
        externalCommand: [
          process.execPath,
          '-e',
          'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{const j=JSON.parse(d);process.stdout.write("EXT:"+j.output.split(/\\r?\\n/)[0]);})',
        ],
      },
    };
    const putRes = await app.request('http://127.0.0.1/api/config', {
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify(nextConfig),
    });
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      config: HandoffConfig;
      rtk: { available: boolean; path: string };
    };
    expect(putBody.config).toEqual(nextConfig);
    expect((await loadConfig(configPath)).compressor.mode).toBe('external');

    const sessAfterRes = await app.request('http://127.0.0.1/api/sessions/codex/s1', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(sessAfterRes.status).toBe(200);
    const sessAfter = (await sessAfterRes.json()) as {
      compressedOutputs: Record<string, CompressedOutputEntry>;
    };
    expect(sessAfter.compressedOutputs['call-1']).toMatchObject({
      text: 'EXT:log line 1: payload',
      compressed: true,
      engine: 'external',
    });
    expect(sessAfter.compressedOutputs['sub-worker::call-1']).toMatchObject({
      text: 'EXT:sub log 1',
      compressed: true,
      engine: 'external',
    });
  });

  it('POST /api/sessions/:agent/:id/export honors rawOutputs via body and saved config', async () => {
    const tmpDir = await makeTempDir('agent-handoff-http-raw-');
    const configPath = path.join(tmpDir, 'config.json');
    const exportRoot = path.join(tmpDir, 'exports');

    const registry = new PluginRegistry();
    registry.register({
      id: 'codex',
      displayName: 'Codex CLI',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (sessionId: string): Promise<RawSessionGraph> => ({
        meta: {
          agent: 'codex',
          sessionId,
          title: 'Raw export test',
          cwd: '/workspace/demo',
          sourcePath: '/tmp/nonexistent-raw-session.jsonl',
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'u1', kind: 'user', text: 'Inspect logs' },
          {
            id: 'c1',
            parentId: 'u1',
            kind: 'call',
            toolRaw: 'exec_command',
            shell: 'cat big.log',
            callId: 'c1',
            result: Array.from({ length: 45 }, (_, i) => `RAW_LINE_${i + 1}`).join('\n'),
          },
          { id: 'a1', parentId: 'c1', kind: 'assistant', text: 'Done.' },
        ],
      }),
    });

    const app = createHttpApp({
      registry,
      token: 'tok',
      exportRoot,
      configPath,
    });

    // Invalid rawOutputs type returns 400
    const badRawRes = await app.request('http://127.0.0.1/api/sessions/codex/s1/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawOutputs: 'yes' }),
    });
    expect(badRawRes.status).toBe(400);

    // Per-request rawOutputs: true exports uncompressed lines
    const bodyRawRes = await app.request('http://127.0.0.1/api/sessions/codex/s1/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawOutputs: true }),
    });
    expect(bodyRawRes.status).toBe(200);
    const bodyRaw = (await bodyRawRes.json()) as { mainMdPath: string };
    const mainRawFromBody = await readFile(bodyRaw.mainMdPath, 'utf8');
    expect(mainRawFromBody).toContain('RAW_LINE_20');

    // Default (rawOutputs false) compresses middle lines
    const compressedRes = await app.request('http://127.0.0.1/api/sessions/codex/s1/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok' },
    });
    expect(compressedRes.status).toBe(200);
    const compressedBody = (await compressedRes.json()) as { mainMdPath: string };
    const mainCompressed = await readFile(compressedBody.mainMdPath, 'utf8');
    expect(mainCompressed).not.toContain('RAW_LINE_20');

    // Saved config.export.rawOutputs = true + config.exportDir applies on subsequent export
    const savedExportDir = path.join(tmpDir, 'cfg-exports');
    const putCfgRes = await app.request('http://127.0.0.1/api/config', {
      method: 'PUT',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        exportDir: savedExportDir,
        export: { rawOutputs: true },
        compressor: DEFAULT_CONFIG.compressor,
      }),
    });
    expect(putCfgRes.status).toBe(200);

    const cfgExportRes = await app.request('http://127.0.0.1/api/sessions/codex/s1/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok' },
    });
    expect(cfgExportRes.status).toBe(200);
    const cfgExportBody = (await cfgExportRes.json()) as {
      exportDir: string;
      mainMdPath: string;
    };
    expect(cfgExportBody.exportDir.startsWith(savedExportDir)).toBe(true);
    const mainRawFromCfg = await readFile(cfgExportBody.mainMdPath, 'utf8');
    expect(mainRawFromCfg).toContain('RAW_LINE_20');
  });

  it('startHttpServer shares a single compressor instance created from opts.config between SessionCache and export', async () => {
    const tmpDir = await makeTempDir('agent-handoff-http-shared-comp-');
    const exportRoot = path.join(tmpDir, 'exports');
    const invocationsFile = path.join(tmpDir, 'invocations.txt');
    const registry = new PluginRegistry();
    registry.register({
      id: 'codex',
      displayName: 'Codex CLI',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (sessionId: string): Promise<RawSessionGraph> => ({
        meta: {
          agent: 'codex',
          sessionId,
          title: 'Shared compressor test',
          cwd: '/workspace/demo',
          sourcePath: '/tmp/nonexistent-shared.jsonl',
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'u1', kind: 'user', text: 'Run' },
          {
            id: 'c1',
            parentId: 'u1',
            kind: 'call',
            toolRaw: 'exec_command',
            shell: 'cat big.log',
            callId: 'c1',
            result: Array.from({ length: 35 }, (_, i) => `line ${i + 1}`).join('\n'),
          },
          { id: 'a1', parentId: 'c1', kind: 'assistant', text: 'Done.' },
        ],
      }),
    });

    const server = await startHttpServer({
      registry,
      token: 'tok',
      exportRoot,
      warmUp: false,
      config: {
        ...DEFAULT_CONFIG,
        compressor: {
          ...DEFAULT_CONFIG.compressor,
          mode: 'external',
          externalCommand: [
            process.execPath,
            '-e',
            `require("node:fs").appendFileSync(${JSON.stringify(invocationsFile)},"hit\\n");let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write("EXT_SHARED"));`,
          ],
        },
      },
    });

    try {
      const exportRes = await fetch(`${server.url}/api/sessions/codex/s1/export`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok' },
      });
      expect(exportRes.status).toBe(200);
      const exportBody = (await exportRes.json()) as { mainMdPath: string };
      const mainMd = await readFile(exportBody.mainMdPath, 'utf8');
      expect(mainMd).toContain('EXT_SHARED');

      const detailRes = await fetch(`${server.url}/api/sessions/codex/s1`, {
        headers: { Authorization: 'Bearer tok' },
      });
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        compressedOutputs: Record<string, CompressedOutputEntry>;
      };
      expect(detailBody.compressedOutputs['call-1']?.text).toBe('EXT_SHARED');
      expect(detailBody.compressedOutputs['call-1']?.engine).toBe('external');

      const hits = (await readFile(invocationsFile, 'utf8')).trim().split(/\r?\n/);
      expect(hits.length).toBeGreaterThanOrEqual(2);
    } finally {
      await server.close();
    }
  });

  it('GET /api/sessions/:agent/:id?detail= and POST /api/sessions/:agent/:id/export honor export detail levels and validate params', async () => {
    const tmpDir = await makeTempDir('agent-handoff-http-detail-');
    const exportRoot = path.join(tmpDir, 'exports');

    const registry = new PluginRegistry();
    registry.register({
      id: 'codex',
      displayName: 'Codex CLI',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (sessionId: string): Promise<RawSessionGraph> => ({
        meta: {
          agent: 'codex',
          sessionId,
          title: 'Detail levels test',
          cwd: '/workspace/demo',
          sourcePath: '/tmp/nonexistent-detail.jsonl',
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'u1', kind: 'user', text: 'Inspect system' },
          { id: 'n1', parentId: 'u1', kind: 'notice', text: '[上下文注入 · test]\nEXTRA_NOTICE_BODY' },
          {
            id: 'a-mid',
            parentId: 'n1',
            kind: 'assistant',
            thinking: 'DETAILED_THINKING_TRACE',
            text: 'Running command...',
          },
          {
            id: 'c1',
            parentId: 'a-mid',
            kind: 'call',
            toolRaw: 'exec_command',
            shell: 'cat big.log',
            callId: 'c1',
            result: Array.from({ length: 45 }, (_, i) => `DETAIL_LINE_${i + 1}`).join('\n'),
          },
          {
            id: 'c-fail',
            parentId: 'c1',
            kind: 'call',
            toolRaw: 'exec_command',
            shell: 'false',
            callId: 'c-fail',
            isError: true,
            result: 'FAILED_CALL_OUTPUT',
          },
          { id: 'a-final', parentId: 'c-fail', kind: 'assistant', text: 'Final summary.' },
        ],
      }),
    });

    const app = createHttpApp({ registry, token: 'tok', exportRoot });

    // Invalid ?detail returns 400
    const badPreview = await app.request('http://127.0.0.1/api/sessions/codex/s1?detail=bogus', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(badPreview.status).toBe(400);

    // ?detail=conversation returns conversation profile and omits tools/notices/thinking
    const convRes = await app.request('http://127.0.0.1/api/sessions/codex/s1?detail=conversation', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(convRes.status).toBe(200);
    const convBody = (await convRes.json()) as {
      mainMd: string;
      exportProfile: ExportProfile;
    };
    expect(convBody.exportProfile).toEqual(getExportPreset('conversation'));
    expect(convBody.mainMd).toContain('Final summary.');
    expect(convBody.mainMd).not.toContain('cat big.log');
    expect(convBody.mainMd).not.toContain('DETAIL_LINE_20');
    expect(convBody.mainMd).not.toContain('DETAILED_THINKING_TRACE');

    // ?detail=full returns full profile with raw output and thinking
    const fullRes = await app.request('http://127.0.0.1/api/sessions/codex/s1?detail=full', {
      headers: { Authorization: 'Bearer tok' },
    });
    expect(fullRes.status).toBe(200);
    const fullBody = (await fullRes.json()) as {
      mainMd: string;
      exportProfile: ExportProfile;
    };
    expect(fullBody.exportProfile).toEqual(getExportPreset('full'));
    expect(fullBody.mainMd).toContain('DETAIL_LINE_20');
    expect(fullBody.mainMd).toContain('DETAILED_THINKING_TRACE');
    expect(fullBody.mainMd).toContain('FAILED_CALL_OUTPUT');

    // POST export rejects invalid detail / invalid exportProfile with 400
    const badExportDetail = await app.request('http://127.0.0.1/api/sessions/codex/s1/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ detail: 'bogus' }),
    });
    expect(badExportDetail.status).toBe(400);

    const badExportProfile = await app.request('http://127.0.0.1/api/sessions/codex/s1/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ exportProfile: { toolCalls: 'invalid-mode' } }),
    });
    expect(badExportProfile.status).toBe(400);

    // POST export with { detail: 'conversation' }
    const convExportRes = await app.request('http://127.0.0.1/api/sessions/codex/s1/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ detail: 'conversation' }),
    });
    expect(convExportRes.status).toBe(200);
    const convExportBody = (await convExportRes.json()) as { mainMdPath: string };
    const convExportMain = await readFile(convExportBody.mainMdPath, 'utf8');
    expect(convExportMain).toContain('Final summary.');
    expect(convExportMain).not.toContain('cat big.log');
    expect(convExportMain).not.toContain('DETAIL_LINE_20');

    // POST export with { detail: 'clean' }
    const cleanExportRes = await app.request('http://127.0.0.1/api/sessions/codex/s1/export', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
      body: JSON.stringify({ detail: 'clean' }),
    });
    expect(cleanExportRes.status).toBe(200);
    const cleanExportBody = (await cleanExportRes.json()) as { mainMdPath: string };
    const cleanExportMain = await readFile(cleanExportBody.mainMdPath, 'utf8');
    expect(cleanExportMain).toContain('cat big.log');
    expect(cleanExportMain).not.toContain('DETAIL_LINE_20');
    expect(cleanExportMain).not.toContain('FAILED_CALL_OUTPUT');
    expect(cleanExportMain).not.toContain('EXTRA_NOTICE_BODY');
  });

  it('supports GET/PUT/DELETE /api/bindings with validation and cross-agent 1-to-1 replacement', async () => {
    const tmpDir = await makeTempDir('agent-handoff-http-bindings-');
    const stateDbPath = path.join(tmpDir, 'state.sqlite');
    const stateStore = new HandoffStateStore(stateDbPath);
    const { registry } = createFixtureRegistry();
    const app = createHttpApp({ registry, token: 'tok', stateStore });

    try {
      // Rejects invalid bodies
      const badJson = await app.request('http://127.0.0.1/api/bindings', {
        method: 'PUT',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: '{bad',
      });
      expect(badJson.status).toBe(400);

      const selfBind = await app.request('http://127.0.0.1/api/bindings', {
        method: 'PUT',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentA: 'codex',
          sessionA: 'c1',
          agentB: 'codex',
          sessionB: 'c1',
        }),
      });
      expect(selfBind.status).toBe(400);

      // Upsert codex:c1 <-> claude:cl1 and codex:c1 <-> dsh:d1
      const put1 = await app.request('http://127.0.0.1/api/bindings', {
        method: 'PUT',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentA: 'codex',
          sessionA: 'c1',
          agentB: 'claude',
          sessionB: 'cl1',
        }),
      });
      expect(put1.status).toBe(200);

      const put2 = await app.request('http://127.0.0.1/api/bindings', {
        method: 'PUT',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentA: 'codex',
          sessionA: 'c1',
          agentB: 'dsh',
          sessionB: 'd1',
        }),
      });
      expect(put2.status).toBe(200);

      // Replace codex:c1 <-> claude:cl1 with codex:c1 <-> claude:cl2 (keeps dsh:d1 intact)
      const put3 = await app.request('http://127.0.0.1/api/bindings', {
        method: 'PUT',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentA: 'codex',
          sessionA: 'c1',
          agentB: 'claude',
          sessionB: 'cl2',
        }),
      });
      expect(put3.status).toBe(200);

      const listAll = await app.request('http://127.0.0.1/api/bindings?agent=codex&sessionId=c1', {
        headers: { Authorization: 'Bearer tok' },
      });
      expect(listAll.status).toBe(200);
      const listBody = (await listAll.json()) as {
        bindings: Array<{ agentA: string; sessionA: string; agentB: string; sessionB: string }>;
      };
      expect(listBody.bindings).toHaveLength(2);
      const endpoints = listBody.bindings.map((b) =>
        b.agentA === 'codex' ? `${b.agentB}:${b.sessionB}` : `${b.agentA}:${b.sessionA}`,
      );
      expect(endpoints.sort()).toEqual(['claude:cl2', 'dsh:d1']);

      // DELETE with targetAgent removes only that binding
      const delOne = await app.request('http://127.0.0.1/api/bindings', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent: 'codex', sessionId: 'c1', targetAgent: 'claude' }),
      });
      expect(delOne.status).toBe(200);
      expect(await delOne.json()).toEqual({ removed: 1 });

      // DELETE via query params removes remaining binding
      const delRest = await app.request(
        'http://127.0.0.1/api/bindings?agent=codex&sessionId=c1',
        {
          method: 'DELETE',
          headers: { Authorization: 'Bearer tok' },
        },
      );
      expect(delRest.status).toBe(200);
      expect(await delRest.json()).toEqual({ removed: 1 });
    } finally {
      stateStore.close();
    }
  });

  it('supports end-to-end ping-pong A -> B -> A and multi-hop A -> B -> C -> A incremental intersection, preview, and export', async () => {
    const tmpDir = await makeTempDir('agent-handoff-http-incr-');
    const exportRoot = path.join(tmpDir, 'exports');
    const stateDbPath = path.join(tmpDir, 'state.sqlite');

    const sessionANodes: RawSessionGraph['nodes'] = [
      { id: 'au1', kind: 'user', text: 'Initialize auth module' },
      { id: 'aa1', parentId: 'au1', kind: 'assistant', text: 'Auth module initialized.' },
    ];
    const sessionBNodes: RawSessionGraph['nodes'] = [
      { id: 'bu1', kind: 'user', text: 'Initial setup for B' },
      { id: 'ba1', parentId: 'bu1', kind: 'assistant', text: 'Ready in B.' },
    ];
    const sessionCNodes: RawSessionGraph['nodes'] = [
      { id: 'cu1', kind: 'user', text: 'Initial setup for C' },
      { id: 'ca1', parentId: 'cu1', kind: 'assistant', text: 'Ready in C.' },
    ];

    const registry = new PluginRegistry();
    for (const [agentId, nodesById] of [
      ['codex', { 'sess-a': sessionANodes }] as const,
      ['claude', { 'sess-b': sessionBNodes }] as const,
      ['dsh', { 'sess-c': sessionCNodes }] as const,
    ]) {
      registry.register({
        id: agentId,
        displayName: agentId,
        version: '1.0.0',
        detect: async () => true,
        listSessions: async () => [],
        listProjects: async () => [],
        parseSession: async (sessionId) => {
          const nodes = (nodesById as Record<string, RawSessionGraph['nodes']>)[sessionId];
          if (!nodes) throw new Error(`Session ${sessionId} not found`);
          return {
            meta: {
              agent: agentId,
              sessionId,
              cwd: '/workspace/pingpong',
              sourcePath: `/tmp/nonexistent-${agentId}-${sessionId}.jsonl`,
              parserVersion: '1.0.0',
            },
            nodes,
          };
        },
      });
    }

    const server = await startHttpServer({
      registry,
      token: 'tok',
      exportRoot,
      stateDbPath,
      warmUp: false,
    });

    try {
      // 1. Export A (full) -> produces stamp hf_A
      const expA = await fetch(`${server.url}/api/sessions/codex/sess-a/export`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(expA.status).toBe(200);
      const expABody = (await expA.json()) as {
        handoffId: string;
        exportDir: string;
        prompt: string;
        mode: string;
      };
      expect(expABody.mode).toBe('full');
      expect(expABody.prompt).toContain(`[agent-handoff:${expABody.handoffId}`);

      // 2. B receives prompt from A and adds new turn
      const stampA = `[agent-handoff:${expABody.handoffId}|src=codex:sess-a|turns=1..1]`;
      sessionBNodes.push(
        { id: 'bu2', parentId: 'ba1', kind: 'user', text: `Take over from A\n${stampA}` },
        { id: 'ba2', parentId: 'bu2', kind: 'assistant', text: 'B processed A handoff.' },
        { id: 'bu3', parentId: 'ba2', kind: 'user', text: 'Add JWT refresh flow in B' },
        { id: 'ba3', parentId: 'bu3', kind: 'assistant', text: 'JWT refresh implemented in B.' },
      );

      // 3. Check intersection B -> A
      const interBA = await fetch(
        `${server.url}/api/sessions/claude/sess-b/intersection?targetAgent=codex&targetSessionId=sess-a`,
        { headers: { Authorization: 'Bearer tok' } },
      );
      expect(interBA.status).toBe(200);
      const interBABody = (await interBA.json()) as {
        tier: string;
        found: boolean;
        cutTurnIndex: number;
        sinceTurn: number;
        totalSourceTurns: number;
        matchedHandoffId: string;
        sourceTurns: Array<{ turnIndex: number; userPreview: string }>;
      };
      expect(interBABody.tier).toBe('stamp-db');
      expect(interBABody.found).toBe(true);
      expect(interBABody.cutTurnIndex).toBe(2);
      expect(interBABody.sinceTurn).toBe(3);
      expect(interBABody.totalSourceTurns).toBe(3);
      expect(interBABody.matchedHandoffId).toBe(expABody.handoffId);
      expect(interBABody.sourceTurns).toHaveLength(3);

      // 4. Live incremental preview GET /api/sessions/claude/sess-b?targetAgent=codex&targetSessionId=sess-a
      const previewBA = await fetch(
        `${server.url}/api/sessions/claude/sess-b?targetAgent=codex&targetSessionId=sess-a`,
        { headers: { Authorization: 'Bearer tok' } },
      );
      expect(previewBA.status).toBe(200);
      const previewBABody = (await previewBA.json()) as {
        mainMd: string;
        manifest: { handoff?: { mode: string; cutTurnIndex: number; endTurnIndex: number } };
        intersection?: { tier: string; found: boolean; sinceTurn: number };
      };
      expect(previewBABody.mainMd).toContain('Add JWT refresh flow in B');
      expect(previewBABody.mainMd).not.toContain('Initial setup for B');
      expect(previewBABody.manifest.handoff?.mode).toBe('incremental');
      expect(previewBABody.manifest.handoff?.cutTurnIndex).toBe(2);
      expect(previewBABody.intersection?.sinceTurn).toBe(3);

      // 5. Incremental export B -> A (and also B -> C for multi-hop test)
      const expBA = await fetch(`${server.url}/api/sessions/claude/sess-b/export`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetAgent: 'codex', targetSessionId: 'sess-a' }),
      });
      expect(expBA.status).toBe(200);
      const expBABody = (await expBA.json()) as {
        handoffId: string;
        exportDir: string;
        mainMdPath: string;
        mode: string;
        cutTurnIndex: number;
        sinceTurn: number;
        matchedTier: string;
        prompt: string;
      };
      expect(expBABody.mode).toBe('incremental');
      expect(expBABody.cutTurnIndex).toBe(2);
      expect(expBABody.sinceTurn).toBe(3);
      expect(expBABody.matchedTier).toBe('stamp-db');
      const exportedBAMain = await readFile(expBABody.mainMdPath, 'utf8');
      expect(exportedBAMain).toContain('Add JWT refresh flow in B');
      expect(exportedBAMain).not.toContain('Initial setup for B');

      // 6. Multi-hop: C receives stamp from B (expBA.handoffId) and adds work, then exports to A
      const stampB = `[agent-handoff:${expBABody.handoffId}|src=claude:sess-b|turns=3..3|parent=${expABody.handoffId}]`;
      sessionCNodes.push(
        { id: 'cu2', parentId: 'ca1', kind: 'user', text: `Take over from B\n${stampB}` },
        { id: 'ca2', parentId: 'cu2', kind: 'assistant', text: 'C ingested B.' },
        { id: 'cu3', parentId: 'ca2', kind: 'user', text: 'Add rate limiter in C' },
        { id: 'ca3', parentId: 'cu3', kind: 'assistant', text: 'Rate limiter complete in C.' },
      );

      // 6a. Try 1: intermediate B exportDir exists on disk -> merges B's turn 3 body
      const previewCA = await fetch(
        `${server.url}/api/sessions/dsh/sess-c?targetAgent=codex&targetSessionId=sess-a`,
        { headers: { Authorization: 'Bearer tok' } },
      );
      expect(previewCA.status).toBe(200);
      const previewCABody = (await previewCA.json()) as {
        mainMd: string;
        intersection?: { intermediateHops: Array<{ sourceAgent: string }> };
      };
      expect(previewCABody.intersection?.intermediateHops).toHaveLength(1);
      expect(previewCABody.intersection?.intermediateHops[0]?.sourceAgent).toBe('claude');
      expect(previewCABody.mainMd).toContain('中间跳新增进展');
      expect(previewCABody.mainMd).toContain('Add JWT refresh flow in B');
      expect(previewCABody.mainMd).toContain('Add rate limiter in C');
      expect(previewCABody.mainMd).not.toContain('Initial setup for C');

      // 6b. Try 2: remove B's exportDir on disk -> falls back to SessionCache and still merges B!
      await rm(expBABody.exportDir, { recursive: true, force: true });
      const expCA = await fetch(`${server.url}/api/sessions/dsh/sess-c/export`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok', 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetAgent: 'codex', targetSessionId: 'sess-a' }),
      });
      expect(expCA.status).toBe(200);
      const expCABody = (await expCA.json()) as { mainMdPath: string };
      const exportedCAMain = await readFile(expCABody.mainMdPath, 'utf8');
      expect(exportedCAMain).toContain('中间跳新增进展');
      expect(exportedCAMain).toContain('Add JWT refresh flow in B');
      expect(exportedCAMain).toContain('Add rate limiter in C');

      // 7. Manual sinceTurn override & mode=full override
      const manualPreview = await fetch(
        `${server.url}/api/sessions/claude/sess-b?sinceTurn=2`,
        { headers: { Authorization: 'Bearer tok' } },
      );
      expect(manualPreview.status).toBe(200);
      const manualBody = (await manualPreview.json()) as {
        mainMd: string;
        intersection?: { tier: string; sinceTurn: number };
      };
      expect(manualBody.intersection?.tier).toBe('manual');
      expect(manualBody.intersection?.sinceTurn).toBe(2);
      expect(manualBody.mainMd).toContain('Take over from A');
      expect(manualBody.mainMd).not.toContain('Initial setup for B');

      // Verify stateDbPath actually persisted handoffs
      const verifyStore = new HandoffStateStore(stateDbPath);
      try {
        expect(verifyStore.getHandoff(expABody.handoffId)).not.toBeNull();
        expect(verifyStore.getHandoff(expBABody.handoffId)?.parentHandoffId).toBe(expABody.handoffId);
      } finally {
        verifyStore.close();
      }
    } finally {
      await server.close();
    }
  });
});
