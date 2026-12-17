import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultPluginsDir,
  PluginRegistry,
  type AgentPlugin,
  type ProjectInfo,
  type SessionSummary,
} from '@agent-handoff/core';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agent-handoff-registry-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockPlugin(
  id: string,
  opts: {
    displayName?: string;
    version?: string;
    detected?: boolean | (() => Promise<boolean>);
    sessions?: SessionSummary[] | (() => Promise<SessionSummary[]>);
    projects?: ProjectInfo[] | (() => Promise<ProjectInfo[]>);
  } = {},
): AgentPlugin {
  return {
    id,
    displayName: opts.displayName ?? id,
    version: opts.version ?? '1.0.0',
    detect: async () => {
      if (typeof opts.detected === 'function') {
        return opts.detected();
      }
      return opts.detected ?? true;
    },
    listSessions: async () => {
      if (typeof opts.sessions === 'function') {
        return opts.sessions();
      }
      return opts.sessions ?? [];
    },
    listProjects: async () => {
      if (typeof opts.projects === 'function') {
        return opts.projects();
      }
      return opts.projects ?? [];
    },
    parseSession: async (sessionId: string) => ({
      meta: {
        agent: id,
        sessionId,
        cwd: '/workspace/app',
        sourcePath: `/tmp/${id}/${sessionId}.jsonl`,
        parserVersion: opts.version ?? '1.0.0',
      },
      nodes: [],
    }),
  };
}

