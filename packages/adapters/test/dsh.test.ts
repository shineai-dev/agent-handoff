import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentPluginSchema, mergeSession } from '@agent-handoff/core';
import { createDshPlugin } from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('createDshPlugin', () => {
  it('picks latest session.vN.jsonl, excludes subagents from top-level, pairs tool calls, and merges cleanly', async () => {
    const rootDir = await makeTempDir('ah-dsh-');
    const mainDir = path.join(rootDir, 'proj-hash', 'sess-1');
    const subDir = path.join(rootDir, 'proj-hash', 'sub-1');
    await mkdir(mainDir, { recursive: true });
    await mkdir(subDir, { recursive: true });

    const oldMain = [
      JSON.stringify({
        type: 'session',
        version: 1,
        id: 'sess-1',
        cwd: '/workspace/old',
        createdAt: 1765100000000,
      }),
      JSON.stringify({
        type: 'session/title',
        seq: 1,
        time: 1765100001000,
        data: { title: 'Old V1 Title' },
      }),
    ];
    await writeFile(path.join(mainDir, 'session.jsonl'), oldMain.join('\n'), 'utf8');

    const v2Main = [
      JSON.stringify({
        type: 'session',
        version: 2,
        id: 'sess-1',
        cwd: '/workspace/dsh-app',
        createdAt: 1765100000000,
        delegationDepth: 0,
      }),
      JSON.stringify({
        type: 'session/title',
        seq: 1,
        time: 1765100001000,
        data: { title: 'Implement Feature X' },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 1765100002000,
        data: {
          source: { kind: 'system' },
          content: [{ type: 'text', text: 'Runtime instructions' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 3,
        time: 1765100003000,
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Please add unit tests for Feature X' }],
        },
      }),
      JSON.stringify({
        type: 'tool/call',
        seq: 4,
        time: 1765100004000,
        data: {
          callId: 'dsh-call-1',
          name: 'read_file',
          arguments: JSON.stringify({ path: 'src/feature.ts' }),
        },
      }),
      JSON.stringify({
        type: 'tool/result',
        seq: 5,
        time: 1765100005000,
        data: {
          callId: 'dsh-call-1',
          output: 'export const featureX = () => 42;',
          isError: false,
        },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 6,
        time: 1765100006000,
        data: {
          reasoning: 'Read feature.ts and verified the implementation.',
          content: [{ type: 'text', text: 'Added unit tests for Feature X.' }],
          usage: {
            inputTokens: 900,
            outputTokens: 120,
            cacheReadTokens: 300,
            cacheWriteTokens: 50,
          },
        },
      }),
      '{malformed line',
    ];
    await writeFile(path.join(mainDir, 'session.v2.jsonl'), v2Main.join('\n'), 'utf8');

    const subLines = [
      JSON.stringify({
        type: 'session',
        version: 2,
        id: 'sub-1',
        cwd: '/workspace/dsh-app',
        createdAt: 1765100003500,
        parentSession: 'sess-1',
        delegationDepth: 1,
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1765100003600,
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Inspect edge cases' }],
        },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        time: 1765100004500,
        data: {
          content: [{ type: 'text', text: 'Edge cases look clean.' }],
        },
      }),
    ];
    await writeFile(path.join(subDir, 'session.v2.jsonl'), subLines.join('\n'), 'utf8');

    const plugin = createDshPlugin({ rootDir });
    expect(() => AgentPluginSchema.parse(plugin)).not.toThrow();
    expect(await plugin.detect()).toBe(true);

    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'sess-1',
      agent: 'dsh',
      title: 'Implement Feature X',
      cwd: '/workspace/dsh-app',
      subagentCount: 1,
      pendingCallCount: 0,
    });

    const graph = await plugin.parseSession('sess-1');
    expect(graph.meta.sourcePath).toBe(path.join(mainDir, 'session.v2.jsonl'));
    expect(graph.usage?.total).toEqual({
      input: 900,
      output: 120,
      cacheRead: 300,
      cacheWrite: 50,
    });
    expect(graph.losses).toEqual([
      {
        stage: 'parse',
        code: 'MALFORMED_JSONL',
        message: 'Skipped 1 malformed JSONL line(s)',
        count: 1,
      },
    ]);
    expect(graph.subagents).toHaveLength(1);
    expect(graph.subagents?.[0]?.id).toBe('sub-1');

    const normalized = mergeSession(graph);
    expect(
      normalized.mainChain.some(
        (n) => n.kind === 'notice' && n.text === '[上下文注入 · system]\nRuntime instructions',
      ),
    ).toBe(true);
    expect(
      normalized.mainChain.some(
        (n) => n.kind === 'user' && n.text === 'Please add unit tests for Feature X',
      ),
    ).toBe(true);
    const assistant = normalized.mainChain.find((n) => n.kind === 'assistant');
    expect(assistant?.thinking).toBe('Read feature.ts and verified the implementation.');
    expect(assistant?.text).toBe('Added unit tests for Feature X.');
    const call = normalized.mainChain.find((n) => n.kind === 'call');
    expect(call?.status).toBe('ok');
    expect(call?.result).toBe('export const featureX = () => 42;');
    expect(normalized.subagents).toHaveLength(1);
    expect(normalized.subagents[0]?.status).toBe('done');
  });

  it('handles forkOf via session/end-seed, zstd decompression, and corrupt zstd LossEntry gracefully', async () => {
    const rootDir = await makeTempDir('ah-dsh-edge-');
    const forkDir = path.join(rootDir, 'proj-hash', 'sess-fork');
    const badZstdDir = path.join(rootDir, 'proj-hash', 'sess-badz');
    await mkdir(forkDir, { recursive: true });
    await mkdir(badZstdDir, { recursive: true });

    const forkLines = [
      JSON.stringify({
        type: 'session',
        version: 2,
        id: 'sess-fork',
        cwd: '/workspace/forked',
        createdAt: 1765100010000,
        parentSession: 'sess-origin',
        delegationDepth: 0,
        isSeeded: true,
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1765100010100,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Seeded prompt' }] },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        time: 1765100010200,
        data: {
          content: [{ type: 'text', text: 'Seeded reply' }],
          usage: { inputTokens: 500, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      }),
      JSON.stringify({
        type: 'session/end-seed',
        seq: 3,
        time: 1765100010300,
        data: { inherited: true },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 4,
        time: 1765100010400,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'New follow-up' }] },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 5,
        time: 1765100010500,
        data: {
          content: [{ type: 'text', text: 'New reply' }],
          usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 10, cacheWriteTokens: 0 },
        },
      }),
    ].join('\n');

    if (typeof zlib.zstdCompressSync === 'function') {
      const compressed = zlib.zstdCompressSync(Buffer.from(forkLines, 'utf8'));
      const oldTime = new Date(1765100000000);
      await writeFile(path.join(forkDir, 'session.v2.jsonl'), '{}', 'utf8');
      await utimes(path.join(forkDir, 'session.v2.jsonl'), oldTime, oldTime);
      await writeFile(path.join(forkDir, 'session.v2.jsonl.zstd'), compressed);
    } else {
      await writeFile(path.join(forkDir, 'session.v2.jsonl'), forkLines, 'utf8');
    }

    await writeFile(path.join(badZstdDir, 'session.v2.jsonl.zstd'), Buffer.from('not-valid-zstd'));

    const plugin = createDshPlugin({ rootDir });
    const list = await plugin.listSessions();
    const forkSummary = list.find((s) => s.id === 'sess-fork');
    expect(forkSummary?.forkOf).toBe('sess-origin');

    const forkGraph = await plugin.parseSession('sess-fork');
    expect(forkGraph.meta.forkOf).toBe('sess-origin');
    expect(forkGraph.usage?.total).toEqual({
      input: 100,
      output: 20,
      cacheRead: 10,
      cacheWrite: 0,
    });

    const badGraph = await plugin.parseSession('sess-badz');
    expect(badGraph.losses?.some((l) => l.stage === 'parse' && l.code === 'ZSTD_UNSUPPORTED')).toBe(
      true,
    );
  });

  it('parses DSH v4 system/message, non-user context injections, nested assistant/message, and tool/result message.toolCallId', async () => {
    const rootDir = await makeTempDir('ah-dsh-v4-');
    const sessDir = path.join(rootDir, 'proj-hash', 'sess-v4');
    await mkdir(sessDir, { recursive: true });

    const v4Lines = [
      JSON.stringify({
        type: 'session',
        version: 4,
        id: 'sess-v4',
        cwd: '/workspace/dsh-v4',
        createdAt: 1765100020000,
      }),
      JSON.stringify({
        type: 'system/message',
        seq: 1,
        time: 1765100020100,
        data: {
          message: {
            role: 'system',
            content: [{ type: 'text', text: 'You are DeepSeek Harness.' }],
          },
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 2,
        time: 1765100020200,
        data: {
          source: { kind: 'runtime-context' },
          content: [{ type: 'text', text: 'OS=Windows' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 3,
        time: 1765100020250,
        data: {
          source: { kind: 'skill-invocation', name: 'brainstorming' },
          content: [{ type: 'text', text: 'Skill body' }],
        },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 4,
        time: 1765100020300,
        data: {
          source: { kind: 'user' },
          content: [{ type: 'text', text: 'Run git status please' }],
        },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 5,
        time: 1765100020400,
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'reasoning', text: 'Let me inspect the repository status.' },
              { type: 'text', text: 'Checking git status now.' },
            ],
          },
        },
      }),
      JSON.stringify({
        type: 'tool/call',
        seq: 6,
        time: 1765100020500,
        data: {
          callId: 'call_v4_1',
          name: 'bash',
          arguments: JSON.stringify({ command: 'git status' }),
        },
      }),
      JSON.stringify({
        type: 'tool/result',
        seq: 7,
        time: 1765100020600,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            source: { kind: 'tool', callId: 'call_v4_1' },
            toolCallId: 'call_v4_1',
            content: [{ type: 'text', text: 'On branch feat/v1' }],
            isError: false,
          },
        },
      }),
    ].join('\n');

    if (typeof zlib.zstdCompressSync === 'function') {
      const compressed = zlib.zstdCompressSync(Buffer.from(v4Lines, 'utf8'));
      await writeFile(path.join(sessDir, 'session.v4.jsonl.zstd'), compressed);
    } else {
      await writeFile(path.join(sessDir, 'session.v4.jsonl'), v4Lines, 'utf8');
    }

    const plugin = createDshPlugin({ rootDir });
    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'sess-v4',
      title: 'Run git status please',
      pendingCallCount: 0,
    });

    const graph = await plugin.parseSession('sess-v4');
    expect(
      graph.nodes.some(
        (n) =>
          n.kind === 'notice' &&
          n.rawType === 'system/message' &&
          n.text === '[系统提示词 · system]\nYou are DeepSeek Harness.',
      ),
    ).toBe(true);

    const merged = mergeSession(graph);
    expect(
      merged.mainChain.some(
        (n) =>
          n.kind === 'notice' &&
          n.text === '[系统提示词 · system]\nYou are DeepSeek Harness.',
      ),
    ).toBe(true);
    expect(
      merged.mainChain.some(
        (n) =>
          n.kind === 'notice' &&
          n.text === '[上下文注入 · runtime-context]\nOS=Windows',
      ),
    ).toBe(true);
    expect(
      merged.mainChain.some(
        (n) =>
          n.kind === 'notice' &&
          n.text === '[技能调用 · brainstorming]\nSkill body',
      ),
    ).toBe(true);

    const assistant = merged.mainChain.find((n) => n.kind === 'assistant');
    expect(assistant?.thinking).toBe('Let me inspect the repository status.');
    expect(assistant?.text).toBe('Checking git status now.');

    const call = merged.mainChain.find((n) => n.kind === 'call');
    expect(call?.status).toBe('ok');
    expect(call?.result).toBe('On branch feat/v1');
  });

  it('returns empty listProjects and leaves sessions unassigned when workspace.json does not exist', async () => {
    const rootDir = await makeTempDir('ah-dsh-projects-');
    const s1Dir = path.join(rootDir, 'h1', 'sess-1');
    const emptyDir = path.join(rootDir, 'h3', 'sess-empty');
    await mkdir(s1Dir, { recursive: true });
    await mkdir(emptyDir, { recursive: true });

    await writeFile(
      path.join(s1Dir, 'session.jsonl'),
      JSON.stringify({ type: 'session', version: 2, id: 'sess-1', cwd: '/workspace/my-repo', createdAt: 1765100000000 }),
      'utf8',
    );
    await writeFile(
      path.join(emptyDir, 'session.jsonl'),
      JSON.stringify({ type: 'session', version: 2, id: 'sess-empty', cwd: '', createdAt: 1765100002000 }),
      'utf8',
    );

    const plugin = createDshPlugin({ rootDir });
    const projects = await plugin.listProjects();
    expect(projects).toEqual([]);

    const sessions = await plugin.listSessions();
    const s1 = sessions.find((s) => s.id === 'sess-1');
    const sEmpty = sessions.find((s) => s.id === 'sess-empty');
    expect(s1?.projectId).toBeUndefined();
    expect(s1?.projectName).toBeUndefined();
    expect(sEmpty?.projectId).toBeUndefined();
    expect(sEmpty?.projectName).toBeUndefined();
  });

  it('groups registered workspace sessions from storages/workspace.json and leaves unregistered temp sessions unassigned', async () => {
    const dshHome = await makeTempDir('ah-dsh-ws-');
    const sessionsDir = path.join(dshHome, 'sessions');
    const storagesDir = path.join(dshHome, 'storages');
    await mkdir(storagesDir, { recursive: true });

    await writeFile(
      path.join(storagesDir, 'workspace.json'),
      JSON.stringify({
        global: {
          workspaceIds: ['ws-beta', 'ws-alpha'],
        },
        tables: {
          workspaces: {
            'ws-alpha': {
              path: 'C:\\Users\\alice\\Documents\\projects\\alpha',
              title: 'Alpha Workspace',
              sessionIds: ['sess-alpha-1'],
            },
            'ws-beta': {
              path: '/workspace/beta-repo',
              title: '',
              sessionIds: ['sess-beta-1'],
            },
          },
        },
      }),
      'utf8',
    );

    const writeSess = async (bucket: string, id: string, cwd: string, prompt: string) => {
      const dir = path.join(sessionsDir, bucket, id);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, 'session.jsonl'),
        [
          JSON.stringify({ type: 'session', version: 2, id, cwd, createdAt: 1765100000000 }),
          JSON.stringify({
            type: 'user/message',
            seq: 1,
            time: 1765100001000,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] },
          }),
        ].join('\n'),
        'utf8',
      );
    };

    await writeSess('h1', 'sess-alpha-1', 'C:\\Users\\alice\\Documents\\projects\\alpha', 'Alpha task');
    await writeSess('h2', 'sess-beta-1', '/workspace/beta-repo', 'Beta task');
    await writeSess('h3', 'sess-temp-probe', '/workspace/LearnAll', 'Probe session');

    const plugin = createDshPlugin({ rootDir: sessionsDir });
    const projects = await plugin.listProjects();
    expect(projects).toEqual([
      {
        id: 'ws-beta',
        agent: 'dsh',
        name: 'beta-repo',
        rootPaths: ['/workspace/beta-repo'],
        order: 0,
      },
      {
        id: 'ws-alpha',
        agent: 'dsh',
        name: 'Alpha Workspace',
        rootPaths: ['C:\\Users\\alice\\Documents\\projects\\alpha'],
        order: 1,
      },
    ]);

    const sessions = await plugin.listSessions();
    const byId = new Map(sessions.map((s) => [s.id, s]));

    expect(byId.get('sess-alpha-1')).toMatchObject({
      projectId: 'ws-alpha',
      projectName: 'Alpha Workspace',
    });
    expect(byId.get('sess-beta-1')).toMatchObject({
      projectId: 'ws-beta',
      projectName: 'beta-repo',
    });
    expect(byId.get('sess-temp-probe')?.projectId).toBeUndefined();
    expect(byId.get('sess-temp-probe')?.projectName).toBeUndefined();

    const alphaGraph = await plugin.parseSession('sess-alpha-1');
    expect(alphaGraph.meta.projectId).toBe('ws-alpha');
    expect(alphaGraph.meta.projectName).toBe('Alpha Workspace');

    const tempGraph = await plugin.parseSession('sess-temp-probe');
    expect(tempGraph.meta.projectId).toBeUndefined();
    expect(tempGraph.meta.projectName).toBeUndefined();
  });

  it('parses DSH v4 compaction/summary with shadowedSeqs, sets hasCompaction, and keeps retained tail active', async () => {
    const rootDir = await makeTempDir('ah-dsh-compact-');
    const sessDir = path.join(rootDir, 'proj-hash', 'sess-compact');
    await mkdir(sessDir, { recursive: true });

    const lines = [
      JSON.stringify({
        type: 'session',
        version: 4,
        id: 'sess-compact',
        cwd: '/workspace/dsh-compact',
        createdAt: 1765100030000,
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 1,
        time: 1765100030100,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Initial task' }] },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 2,
        time: 1765100030200,
        data: { content: [{ type: 'text', text: 'Initial answer' }] },
      }),
      JSON.stringify({
        type: 'user/message',
        seq: 3,
        time: 1765100030300,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Retained recent message' }] },
      }),
      JSON.stringify({
        type: 'compaction/summary',
        seq: 4,
        time: 1765100030400,
        data: {
          summary: [{ type: 'text', text: 'Compacted initial task and answer.' }],
          shadowedSeqs: [1, 2],
        },
      }),
      JSON.stringify({
        type: 'assistant/message',
        seq: 5,
        time: 1765100030500,
        data: { content: [{ type: 'text', text: 'Continuing from retained context.' }] },
      }),
    ].join('\n');

    await writeFile(path.join(sessDir, 'session.v4.jsonl'), lines, 'utf8');

    const plugin = createDshPlugin({ rootDir });
    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]?.hasCompaction).toBe(true);

    const graph = await plugin.parseSession('sess-compact');
    const merged = mergeSession(graph);
    expect(merged.preCompactionHistory).toHaveLength(1);
    expect(merged.preCompactionHistory[0].summary).toBe('Compacted initial task and answer.');
    expect(merged.preCompactionHistory[0].items.map((i) => i.text)).toEqual([
      'Initial task',
      'Initial answer',
    ]);
    expect(merged.mainChain.map((i) => i.kind)).toEqual(['compact', 'user', 'assistant']);
    expect(merged.mainChain[1].text).toBe('Retained recent message');
    expect(merged.mainChain[2].text).toBe('Continuing from retained context.');
  });

  it('cross-links delegate/subagent calls whose result mentions a child session ID after mergeSession', async () => {
    const rootDir = await makeTempDir('ah-dsh-bidir-');
    const parentDir = path.join(rootDir, 'proj-hash', 'dsh-parent-1');
    const childDir = path.join(rootDir, 'proj-hash', 'dsh-child-77');
    await mkdir(parentDir, { recursive: true });
    await mkdir(childDir, { recursive: true });

    await writeFile(
      path.join(parentDir, 'session.jsonl'),
      [
        JSON.stringify({ type: 'session', version: 4, id: 'dsh-parent-1', cwd: '/workspace/dsh', createdAt: 1765100040000 }),
        JSON.stringify({
          type: 'user/message',
          seq: 1,
          time: 1765100040100,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Delegate to worker' }] },
        }),
        JSON.stringify({
          type: 'tool/call',
          seq: 2,
          time: 1765100040200,
          data: { callId: 'dsh-del-1', name: 'delegate', arguments: JSON.stringify({ role: 'worker' }) },
        }),
        JSON.stringify({
          type: 'tool/result',
          seq: 3,
          time: 1765100040500,
          data: { callId: 'dsh-del-1', output: '{"sessionId":"dsh-child-77","done":true}' },
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(childDir, 'session.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          version: 4,
          id: 'dsh-child-77',
          cwd: '/workspace/dsh',
          createdAt: 1765100040250,
          parentSession: 'dsh-parent-1',
          delegationDepth: 1,
          role: 'worker',
        }),
        JSON.stringify({
          type: 'user/message',
          seq: 1,
          time: 1765100040300,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Do worker job' }] },
        }),
        JSON.stringify({
          type: 'assistant/message',
          seq: 2,
          time: 1765100040400,
          data: { content: [{ type: 'text', text: 'Worker job done' }] },
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createDshPlugin({ rootDir });
    const graph = await plugin.parseSession('dsh-parent-1');
    const merged = mergeSession(graph);

    const call = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'dsh-del-1');
    expect(call?.subagentId).toBe('dsh-child-77');
    expect(merged.subagents[0]).toMatchObject({
      id: 'dsh-child-77',
      spawnCallId: 'dsh-del-1',
      spawnAnchorId: '#call-1',
    });
  });

  it('links DSH v4 subagent tool/call via subagent/catalog and preserves role and task metadata', async () => {
    const rootDir = await makeTempDir('ah-dsh-catalog-');
    const parentDir = path.join(rootDir, 'proj-hash', 'dsh-parent-cat');
    const childId = '9f6a6b9b-1111-4222-8333-444455556666';
    const childDir = path.join(rootDir, 'proj-hash', childId);
    await mkdir(parentDir, { recursive: true });
    await mkdir(childDir, { recursive: true });

    await writeFile(
      path.join(parentDir, 'session.v4.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          version: 4,
          id: 'dsh-parent-cat',
          cwd: '/workspace/dsh',
          createdAt: 1765100050000,
        }),
        JSON.stringify({
          type: 'user/message',
          seq: 1,
          time: 1765100050100,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '查上海明天天气' }] },
        }),
        JSON.stringify({
          type: 'tool/call',
          seq: 2,
          time: 1765100050200,
          data: {
            name: 'subagent',
            callId: 'call_sub_cat_1',
            arguments: JSON.stringify({ agent: 'weather-scout', task: '查上海明天天气' }),
          },
        }),
        JSON.stringify({
          type: 'subagent/catalog',
          seq: 3,
          time: 1765100050250,
          data: {
            childId,
            name: 'weather-scout',
            label: '查上海明天天气',
          },
        }),
        JSON.stringify({
          type: 'tool/result',
          seq: 4,
          time: 1765100050500,
          data: {
            message: {
              toolCallId: 'call_sub_cat_1',
              content: [{ type: 'text', text: 'started subagent weather-scout' }],
            },
          },
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(childDir, 'session.v4.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          version: 4,
          id: childId,
          cwd: '/workspace/dsh',
          createdAt: 1765100050260,
          parentSession: 'dsh-parent-cat',
          delegationDepth: 1,
        }),
        JSON.stringify({
          type: 'user/message',
          seq: 1,
          time: 1765100050300,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fetch weather forecast' }] },
        }),
        JSON.stringify({
          type: 'assistant/message',
          seq: 2,
          time: 1765100050400,
          data: { content: [{ type: 'text', text: 'Sunny, 22C' }] },
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createDshPlugin({ rootDir });
    const graph = await plugin.parseSession('dsh-parent-cat');
    const merged = mergeSession(graph);

    const call = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'call_sub_cat_1');
    expect(call).toBeDefined();
    expect(call?.subagentId).toBe(childId);
    expect(call?.subagentIds).toContain(childId);

    const subagent = merged.subagents.find((s) => s.id === childId);
    expect(subagent).toBeDefined();
    expect(subagent).toMatchObject({
      id: childId,
      role: 'weather-scout',
      task: '查上海明天天气',
      spawnCallId: 'call_sub_cat_1',
      spawnAnchorId: call?.anchorId,
    });
  });
});
