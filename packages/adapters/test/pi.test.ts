import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentPluginSchema, mergeSession } from '@agent-handoff/core';
import { createPiPlugin } from '../src/index.js';

const failingJsonlPath = vi.hoisted(() => ({ current: undefined as string | undefined }));

vi.mock('../src/shared/jsonl.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/jsonl.js')>();
  return {
    ...actual,
    readJsonlSafe: async (filePath: string) => {
      if (failingJsonlPath.current && path.resolve(filePath) === path.resolve(failingJsonlPath.current)) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${filePath}'`), {
          code: 'ENOENT',
        });
      }
      return actual.readJsonlSafe(filePath);
    },
  };
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  failingJsonlPath.current = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('createPiPlugin', () => {
  it('discovers sessions under sessions/*/*.jsonl and settings.json sessionDir, parses thinking/toolCall/toolResult/system, and records malformed JSONL loss', async () => {
    const piDir = await makeTempDir('ah-pi-');
    const projSessionsDir = path.join(piDir, 'sessions', '--workspace-pi-app--');
    const extraSessionDir = path.join(piDir, 'custom-sessions');
    await mkdir(projSessionsDir, { recursive: true });
    await mkdir(extraSessionDir, { recursive: true });

    await writeFile(
      path.join(piDir, 'settings.json'),
      JSON.stringify({ sessionDir: extraSessionDir }),
      'utf8',
    );

    const sess1Id = 'pi-sess-1';
    const sess1Lines = [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: sess1Id,
        cwd: '/workspace/pi-app',
        timestamp: '2026-12-13T01:00:00.000Z',
        title: 'Initial Header Title',
      }),
      JSON.stringify({
        type: 'title_change',
        id: 'tc-1',
        parentId: null,
        title: 'Implement Pi Adapter',
        timestamp: '2026-12-13T01:00:01.000Z',
      }),
      JSON.stringify({
        type: 'message',
        id: 'sys-1',
        parentId: 'tc-1',
        timestamp: '2026-12-13T01:00:01.500Z',
        message: {
          role: 'system',
          content: [{ type: 'text', text: 'You are Pi coding agent.' }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'u-1',
        parentId: 'sys-1',
        timestamp: '2026-12-13T01:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Inspect package.json' }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-1',
        parentId: 'u-1',
        timestamp: '2026-12-13T01:00:03.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [
            { type: 'thinking', thinking: 'Reading package.json to check dependencies.' },
            { type: 'text', text: 'Let me read package.json.' },
            {
              type: 'toolCall',
              id: 'call_pi_1',
              name: 'read',
              arguments: { path: 'package.json' },
            },
          ],
          usage: { input: 200, output: 50, cacheRead: 100, cacheWrite: 20 },
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'tr-1',
        parentId: 'a-1',
        timestamp: '2026-12-13T01:00:04.000Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_pi_1',
          isError: false,
          content: [{ type: 'text', text: '{"name":"pi-app"}' }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a-2',
        parentId: 'tr-1',
        timestamp: '2026-12-13T01:00:05.000Z',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-5',
          content: [{ type: 'text', text: 'Package name is pi-app.' }],
          usage: { input: 100, output: 20, cacheRead: 250, cacheWrite: 0 },
        },
      }),
      '{malformed pi json',
    ];
    await writeFile(
      path.join(projSessionsDir, `2026-12-13T01-00-00_${sess1Id}.jsonl`),
      sess1Lines.join('\n'),
      'utf8',
    );

    // Extra session in settings.json sessionDir
    await writeFile(
      path.join(extraSessionDir, '2026-12-13T02-00-00_pi-extra.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          id: 'pi-extra',
          cwd: '/workspace/pi-extra',
          timestamp: '2026-12-13T02:00:00.000Z',
        }),
        JSON.stringify({
          type: 'message',
          id: 'eu-1',
          parentId: null,
          timestamp: '2026-12-13T02:00:01.000Z',
          message: { role: 'user', content: 'Extra dir session' },
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createPiPlugin({ rootDir: piDir });
    expect(AgentPluginSchema.safeParse(plugin).success).toBe(true);
    expect(await plugin.detect()).toBe(true);
    expect(await createPiPlugin({ rootDir: path.join(piDir, 'missing') }).detect()).toBe(false);

    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(2);
    const s1 = sessions.find((s) => s.id === sess1Id);
    expect(s1).toMatchObject({
      id: sess1Id,
      agent: 'pi',
      title: 'Implement Pi Adapter',
      cwd: '/workspace/pi-app',
      projectName: 'pi-app',
      pendingCallCount: 0,
    });
    expect(s1?.tokenUsage?.total).toEqual({
      input: 300,
      output: 70,
      cacheRead: 350,
      cacheWrite: 20,
    });

    const graph = await plugin.parseSession(sess1Id);
    expect(graph.losses).toEqual([
      expect.objectContaining({
        stage: 'parse',
        code: 'MALFORMED_JSONL',
        count: 1,
      }),
    ]);

    const merged = mergeSession(graph);
    expect(merged.mainChain[0]).toMatchObject({
      kind: 'notice',
      text: '[系统提示词 · system]\nYou are Pi coding agent.',
    });
    const call = merged.mainChain.find((i) => i.kind === 'call');
    expect(call).toMatchObject({
      tool: 'read',
      toolRaw: 'read',
      status: 'ok',
      result: '{"name":"pi-app"}',
    });
    const firstAssistant = merged.mainChain.find((i) => i.kind === 'assistant');
    expect(firstAssistant?.thinking).toBe('Reading package.json to check dependencies.');
    expect(firstAssistant?.text).toBe('Let me read package.json.');
  });

  it('supports 2-level compaction with firstKeptEntryId retaining recent messages active after compaction', async () => {
    const piDir = await makeTempDir('ah-pi-compact-');
    const projSessionsDir = path.join(piDir, 'sessions', 'proj');
    await mkdir(projSessionsDir, { recursive: true });

    const sessId = 'pi-compact-2lvl';
    const lines = [
      JSON.stringify({
        type: 'session',
        id: sessId,
        cwd: '/workspace/pi-compact',
        timestamp: '2026-12-13T03:00:00.000Z',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-13T03:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Turn 1' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-12-13T03:00:02.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'u2',
        parentId: 'a1',
        timestamp: '2026-12-13T03:00:03.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Kept recent Q1' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a2',
        parentId: 'u2',
        timestamp: '2026-12-13T03:00:04.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Kept recent A1' }] },
      }),
      JSON.stringify({
        type: 'compaction',
        id: 'cmp-1',
        parentId: 'a2',
        timestamp: '2026-12-13T03:00:05.000Z',
        summary: 'Summary level 1: covered Turn 1.',
        firstKeptEntryId: 'u2',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u3',
        parentId: 'cmp-1',
        timestamp: '2026-12-13T03:00:06.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Turn 3' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a3',
        parentId: 'u3',
        timestamp: '2026-12-13T03:00:07.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 3' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'u4',
        parentId: 'a3',
        timestamp: '2026-12-13T03:00:08.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Kept recent Q2' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a4',
        parentId: 'u4',
        timestamp: '2026-12-13T03:00:09.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Kept recent A2' }] },
      }),
      JSON.stringify({
        type: 'compaction',
        id: 'cmp-2',
        parentId: 'a4',
        timestamp: '2026-12-13T03:00:10.000Z',
        summary: 'Summary level 2: covered Turn 1..3.',
        firstKeptEntryId: 'u4',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u5',
        parentId: 'cmp-2',
        timestamp: '2026-12-13T03:00:11.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Turn 5' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a5',
        parentId: 'u5',
        timestamp: '2026-12-13T03:00:12.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 5' }] },
      }),
    ];

    await writeFile(
      path.join(projSessionsDir, `2026-12-13T03-00-00_${sessId}.jsonl`),
      lines.join('\n'),
      'utf8',
    );

    const plugin = createPiPlugin({ rootDir: piDir });
    const list = await plugin.listSessions();
    expect(list[0]?.hasCompaction).toBe(true);

    const graph = await plugin.parseSession(sessId);
    const merged = mergeSession(graph);

    expect(merged.preCompactionHistory).toHaveLength(2);
    expect(merged.preCompactionHistory[0]).toMatchObject({
      index: 1,
      summary: 'Summary level 1: covered Turn 1.',
    });
    expect(merged.preCompactionHistory[0].items.map((i) => i.text)).toEqual(['Turn 1', 'Reply 1']);

    expect(merged.preCompactionHistory[1]).toMatchObject({
      index: 2,
      summary: 'Summary level 2: covered Turn 1..3.',
    });
    expect(merged.preCompactionHistory[1].items[0].kind).toBe('compact');
    expect(merged.preCompactionHistory[1].items.slice(1).map((i) => i.text)).toEqual([
      'Kept recent Q1',
      'Kept recent A1',
      'Turn 3',
      'Reply 3',
    ]);

    expect(merged.mainChain[0].kind).toBe('compact');
    expect(merged.mainChain.slice(1).map((i) => i.text)).toEqual([
      'Kept recent Q2',
      'Kept recent A2',
      'Turn 5',
      'Reply 5',
    ]);
  });

  it('discovers nested pi-subagents session.jsonl, excludes from top-level, and links subagent/delegate/task calls bidirectionally', async () => {
    const piDir = await makeTempDir('ah-pi-sub-');
    const projSessionsDir = path.join(piDir, 'sessions', 'proj');
    const parentStemName = '2026-12-13T04-00-00_pi-parent-1';
    const parentFile = path.join(projSessionsDir, `${parentStemName}.jsonl`);
    const sub1File = path.join(projSessionsDir, parentStemName, 'run-abc', 'run-0', 'session.jsonl');
    const sub2File = path.join(projSessionsDir, parentStemName, 'run-def', 'run-0', 'session.jsonl');
    await mkdir(path.dirname(sub1File), { recursive: true });
    await mkdir(path.dirname(sub2File), { recursive: true });

    await writeFile(
      parentFile,
      [
        JSON.stringify({
          type: 'session',
          id: 'pi-parent-1',
          cwd: '/workspace/pi-sub',
          timestamp: '2026-12-13T04:00:00.000Z',
        }),
        JSON.stringify({
          type: 'message',
          id: 'pu-1',
          parentId: null,
          timestamp: '2026-12-13T04:00:01.000Z',
          message: { role: 'user', content: 'Delegate research and review' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'pa-1',
          parentId: 'pu-1',
          timestamp: '2026-12-13T04:00:02.000Z',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-5',
            content: [
              {
                type: 'toolCall',
                id: 'call_sub_1',
                name: 'subagent',
                arguments: { agent: 'researcher', task: 'Analyze module A' },
              },
              {
                type: 'toolCall',
                id: 'call_del_2',
                name: 'delegate',
                arguments: { role: 'reviewer', task: 'Review module B' },
              },
            ],
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'ptr-1',
          parentId: 'pa-1',
          timestamp: '2026-12-13T04:00:05.000Z',
          message: {
            role: 'toolResult',
            toolCallId: 'call_sub_1',
            content: [{ type: 'text', text: 'Subagent researcher finished.' }],
            details: { results: [{ sessionFile: sub1File }] },
            // Subagent aggregate usage on toolResult should NOT double-count parsed child subagent
            usage: { input: 999, output: 999, cacheRead: 0, cacheWrite: 0 },
          },
        }),
        JSON.stringify({
          type: 'message',
          id: 'ptr-2',
          parentId: 'ptr-1',
          timestamp: '2026-12-13T04:00:06.000Z',
          message: {
            role: 'toolResult',
            toolCallId: 'call_del_2',
            content: [{ type: 'text', text: 'Subagent pi-sub-2 completed.' }],
          },
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      sub1File,
      [
        JSON.stringify({
          type: 'session',
          id: 'pi-sub-1',
          cwd: '/workspace/pi-sub',
          parentSession: parentFile,
          timestamp: '2026-12-13T04:00:02.500Z',
        }),
        JSON.stringify({
          type: 'message',
          id: 'su1',
          parentId: null,
          timestamp: '2026-12-13T04:00:03.000Z',
          message: { role: 'user', content: 'Analyze module A' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'sa1',
          parentId: 'su1',
          timestamp: '2026-12-13T04:00:04.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Module A analysis complete.' }] },
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      sub2File,
      [
        JSON.stringify({
          type: 'session',
          id: 'pi-sub-2',
          cwd: '/workspace/pi-sub',
          parentSession: 'pi-parent-1',
          timestamp: '2026-12-13T04:00:02.600Z',
        }),
        JSON.stringify({
          type: 'message',
          id: 'su2',
          parentId: null,
          timestamp: '2026-12-13T04:00:03.500Z',
          message: { role: 'user', content: 'Review module B' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'sa2',
          parentId: 'su2',
          timestamp: '2026-12-13T04:00:04.500Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Module B looks good.' }] },
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createPiPlugin({ rootDir: piDir });
    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'pi-parent-1',
      subagentCount: 2,
    });
    // Ensure subagent toolResult usage was not double-counted
    expect(list[0].tokenUsage).toBeUndefined();

    const graph = await plugin.parseSession('pi-parent-1');
    const merged = mergeSession(graph);

    const call1 = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'call_sub_1');
    const call2 = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'call_del_2');
    expect(call1?.subagentId).toBe('pi-sub-1');
    expect(call2?.subagentId).toBe('pi-sub-2');

    const sub1 = merged.subagents.find((s) => s.id === 'pi-sub-1');
    const sub2 = merged.subagents.find((s) => s.id === 'pi-sub-2');
    expect(sub1).toMatchObject({
      id: 'pi-sub-1',
      role: 'researcher',
      task: 'Analyze module A',
      spawnCallId: 'call_sub_1',
      spawnAnchorId: call1?.anchorId,
      status: 'done',
    });
    expect(sub2).toMatchObject({
      id: 'pi-sub-2',
      role: 'reviewer',
      task: 'Review module B',
      spawnCallId: 'call_del_2',
      spawnAnchorId: call2?.anchorId,
      status: 'done',
    });
  });

  it('listProjects returns distinct non-temp cwd workspaces and handles branch_summary + entry tree forks', async () => {
    const piDir = await makeTempDir('ah-pi-proj-');
    const sessDir = path.join(piDir, 'sessions', 'proj');
    await mkdir(sessDir, { recursive: true });

    await writeFile(
      path.join(sessDir, '2026-12-13T05-00-00_pi-alpha.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          id: 'pi-alpha',
          cwd: '/workspace/alpha-repo',
          timestamp: '2026-12-13T05:00:00.000Z',
        }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: '2026-12-13T05:00:01.000Z',
          message: { role: 'user', content: 'Root turn' },
        }),
        JSON.stringify({
          type: 'message',
          id: 'u-old',
          parentId: 'u1',
          timestamp: '2026-12-13T05:00:02.000Z',
          message: { role: 'user', content: 'Old branch' },
        }),
        JSON.stringify({
          type: 'branch_summary',
          id: 'bs-1',
          parentId: 'u1',
          timestamp: '2026-12-13T05:00:03.000Z',
          summary: 'Abandoned branch summary.',
        }),
        JSON.stringify({
          type: 'message',
          id: 'u-new',
          parentId: 'bs-1',
          timestamp: '2026-12-13T05:00:04.000Z',
          message: { role: 'user', content: 'New branch turn' },
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(sessDir, '2026-12-13T05-01-00_pi-temp.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          id: 'pi-temp',
          cwd: '/tmp/ephemeral-pi',
          timestamp: '2026-12-13T05:01:00.000Z',
        }),
        JSON.stringify({
          type: 'message',
          id: 'tu-1',
          parentId: null,
          timestamp: '2026-12-13T05:01:01.000Z',
          message: { role: 'user', content: 'Temp run' },
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createPiPlugin({ rootDir: piDir });
    const projects = await plugin.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      agent: 'pi',
      name: 'alpha-repo',
      rootPaths: ['/workspace/alpha-repo'],
    });

    const graph = await plugin.parseSession('pi-alpha');
    const merged = mergeSession(graph);
    expect(merged.preCompactionHistory).toHaveLength(1);
    expect(merged.preCompactionHistory[0].summary).toBe('Abandoned branch summary.');
    expect(merged.abandonedBranches).toHaveLength(1);
    expect(merged.abandonedBranches[0].items.map((i) => i.text)).toEqual(['Old branch']);
  });

  it('resolves multi-compaction shadow boundary past prior compact node when firstKeptEntryId parentId is cmp-1', async () => {
    const piDir = await makeTempDir('ah-pi-multicomp-');
    const projSessionsDir = path.join(piDir, 'sessions', 'proj');
    await mkdir(projSessionsDir, { recursive: true });

    const sessId = 'pi-multi-cmp-shadow';
    const lines = [
      JSON.stringify({
        type: 'session',
        id: sessId,
        cwd: '/workspace/pi-multi',
        timestamp: '2026-12-13T06:00:00.000Z',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: null,
        timestamp: '2026-12-13T06:00:01.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Turn 1' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-12-13T06:00:02.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reply 1' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'u2',
        parentId: 'a1',
        timestamp: '2026-12-13T06:00:03.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Kept u2' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a2',
        parentId: 'u2',
        timestamp: '2026-12-13T06:00:04.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Kept a2' }] },
      }),
      JSON.stringify({
        type: 'compaction',
        id: 'cmp-1',
        parentId: 'a2',
        timestamp: '2026-12-13T06:00:05.000Z',
        summary: 'Summary 1',
        firstKeptEntryId: 'u2',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u3',
        parentId: 'cmp-1',
        timestamp: '2026-12-13T06:00:06.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Turn u3' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a3',
        parentId: 'u3',
        timestamp: '2026-12-13T06:00:07.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reply a3' }] },
      }),
      JSON.stringify({
        type: 'compaction',
        id: 'cmp-2',
        parentId: 'a3',
        timestamp: '2026-12-13T06:00:08.000Z',
        summary: 'Summary 2',
        firstKeptEntryId: 'u3',
      }),
      JSON.stringify({
        type: 'message',
        id: 'u4',
        parentId: 'cmp-2',
        timestamp: '2026-12-13T06:00:09.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'Turn u4' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a4',
        parentId: 'u4',
        timestamp: '2026-12-13T06:00:10.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'Reply a4' }] },
      }),
    ];

    await writeFile(
      path.join(projSessionsDir, `2026-12-13T06-00-00_${sessId}.jsonl`),
      lines.join('\n'),
      'utf8',
    );

    const plugin = createPiPlugin({ rootDir: piDir });
    const graph = await plugin.parseSession(sessId);
    const merged = mergeSession(graph);

    expect(merged.preCompactionHistory).toHaveLength(2);
    expect(merged.preCompactionHistory[0].items.map((i) => i.text)).toEqual(['Turn 1', 'Reply 1']);
    expect(merged.preCompactionHistory[1].items.map((i) => i.id)).toEqual(['cmp-1', 'u2', 'a2']);

    expect(merged.mainChain[0].id).toBe('cmp-2');
    expect(merged.mainChain.slice(1).map((i) => i.text)).toEqual([
      'Turn u3',
      'Reply a3',
      'Turn u4',
      'Reply a4',
    ]);
  });

  it('ignores PI_CODING_AGENT_SESSION_DIR when opts.rootDir is explicitly provided', async () => {
    const envSessionDir = await makeTempDir('ah-pi-env-');
    await writeFile(
      path.join(envSessionDir, '2026-12-13T06-10-00_env-sess.jsonl'),
      JSON.stringify({
        type: 'session',
        id: 'env-sess',
        cwd: '/workspace/env',
        timestamp: '2026-12-13T06:10:00.000Z',
      }),
      'utf8',
    );
    const missingRoot = path.join(os.tmpdir(), `ah-pi-missing-${Date.now()}`);
    const saved = process.env.PI_CODING_AGENT_SESSION_DIR;
    try {
      process.env.PI_CODING_AGENT_SESSION_DIR = envSessionDir;
      const plugin = createPiPlugin({ rootDir: missingRoot });
      expect(await plugin.detect()).toBe(false);
      expect(await plugin.listSessions()).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
      else process.env.PI_CODING_AGENT_SESSION_DIR = saved;
    }
  });

  it('skips unreadable or vanished jsonl files during scan without crashing listSessions or listProjects', async () => {
    const piDir = await makeTempDir('ah-pi-io-');
    const sessDir = path.join(piDir, 'sessions', 'proj');
    await mkdir(sessDir, { recursive: true });

    const goodFile = path.join(sessDir, '2026-12-13T06-20-00_good-pi.jsonl');
    const badFile = path.join(sessDir, '2026-12-13T06-21-00_bad-pi.jsonl');

    await writeFile(
      goodFile,
      [
        JSON.stringify({ type: 'session', id: 'good-pi', cwd: '/workspace/good-pi', timestamp: '2026-12-13T06:20:00.000Z' }),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Hello' } }),
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      badFile,
      JSON.stringify({ type: 'session', id: 'bad-pi', cwd: '/workspace/bad-pi', timestamp: '2026-12-13T06:21:00.000Z' }),
      'utf8',
    );

    failingJsonlPath.current = badFile;

    const plugin = createPiPlugin({ rootDir: piDir });
    const sessions = await plugin.listSessions();
    expect(sessions.map((s) => s.id)).toEqual(['good-pi']);

    const projects = await plugin.listProjects();
    expect(projects.map((p) => p.name)).toEqual(['good-pi']);
  });
});
