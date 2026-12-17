import { describe, expect, it } from 'vitest';
import { AgentPluginSchema, ManifestSchema, type AgentPlugin } from '@agent-handoff/core';

describe('AgentPluginSchema', () => {
  const validPlugin = {
    id: 'claude-code',
    displayName: 'Claude Code',
    version: '1.0.0',
    detect: async () => true,
    listSessions: async () => [],
    listProjects: async () => [],
    parseSession: async (sessionId: string) => ({
      meta: {
        agent: 'claude-code',
        sessionId,
        cwd: '/tmp/project',
        sourcePath: '/tmp/session.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [],
    }),
  };

  it('accepts a valid AgentPlugin object', () => {
    const result = AgentPluginSchema.safeParse(validPlugin);
    expect(result.success).toBe(true);
  });

  it('rejects empty id', () => {
    const result = AgentPluginSchema.safeParse({ ...validPlugin, id: '' });
    expect(result.success).toBe(false);
  });

  it('rejects empty displayName', () => {
    const result = AgentPluginSchema.safeParse({ ...validPlugin, displayName: '' });
    expect(result.success).toBe(false);
  });

  it('rejects non-string version', () => {
    const result = AgentPluginSchema.safeParse({ ...validPlugin, version: 123 });
    expect(result.success).toBe(false);
  });

  it('rejects non-function lifecycle methods', () => {
    expect(AgentPluginSchema.safeParse({ ...validPlugin, detect: true }).success).toBe(false);
    expect(AgentPluginSchema.safeParse({ ...validPlugin, listSessions: [] }).success).toBe(false);
    expect(AgentPluginSchema.safeParse({ ...validPlugin, listProjects: 'nope' }).success).toBe(false);
    expect(AgentPluginSchema.safeParse({ ...validPlugin, parseSession: null }).success).toBe(false);
  });

  it('preserves instance state and assigns parsed data directly to AgentPlugin', async () => {
    class StatefulPlugin implements AgentPlugin {
      id = 'stateful';
      displayName = 'Stateful Plugin';
      version = '0.1.0';
      privateFlag = true;

      async detect(): Promise<boolean> {
        return this.privateFlag;
      }

      async listSessions() {
        return [];
      }

      async listProjects() {
        return [];
      }

      async parseSession(sessionId: string) {
        return {
          meta: {
            agent: this.id,
            sessionId,
            cwd: '/tmp/project',
            sourcePath: '/tmp/session.jsonl',
            parserVersion: this.version,
          },
          nodes: [],
        };
      }
    }

    const instance = new StatefulPlugin();
    const result = AgentPluginSchema.safeParse(instance);
    expect(result.success).toBe(true);
    if (!result.success) return;

    const plugin: AgentPlugin = result.data;
    expect(await plugin.detect()).toBe(true);
    expect((result.data as StatefulPlugin).privateFlag).toBe(true);
  });
});

describe('ManifestSchema', () => {
  const validManifest = {
    format: 'agent-handoff/1' as const,
    exportedAt: '2026-12-07T07:00:00.000Z',
    source: {
      agent: 'claude-code',
      sessionId: 'sess-123',
      path: '/home/user/.claude/projects/foo/sess-123.jsonl',
      cwd: '/home/user/project',
      gitBranch: 'main',
      parserVersion: '0.1.0',
    },
    tree: {
      leaves: ['leaf-1', 'leaf-2'],
      chosenLeafId: 'leaf-1',
      branchCount: 2,
      compactionCount: 1,
    },
    subagents: [
      {
        id: 'sub-1',
        role: 'researcher',
        status: 'done' as const,
        dir: 'subagents/sub-1',
      },
    ],
    usage: {
      total: {
        input: 1000,
        output: 500,
        cacheRead: 200,
        cacheWrite: 100,
        costUsd: 0.05,
      },
      lastContextTokens: 800,
      subagentTokensIncluded: true,
    },
    losses: [
      {
        stage: 'compress' as never,
        code: 'TRUNCATED',
        message: 'Output truncated',
        count: 2,
      },
    ],
    verify: {
      ok: true,
      checks: [
        {
          name: 'anchor-integrity',
          passed: true,
          expected: 10,
          actual: 10,
        },
      ],
    },
  };

  it('accepts a valid full Manifest object', () => {
    const valid = {
      ...validManifest,
      losses: [
        {
          stage: 'render' as const,
          code: 'TRUNCATED',
          message: 'Output truncated',
          count: 2,
        },
      ],
    };
    const result = ManifestSchema.safeParse(valid);
    expect(result.success).toBe(true);
  });

  it('accepts a valid minimal Manifest without optional fields', () => {
    const minimal = {
      format: 'agent-handoff/1' as const,
      exportedAt: '2026-12-07T07:00:00.000Z',
      source: {
        agent: 'codex',
        sessionId: 'sess-1',
        path: '/tmp/sess-1.jsonl',
        cwd: '/tmp/proj',
        parserVersion: '0.1.0',
      },
      tree: {
        leaves: ['n1'],
        chosenLeafId: 'n1',
        branchCount: 1,
        compactionCount: 0,
      },
      subagents: [],
      losses: [],
      verify: {
        ok: true,
        checks: [],
      },
    };
    const result = ManifestSchema.safeParse(minimal);
    expect(result.success).toBe(true);
  });

  it('rejects unsupported format literal', () => {
    const result = ManifestSchema.safeParse({
      ...validManifest,
      losses: [],
      format: 'agent-handoff/2',
    });
    expect(result.success).toBe(false);
  });

  it('rejects empty source.cwd', () => {
    const result = ManifestSchema.safeParse({
      ...validManifest,
      losses: [],
      source: { ...validManifest.source, cwd: '' },
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid subagent status', () => {
    const result = ManifestSchema.safeParse({
      ...validManifest,
      losses: [],
      subagents: [{ id: 'sub-1', status: 'running', dir: 'subagents/sub-1' }],
    });
    expect(result.success).toBe(false);
  });

  it('rejects invalid loss stage', () => {
    const result = ManifestSchema.safeParse(validManifest);
    expect(result.success).toBe(false);
  });

  it('rejects missing required top-level fields', () => {
    const { verify: _removed, ...withoutVerify } = { ...validManifest, losses: [] };
    expect(ManifestSchema.safeParse(withoutVerify).success).toBe(false);
  });
});