afterEach(async () => {
  delete process.env.AGENT_HANDOFF_PLUGINS_DIR;
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('defaultPluginsDir', () => {
  it('defaults to ~/.agent-handoff/plugins and respects AGENT_HANDOFF_PLUGINS_DIR', () => {
    delete process.env.AGENT_HANDOFF_PLUGINS_DIR;
    expect(defaultPluginsDir()).toBe(path.join(os.homedir(), '.agent-handoff', 'plugins'));

    process.env.AGENT_HANDOFF_PLUGINS_DIR = '/custom/plugins-dir';
    expect(defaultPluginsDir()).toBe('/custom/plugins-dir');
  });
});

describe('PluginRegistry', () => {
  it('registers built-in plugins and loads external .mjs plugins (default and createPlugin), returning combined sessions sorted by updatedAt desc', async () => {
    const pluginsDir = await makeTempDir();

    const defaultPluginPath = path.join(pluginsDir, 'ext-default.mjs');
    await writeFile(
      defaultPluginPath,
      `
export default {
  id: 'ext-default',
  displayName: 'External Default',
  version: '0.2.0',
  async detect() {
    return true;
  },
  async listSessions() {
    return [
      {
        id: 'sess-ext-1',
        agent: 'ext-default',
        title: 'External default task',
        cwd: '/workspace/alpha',
        updatedAt: '2026-12-07T12:00:00Z',
        sourcePath: '/tmp/ext-1.jsonl',
      },
    ];
  },
  async listProjects() {
    return [];
  },
  async parseSession(sessionId) {
    return {
      meta: {
        agent: 'ext-default',
        sessionId,
        cwd: '/workspace/alpha',
        sourcePath: '/tmp/ext-1.jsonl',
        parserVersion: '0.2.0',
      },
      nodes: [],
    };
  },
};
`,
      'utf8',
    );

    const factoryPluginPath = path.join(pluginsDir, 'ext-factory.mjs');
    await writeFile(
      factoryPluginPath,
      `
export async function createPlugin() {
  return {
    id: 'ext-factory',
    displayName: 'External Factory',
    version: '0.3.0',
    async detect() {
      return true;
    },
    async listSessions() {
      return [
        {
          id: 'sess-ext-2',
          agent: 'ext-factory',
          title: 'Newest factory session',
          cwd: '/workspace/beta',
          updatedAt: '2026-12-07T15:00:00Z',
          sourcePath: '/tmp/ext-2.jsonl',
        },
      ];
    },
    async listProjects() {
      return [];
    },
    async parseSession(sessionId) {
      return {
        meta: {
          agent: 'ext-factory',
          sessionId,
          cwd: '/workspace/beta',
          sourcePath: '/tmp/ext-2.jsonl',
          parserVersion: '0.3.0',
        },
        nodes: [],
      };
    },
  };
}
`,
      'utf8',
    );

    const pkgPluginDir = path.join(pluginsDir, 'ext-pkg');
    await mkdir(pkgPluginDir, { recursive: true });
    await writeFile(
      path.join(pkgPluginDir, 'package.json'),
      JSON.stringify({
        name: 'ext-pkg-plugin',
        version: '0.1.0',
        type: 'module',
        exports: {
          '.': {
            import: './entry.mjs',
          },
        },
      }),
      'utf8',
    );
    await writeFile(
      path.join(pkgPluginDir, 'entry.mjs'),
      `
export const plugin = {
  id: 'ext-pkg',
  displayName: 'External Package',
  version: '0.1.0',
  async detect() {
    return true;
  },
  async listSessions() {
    return [
      {
        id: 'sess-pkg-1',
        agent: 'ext-pkg',
        title: 'Oldest package session',
        cwd: '/workspace/alpha',
        updatedAt: '2026-12-07T08:00:00Z',
        sourcePath: '/tmp/pkg-1.jsonl',
      },
    ];
  },
  async listProjects() {
    return [];
  },
  async parseSession(sessionId) {
    return {
      meta: {
        agent: 'ext-pkg',
        sessionId,
        cwd: '/workspace/alpha',
        sourcePath: '/tmp/pkg-1.jsonl',
        parserVersion: '0.1.0',
      },
      nodes: [],
    };
  },
};
`,
      'utf8',
    );

    const registry = new PluginRegistry();
    const builtin = makeMockPlugin('builtin-agent', {
      displayName: 'Builtin Agent',
      sessions: [
        {
          id: 'sess-builtin-1',
          agent: 'builtin-agent',
          title: 'Middle builtin session',
          cwd: '/workspace/alpha',
          updatedAt: '2026-12-07T13:30:00Z',
          sourcePath: '/tmp/builtin-1.jsonl',
        },
      ],
    });

    expect(registry.register(builtin)).toBe(true);
    await registry.loadExternalDir(pluginsDir);

    expect(registry.loadErrors).toEqual([]);
    expect(registry.get('builtin-agent')).toBe(builtin);
    expect(registry.get('ext-default')?.displayName).toBe('External Default');
    expect(registry.get('ext-factory')?.displayName).toBe('External Factory');
    expect(registry.get('ext-pkg')?.displayName).toBe('External Package');

    const statuses = await registry.listPlugins();
    expect(statuses).toEqual([
      {
        id: 'builtin-agent',
        displayName: 'Builtin Agent',
        version: '1.0.0',
        source: 'builtin',
        detected: true,
      },
      {
        id: 'ext-default',
        displayName: 'External Default',
        version: '0.2.0',
        source: defaultPluginPath,
        detected: true,
      },
      {
        id: 'ext-factory',
        displayName: 'External Factory',
        version: '0.3.0',
        source: factoryPluginPath,
        detected: true,
      },
      {
        id: 'ext-pkg',
        displayName: 'External Package',
        version: '0.1.0',
        source: path.join(pkgPluginDir, 'entry.mjs'),
        detected: true,
      },
    ]);

    const allSessions = await registry.listAllSessions();
    expect(allSessions.map((s) => s.id)).toEqual([
      'sess-ext-2',
      'sess-builtin-1',
      'sess-ext-1',
      'sess-pkg-1',
    ]);

    const alphaSessions = await registry.listAllSessions({ cwd: '/workspace/alpha' });
    expect(alphaSessions.map((s) => s.id)).toEqual([
      'sess-builtin-1',
      'sess-ext-1',
      'sess-pkg-1',
    ]);

    const limitedSessions = await registry.listAllSessions({ limit: 2 });
    expect(limitedSessions.map((s) => s.id)).toEqual(['sess-ext-2', 'sess-builtin-1']);

    const agentFiltered = await registry.listAllSessions({ agent: 'ext-default' });
    expect(agentFiltered.map((s) => s.id)).toEqual(['sess-ext-1']);

    const queried = await registry.listAllSessions({ query: 'factory' });
    expect(queried.map((s) => s.id)).toEqual(['sess-ext-2']);
  });

  it('preserves this binding on class-based plugins', async () => {
    class ClassPlugin implements AgentPlugin {
      id = 'class-plugin';
      displayName = 'Class Plugin';
      version = '1.0.0';
      private readonly marker = 'preserved-this';

      async detect(): Promise<boolean> {
        return this.marker === 'preserved-this';
      }

      async listSessions(): Promise<SessionSummary[]> {
        return [
          {
            id: 's1',
            agent: this.id,
            title: this.marker,
            cwd: '/workspace/app',
            updatedAt: '2026-12-07T10:00:00Z',
            sourcePath: '/tmp/s1.jsonl',
          },
        ];
      }

      async listProjects(): Promise<ProjectInfo[]> {
        return [];
      }

      async parseSession(sessionId: string) {
        return {
          meta: {
            agent: this.id,
            sessionId,
            cwd: '/workspace/app',
            sourcePath: '/tmp/s1.jsonl',
            parserVersion: this.version,
          },
          nodes: [],
        };
      }
    }

    const registry = new PluginRegistry();
    const instance = new ClassPlugin();
    expect(registry.register(instance)).toBe(true);
    expect(registry.get('class-plugin')).toBe(instance);

    const sessions = await registry.listAllSessions();
    expect(sessions[0]?.title).toBe('preserved-this');
  });

  it('isolates broken external plugins (syntax error, missing parseSession, throwing detect/listSessions) into loadErrors without crashing', async () => {
    const pluginsDir = await makeTempDir();

    const syntaxBadPath = path.join(pluginsDir, 'syntax-error.mjs');
    await writeFile(syntaxBadPath, 'export default { id: "broken", ', 'utf8');

    const missingParsePath = path.join(pluginsDir, 'missing-parse.mjs');
    await writeFile(
      missingParsePath,
      `
export default {
  id: 'missing-parse',
  displayName: 'Missing Parse',
  version: '1.0.0',
  async detect() { return true; },
  async listSessions() { return []; },
  async listProjects() { return []; },
};
`,
      'utf8',
    );

    const throwingDetectPath = path.join(pluginsDir, 'throwing-detect.mjs');
    await writeFile(
      throwingDetectPath,
      `
export default {
  id: 'throwing-detect',
  displayName: 'Throwing Detect',
  version: '1.0.0',
  async detect() { throw new Error('detect boom'); },
  async listSessions() { return []; },
  async listProjects() { return []; },
  async parseSession() { throw new Error('unused'); },
};
`,
      'utf8',
    );

    const throwingListPath = path.join(pluginsDir, 'throwing-list.mjs');
    await writeFile(
      throwingListPath,
      `
export default {
  id: 'throwing-list',
  displayName: 'Throwing List',
  version: '1.0.0',
  async detect() { return true; },
  async listSessions() { throw new Error('listSessions boom'); },
  async listProjects() { return []; },
  async parseSession() { throw new Error('unused'); },
};
`,
      'utf8',
    );

    const throwingFactoryPath = path.join(pluginsDir, 'throwing-factory.mjs');
    await writeFile(
      throwingFactoryPath,
      `
export function createPlugin() {
  throw new Error('factory boom');
}
`,
      'utf8',
    );

    const badPkgDir = path.join(pluginsDir, 'bad-pkg');
    await mkdir(badPkgDir, { recursive: true });
    await writeFile(path.join(badPkgDir, 'package.json'), '{ invalid json', 'utf8');

    const registry = new PluginRegistry();
    registry.register(
      makeMockPlugin('healthy', {
        sessions: [
          {
            id: 'healthy-1',
            agent: 'healthy',
            title: 'Healthy session',
            cwd: '/workspace/ok',
            updatedAt: '2026-12-07T14:00:00Z',
            sourcePath: '/tmp/healthy-1.jsonl',
          },
        ],
      }),
    );

    await expect(registry.loadExternalDir(pluginsDir)).resolves.toBeUndefined();

    // syntax-error, missing-parse, throwing-factory, and bad-pkg failed during loadExternalDir
    expect(registry.get('missing-parse')).toBeUndefined();
    expect(registry.loadErrors.some((e) => e.source === syntaxBadPath)).toBe(true);
    expect(registry.loadErrors.some((e) => e.source === missingParsePath)).toBe(true);
    expect(
      registry.loadErrors.some(
        (e) => e.source === throwingFactoryPath && e.message.includes('factory boom'),
      ),
    ).toBe(true);
    expect(registry.loadErrors.some((e) => e.source === badPkgDir)).toBe(true);

    // listPlugins isolates throwing detect()
    const statuses = await registry.listPlugins();
    const throwingDetectStatus = statuses.find((s) => s.id === 'throwing-detect');
    expect(throwingDetectStatus).toMatchObject({
      id: 'throwing-detect',
      detected: false,
      error: 'detect boom',
    });

    // listAllSessions isolates both throwing detect() and throwing listSessions()
    const sessions = await registry.listAllSessions();
    expect(sessions.map((s) => s.id)).toEqual(['healthy-1']);

    expect(
      registry.loadErrors.some(
        (e) => e.source === throwingDetectPath && e.message.includes('detect boom'),
      ),
    ).toBe(true);
    expect(
      registry.loadErrors.some(
        (e) => e.source === throwingListPath && e.message.includes('listSessions boom'),
      ),
    ).toBe(true);
  });

  it('rejects duplicate plugin IDs, keeping the first registered plugin and recording an error', async () => {
    const pluginsDir = await makeTempDir();
    const dupPath = path.join(pluginsDir, 'dup.mjs');
    await writeFile(
      dupPath,
      `
export default {
  id: 'codex',
  displayName: 'Duplicate Codex',
  version: '9.9.9',
  async detect() { return true; },
  async listSessions() { return []; },
  async listProjects() { return []; },
  async parseSession(sessionId) {
    return {
      meta: { agent: 'codex', sessionId, cwd: '/', sourcePath: '/dup', parserVersion: '9.9.9' },
      nodes: [],
    };
  },
};
`,
      'utf8',
    );

    const registry = new PluginRegistry();
    const first = makeMockPlugin('codex', { displayName: 'Original Codex', version: '1.0.0' });
    const second = makeMockPlugin('codex', { displayName: 'Second Builtin Codex', version: '2.0.0' });

    expect(registry.register(first)).toBe(true);
    expect(registry.register(second, 'builtin-2')).toBe(false);
    await registry.loadExternalDir(pluginsDir);

    expect(registry.get('codex')).toBe(first);
    expect(registry.get('codex')?.displayName).toBe('Original Codex');
    expect(registry.loadErrors).toHaveLength(2);
    expect(registry.loadErrors[0]).toMatchObject({
      source: 'builtin-2',
    });
    expect(registry.loadErrors[0]?.message).toContain('codex');
    expect(registry.loadErrors[1]).toMatchObject({
      source: dupPath,
    });
    expect(registry.loadErrors[1]?.message).toContain('codex');
  });

  it('treats a non-existent plugins directory as a clean no-op', async () => {
    const missingDir = path.join(os.tmpdir(), `agent-handoff-does-not-exist-${Date.now()}`);
    const registry = new PluginRegistry();

    await expect(registry.loadExternalDir(missingDir)).resolves.toBeUndefined();
    expect(registry.loadErrors).toEqual([]);
    expect(await registry.listPlugins()).toEqual([]);
  });

  it('rejects package.json main/exports entries that traverse outside the plugin directory', async () => {
    const rootDir = await makeTempDir();
    const pluginsDir = path.join(rootDir, 'plugins');
    const escapingPkgDir = path.join(pluginsDir, 'escaping-plugin');
    await mkdir(escapingPkgDir, { recursive: true });

    // Place a valid plugin outside pluginsDir that traversal would otherwise reach
    await writeFile(
      path.join(rootDir, 'outside.mjs'),
      `
export default {
  id: 'escaped',
  displayName: 'Escaped',
  version: '1.0.0',
  async detect() { return true; },
  async listSessions() { return []; },
  async listProjects() { return []; },
  async parseSession(sessionId) {
    return { meta: { agent: 'escaped', sessionId, cwd: '/', sourcePath: '/out', parserVersion: '1.0.0' }, nodes: [] };
  },
};
`,
      'utf8',
    );

    await writeFile(
      path.join(escapingPkgDir, 'package.json'),
      JSON.stringify({ name: 'escaping-plugin', main: '../../outside.mjs' }),
      'utf8',
    );

    const registry = new PluginRegistry();
    await registry.loadExternalDir(pluginsDir);

    expect(registry.get('escaped')).toBeUndefined();
    expect(
      registry.loadErrors.some(
        (e) => e.source === escapingPkgDir && e.message.toLowerCase().includes('escape'),
      ),
    ).toBe(true);
  });

  it('guards malformed SessionSummary fields and non-array listSessions results without throwing TypeError', async () => {
    const registry = new PluginRegistry();

    registry.register({
      id: 'partial-fields',
      displayName: 'Partial Fields',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () =>
        [
          {
            id: 'partial-1',
            agent: undefined,
            title: null,
            cwd: 42,
            updatedAt: '2026-12-07T10:00:00Z',
          },
          {
            id: 'valid-1',
            agent: 'partial-fields',
            title: 'Match this query',
            cwd: '/workspace/app',
            updatedAt: '2026-12-07T11:00:00Z',
            sourcePath: '/tmp/valid-1.jsonl',
          },
        ] as unknown as SessionSummary[],
      listProjects: async () => [],
      parseSession: async (sessionId: string) => ({
        meta: { agent: 'partial-fields', sessionId, cwd: '/', sourcePath: '/', parserVersion: '1.0.0' },
        nodes: [],
      }),
    });

    registry.register(
      {
        id: 'malformed-id',
        displayName: 'Malformed ID',
        version: '1.0.0',
        detect: async () => true,
        listSessions: async () => [{ id: 123, cwd: null, title: null }] as unknown as SessionSummary[],
        listProjects: async () => [],
        parseSession: async (sessionId: string) => ({
          meta: { agent: 'malformed-id', sessionId, cwd: '/', sourcePath: '/', parserVersion: '1.0.0' },
          nodes: [],
        }),
      },
      'malformed-source',
    );

    const sessions = await registry.listAllSessions({ cwd: '/workspace/app', query: 'match' });
    expect(sessions.map((s) => s.id)).toEqual(['valid-1']);
    expect(registry.loadErrors.some((e) => e.source === 'malformed-source')).toBe(true);
  });

  it('does not forward limit to plugin.listSessions() and applies limit only after merging and sorting', async () => {
    const registry = new PluginRegistry();
    const receivedOpts: Array<{ cwd?: string; query?: string; limit?: number }> = [];

    registry.register({
      id: 'plugin-a',
      displayName: 'Plugin A',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async (opts) => {
        receivedOpts.push({ ...opts });
        const all: SessionSummary[] = [
          {
            id: 'a-old',
            agent: 'plugin-a',
            title: 'Task old',
            cwd: '/workspace/app',
            updatedAt: '2026-12-07T09:00:00Z',
            sourcePath: '/tmp/a-old.jsonl',
          },
          {
            id: 'a-newest',
            agent: 'plugin-a',
            title: 'Task newest',
            cwd: '/workspace/app',
            updatedAt: '2026-12-07T16:00:00Z',
            sourcePath: '/tmp/a-newest.jsonl',
          },
        ];
        // Simulate a plugin that slices if limit is provided
        return opts?.limit !== undefined ? all.slice(0, opts.limit) : all;
      },
      listProjects: async () => [],
      parseSession: async (sessionId: string) => ({
        meta: { agent: 'plugin-a', sessionId, cwd: '/workspace/app', sourcePath: '/', parserVersion: '1.0.0' },
        nodes: [],
      }),
    });

    registry.register({
      id: 'plugin-b',
      displayName: 'Plugin B',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async (opts) => {
        receivedOpts.push({ ...opts });
        return [
          {
            id: 'b-mid',
            agent: 'plugin-b',
            title: 'Task mid',
            cwd: '/workspace/app',
            updatedAt: '2026-12-07T12:00:00Z',
            sourcePath: '/tmp/b-mid.jsonl',
          },
        ];
      },
      listProjects: async () => [],
      parseSession: async (sessionId: string) => ({
        meta: { agent: 'plugin-b', sessionId, cwd: '/workspace/app', sourcePath: '/', parserVersion: '1.0.0' },
        nodes: [],
      }),
    });

    const top = await registry.listAllSessions({
      cwd: '/workspace/app',
      query: 'task',
      limit: 1,
    });

    expect(receivedOpts).toEqual([
      { cwd: '/workspace/app', query: 'task' },
      { cwd: '/workspace/app', query: 'task' },
    ]);
    expect(top.map((s) => s.id)).toEqual(['a-newest']);
  });

  it('listAllProjects aggregates projects sorted by order asc then name, filters by agent, and isolates errors into loadErrors', async () => {
    const registry = new PluginRegistry();

    registry.register(
      makeMockPlugin('codex', {
        projects: [
          { id: 'p-z', agent: 'codex', name: 'Zeta', order: 2 },
          { id: 'p-un', agent: 'codex', name: 'Alpha Unordered' },
          { id: 'p-a', agent: 'codex', name: 'Alpha', order: 0 },
        ],
      }),
    );
    registry.register(
      makeMockPlugin('dsh', {
        projects: [
          { id: 'p-dsh', agent: 'dsh', name: 'Beta DSH', order: 1 },
        ],
      }),
    );
    registry.register(
      makeMockPlugin('undetected', {
        detected: false,
        projects: [{ id: 'p-hidden', agent: 'undetected', name: 'Hidden', order: 0 }],
      }),
    );
    registry.register(
      makeMockPlugin('broken-proj', {
        projects: async () => {
          throw new Error('listProjects boom');
        },
      }),
      'broken-proj-src',
    );

    const all = await registry.listAllProjects();
    expect(all.map((p) => `${p.agent}:${p.id}:${p.order ?? 'none'}`)).toEqual([
      'codex:p-a:0',
      'dsh:p-dsh:1',
      'codex:p-z:2',
      'codex:p-un:none',
    ]);

    const codexOnly = await registry.listAllProjects({ agent: 'codex' });
    expect(codexOnly.map((p) => p.id)).toEqual(['p-a', 'p-z', 'p-un']);

    expect(
      registry.loadErrors.some(
        (e) => e.source === 'broken-proj-src' && e.message.includes('listProjects boom'),
      ),
    ).toBe(true);
  });
});
