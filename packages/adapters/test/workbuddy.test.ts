import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentPluginSchema, mergeSession } from '@agent-handoff/core';
import { createWorkbuddyPlugin } from '../src/index.js';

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

describe('createWorkbuddyPlugin', () => {
  it('discovers sessions, reads meta.json cwd fallback, excludes subagents from top-level, and parses OpenAI Agents SDK items', async () => {
    const rootDir = await makeTempDir('ah-wb-');
    const projDir = path.join(rootDir, 'proj-a');
    const subDir = path.join(projDir, 'sess-1', 'subagents');
    await mkdir(subDir, { recursive: true });

    await writeFile(
      path.join(projDir, 'sess-1.meta.json'),
      JSON.stringify({ cwd: '/workspace/proj-a' }),
      'utf8',
    );

    const mainLines = [
      JSON.stringify({
        type: 'ai-title',
        aiTitle: 'Refactor Auth Middleware',
        timestamp: 1765100000000,
        sessionId: 'sess-1',
      }),
      JSON.stringify({
        type: 'message',
        role: 'user',
        timestamp: 1765100001000,
        content: [
          {
            type: 'input_text',
            text: '<system-reminder>Context info</system-reminder>\n<user_query>Update auth middleware to verify JWTs</user_query>',
          },
        ],
      }),
      JSON.stringify({
        type: 'reasoning',
        timestamp: 1765100002000,
        content: [{ type: 'reasoning_text', text: 'Need to inspect src/auth.ts first.' }],
      }),
      JSON.stringify({
        type: 'function_call',
        timestamp: 1765100003000,
        callId: 'wb-call-1',
        name: 'read_file',
        arguments: JSON.stringify({ path: 'src/auth.ts' }),
        providerData: {
          messageId: 'msg-1',
          usage: {
            inputTokens: 1000,
            outputTokens: 50,
            inputTokensDetails: [{ cached_tokens: 400 }],
          },
        },
      }),
      JSON.stringify({
        type: 'function_call_result',
        timestamp: 1765100004000,
        callId: 'wb-call-1',
        output: { text: 'export function verifyJwt() {}' },
        is_error: false,
      }),
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        timestamp: 1765100005000,
        content: [{ type: 'output_text', text: 'I read src/auth.ts and verified the JWT handler.' }],
        providerData: {
          messageId: 'msg-1',
          model: 'gpt-5',
          usage: {
            inputTokens: 1200,
            outputTokens: 150,
            inputTokensDetails: [{ cached_tokens: 400 }],
            cacheCreationTokens: 100,
          },
        },
      }),
      '{invalid json line',
    ];

    const subLines = [
      JSON.stringify({
        type: 'message',
        role: 'user',
        timestamp: 1765100006000,
        content: 'Check JWT expiration edge cases',
      }),
      JSON.stringify({
        type: 'message',
        role: 'assistant',
        timestamp: 1765100007000,
        content: 'Verified exp and nbf claims.',
      }),
    ];

    await writeFile(path.join(projDir, 'sess-1.jsonl'), mainLines.join('\n'), 'utf8');
    await writeFile(path.join(subDir, 'agent-1.jsonl'), subLines.join('\n'), 'utf8');

    const plugin = createWorkbuddyPlugin({ rootDir });
    expect(AgentPluginSchema.safeParse(plugin).success).toBe(true);
    expect(await plugin.detect()).toBe(true);

    const missingPlugin = createWorkbuddyPlugin({ rootDir: path.join(rootDir, 'missing') });
    expect(await missingPlugin.detect()).toBe(false);

    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'sess-1',
      agent: 'workbuddy',
      title: 'Refactor Auth Middleware',
      cwd: '/workspace/proj-a',
      subagentCount: 1,
    });
    // Deduped by messageId 'msg-1': latest usage has inputTokens=1200, cached=400, cacheWrite=100 -> non-cached input=700
    expect(sessions[0].tokenUsage).toEqual({
      total: {
        input: 700,
        output: 150,
        cacheRead: 400,
        cacheWrite: 100,
      },
    });

    const graph = await plugin.parseSession('sess-1');
    expect(graph.meta.cwd).toBe('/workspace/proj-a');
    expect(graph.meta.title).toBe('Refactor Auth Middleware');
    expect(graph.subagents).toHaveLength(1);
    expect(graph.subagents?.[0].id).toBe('agent-1');
    expect(graph.losses).toEqual([
      expect.objectContaining({
        stage: 'parse',
        code: 'MALFORMED_JSONL',
        count: 1,
      }),
    ]);

    const merged = mergeSession(graph);
    const userItem = merged.mainChain.find((item) => item.kind === 'user');
    expect(userItem?.text).toBe('Update auth middleware to verify JWTs');

    const contextNotice = merged.mainChain.find((item) => item.kind === 'notice');
    expect(contextNotice?.text).toBe(
      '[上下文注入 · system-reminder]\n<system-reminder>Context info</system-reminder>',
    );

    const assistantItem = merged.mainChain.find((item) => item.kind === 'assistant');
    expect(assistantItem?.thinking).toBe('Need to inspect src/auth.ts first.');
    expect(assistantItem?.text).toBe('I read src/auth.ts and verified the JWT handler.');

    const callItem = merged.mainChain.find((item) => item.kind === 'call');
    expect(callItem).toMatchObject({
      tool: 'read',
      toolRaw: 'read_file',
      status: 'ok',
      result: 'export function verifyJwt() {}',
    });

    expect(merged.subagents).toHaveLength(1);
    expect(merged.subagents[0].status).toBe('done');
  });

  it('prefers custom-title over ai-title and supports top-level input_tokens/output_tokens fallback', async () => {
    const rootDir = await makeTempDir('ah-wb-legacy-');
    const projDir = path.join(rootDir, 'proj-b');
    await mkdir(projDir, { recursive: true });

    await writeFile(
      path.join(projDir, 'sess-2.jsonl'),
      [
        JSON.stringify({
          type: 'ai-title',
          aiTitle: 'Auto Title',
          cwd: '/workspace/proj-b',
          timestamp: '2026-12-07T12:00:00.000Z',
        }),
        JSON.stringify({
          type: 'custom-title',
          customTitle: 'User Named Session',
          timestamp: '2026-12-07T12:00:01.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'system',
          content: 'You are WorkBuddy engineering assistant.',
          timestamp: '2026-12-07T12:00:01.500Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'developer',
          content: 'Follow project coding standards.',
          timestamp: '2026-12-07T12:00:01.800Z',
        }),
        JSON.stringify({
          type: 'reasoning',
          text: 'Thinking without adjacent message',
          timestamp: '2026-12-07T12:00:02.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          content: '<environment_context><cwd>/workspace/proj-b</cwd></environment_context>',
          timestamp: '2026-12-07T12:00:02.500Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          content: 'Hello',
          input_tokens: 300,
          output_tokens: 45,
          timestamp: '2026-12-07T12:00:03.000Z',
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createWorkbuddyPlugin({ rootDir });
    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].title).toBe('User Named Session');
    expect(sessions[0].tokenUsage).toEqual({
      total: {
        input: 300,
        output: 45,
        cacheRead: 0,
        cacheWrite: 0,
      },
    });

    const graph = await plugin.parseSession('sess-2');
    const merged = mergeSession(graph);
    expect(merged.mainChain.some((i) => i.kind === 'assistant' && i.thinking === 'Thinking without adjacent message')).toBe(true);

    const notices = merged.mainChain.filter((i) => i.kind === 'notice');
    expect(notices.map((n) => n.text)).toEqual([
      '[系统提示词 · system]\nYou are WorkBuddy engineering assistant.',
      '[系统提示词 · developer]\nFollow project coding standards.',
      '[上下文注入 · environment_context]\n<environment_context><cwd>/workspace/proj-b</cwd></environment_context>',
    ]);
  });

  it('listProjects returns distinct non-empty cwd projects and omits projectId/projectName when cwd is empty', async () => {
    const rootDir = await makeTempDir('ah-wb-projects-');
    const dirA = path.join(rootDir, 'proj-a');
    const dirB = path.join(rootDir, 'proj-empty');
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });

    await writeFile(
      path.join(dirA, 's1.jsonl'),
      JSON.stringify({ type: 'message', role: 'user', cwd: '/workspace/alpha-app', content: 'hi' }),
      'utf8',
    );
    await writeFile(
      path.join(dirA, 's2.jsonl'),
      JSON.stringify({ type: 'message', role: 'user', cwd: '/workspace/alpha-app/', content: 'hi again' }),
      'utf8',
    );
    await writeFile(
      path.join(dirB, 's-empty.jsonl'),
      JSON.stringify({ type: 'message', role: 'user', content: 'no cwd' }),
      'utf8',
    );

    const plugin = createWorkbuddyPlugin({ rootDir });
    const projects = await plugin.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      agent: 'workbuddy',
      name: 'alpha-app',
    });

    const sessions = await plugin.listSessions();
    const withCwd = sessions.find((s) => s.id === 's1');
    const withoutCwd = sessions.find((s) => s.id === 's-empty');
    expect(withCwd?.projectName).toBe('alpha-app');
    expect(withCwd?.projectId).toBe(projects[0].id);
    expect(withoutCwd?.projectId).toBeUndefined();
    expect(withoutCwd?.projectName).toBeUndefined();
  });

  it('reads sidebar-list-snapshot.json title/space and leaves timestamped WorkBuddy task folders unassigned while grouping real workspaces', async () => {
    const wbHome = await makeTempDir('ah-wb-home-');
    const projectsDir = path.join(wbHome, 'projects');
    const projRealDir = path.join(projectsDir, 'proj-real');
    const projTempDir = path.join(projectsDir, 'proj-temp');
    const userDir = path.join(wbHome, 'user-abc');
    await mkdir(projRealDir, { recursive: true });
    await mkdir(projTempDir, { recursive: true });
    await mkdir(userDir, { recursive: true });

    await writeFile(
      path.join(userDir, 'sidebar-list-snapshot.json'),
      JSON.stringify({
        sessions: [
          {
            id: 'wb-docs',
            title: 'Authoritative Docs Title',
            space: { type: 'local', name: 'C:\\Users\\alice\\Documents' },
          },
          {
            sessionId: 'wb-temp-snap',
            title: 'One-off Snapshot Task',
            space: { type: 'task', name: 'C:\\Users\\alice\\WorkBuddy\\2026-12-10-16-18-40' },
          },
        ],
      }),
      'utf8',
    );

    await writeFile(
      path.join(projRealDir, 'wb-docs.jsonl'),
      [
        JSON.stringify({
          type: 'ai-title',
          aiTitle: 'Stale AI Title',
          cwd: 'C:\\Users\\alice\\WorkBuddy\\2026-12-10-16-18-40',
          timestamp: '2026-12-10T16:20:00.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          content: 'Organize documents',
          timestamp: '2026-12-10T16:20:01.000Z',
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(projRealDir, 'wb-work.jsonl'),
      JSON.stringify({
        type: 'message',
        role: 'user',
        cwd: '/workspace/work',
        content: 'Build work module',
        timestamp: '2026-12-10T16:21:00.000Z',
      }),
      'utf8',
    );

    await writeFile(
      path.join(projTempDir, 'wb-temp-snap.jsonl'),
      JSON.stringify({
        type: 'message',
        role: 'user',
        content: 'Temp task via snapshot',
        timestamp: '2026-12-10T16:22:00.000Z',
      }),
      'utf8',
    );

    await writeFile(
      path.join(projTempDir, 'wb-temp-cwd.jsonl'),
      JSON.stringify({
        type: 'message',
        role: 'user',
        cwd: '/Users/alice/WorkBuddy/2026-12-11-09-30-00',
        content: 'Temp task via cwd',
        timestamp: '2026-12-10T16:23:00.000Z',
      }),
      'utf8',
    );

    const plugin = createWorkbuddyPlugin({ rootDir: projectsDir });
    const projects = await plugin.listProjects();
    expect(projects).toHaveLength(2);
    expect(projects.map((p) => p.name)).toEqual(['Documents', 'work']);

    const sessions = await plugin.listSessions();
    const byId = new Map(sessions.map((s) => [s.id, s]));

    expect(byId.get('wb-docs')).toMatchObject({
      title: 'Authoritative Docs Title',
      projectId: 'c:/users/alice/documents',
      projectName: 'Documents',
    });
    expect(byId.get('wb-work')).toMatchObject({
      projectId: '/workspace/work',
      projectName: 'work',
    });

    expect(byId.get('wb-temp-snap')).toMatchObject({
      title: 'One-off Snapshot Task',
    });
    expect(byId.get('wb-temp-snap')?.projectId).toBeUndefined();
    expect(byId.get('wb-temp-snap')?.projectName).toBeUndefined();

    expect(byId.get('wb-temp-cwd')?.projectId).toBeUndefined();
    expect(byId.get('wb-temp-cwd')?.projectName).toBeUndefined();

    const docsGraph = await plugin.parseSession('wb-docs');
    expect(docsGraph.meta.title).toBe('Authoritative Docs Title');
    expect(docsGraph.meta.projectId).toBe('c:/users/alice/documents');
    expect(docsGraph.meta.projectName).toBe('Documents');

    const tempGraph = await plugin.parseSession('wb-temp-cwd');
    expect(tempGraph.meta.projectId).toBeUndefined();
    expect(tempGraph.meta.projectName).toBeUndefined();
  });

  it('cross-links Task/Agent/subagent calls mentioning a known child subagent ID after mergeSession', async () => {
    const rootDir = await makeTempDir('ah-wb-bidir-');
    const projDir = path.join(rootDir, 'proj-bidir');
    const subDir = path.join(projDir, 'sess-wb-parent', 'subagents');
    await mkdir(subDir, { recursive: true });

    await writeFile(
      path.join(projDir, 'sess-wb-parent.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          cwd: '/workspace/wb-bidir',
          content: 'Delegate work',
          timestamp: '2026-12-13T01:00:00.000Z',
        }),
        JSON.stringify({
          type: 'function_call',
          name: 'Task',
          callId: 'wb-call-task-1',
          arguments: JSON.stringify({ prompt: 'Check module' }),
          timestamp: '2026-12-13T01:00:01.000Z',
        }),
        JSON.stringify({
          type: 'function_call_result',
          callId: 'wb-call-task-1',
          output: 'Subagent wb-sub-42 completed task.',
          timestamp: '2026-12-13T01:00:05.000Z',
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(subDir, 'wb-sub-42.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          content: 'Check module',
          timestamp: '2026-12-13T01:00:02.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          content: 'Module verified',
          timestamp: '2026-12-13T01:00:04.000Z',
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createWorkbuddyPlugin({ rootDir });
    const graph = await plugin.parseSession('sess-wb-parent');
    const merged = mergeSession(graph);

    const call = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'wb-call-task-1');
    expect(call?.subagentId).toBe('wb-sub-42');
    expect(merged.subagents[0]).toMatchObject({
      id: 'wb-sub-42',
      spawnCallId: 'wb-call-task-1',
      spawnAnchorId: '#call-1',
    });
  });

  it('parses multi-compaction sessions (isCompacted + <cb_summary> with parentId reset) into recursive preCompactionHistory', async () => {
    const rootDir = await makeTempDir('ah-wb-compact-');
    const projDir = path.join(rootDir, 'proj-compact');
    await mkdir(projDir, { recursive: true });

    await writeFile(
      path.join(projDir, 'sess-compact.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-1',
          cwd: '/workspace/compact-proj',
          timestamp: '2026-12-13T01:00:00.000Z',
          content: [{ type: 'input_text', text: 'First question' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-1',
          parentId: 'u-1',
          timestamp: '2026-12-13T01:00:05.000Z',
          content: [{ type: 'output_text', text: 'First answer' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'cmp_1',
          timestamp: '2026-12-13T01:01:00.000Z',
          providerData: {
            isCompacted: true,
            isCompactInternal: true,
            isSummary: false,
            compactionId: 'cmp_1',
            compactionSeq: 1,
          },
          content: [
            {
              type: 'input_text',
              text: '<cb_summary>\nSummary level 1: discussed first topic.\n</cb_summary>',
            },
          ],
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-2',
          parentId: 'cmp_1',
          timestamp: '2026-12-13T01:01:10.000Z',
          content: [{ type: 'input_text', text: 'Second question' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-2',
          parentId: 'u-2',
          timestamp: '2026-12-13T01:01:15.000Z',
          content: [{ type: 'output_text', text: 'Second answer' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'cmp_2',
          timestamp: '2026-12-13T01:02:00.000Z',
          providerData: {
            isCompacted: true,
            isCompactInternal: true,
            isSummary: false,
            compactionId: 'cmp_2',
            compactionSeq: 2,
          },
          content: [
            {
              type: 'input_text',
              text: '<cb_summary>\nSummary level 2: covered both topics.\n</cb_summary>',
            },
          ],
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-3',
          parentId: 'cmp_2',
          timestamp: '2026-12-13T01:02:10.000Z',
          content: [{ type: 'input_text', text: 'Third question' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-3',
          parentId: 'u-3',
          timestamp: '2026-12-13T01:02:15.000Z',
          content: [{ type: 'output_text', text: 'Third answer' }],
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createWorkbuddyPlugin({ rootDir });
    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'sess-compact',
      hasCompaction: true,
      title: 'First question',
    });

    const graph = await plugin.parseSession('sess-compact');
    const compactNodes = graph.nodes.filter((n) => n.kind === 'compact');
    expect(compactNodes).toHaveLength(2);
    expect(compactNodes[0]).toMatchObject({
      id: 'cmp_1',
      parentId: 'a-1',
      compactSummary: 'Summary level 1: discussed first topic.',
      rawType: 'workbuddy:compaction',
    });
    expect(compactNodes[1]).toMatchObject({
      id: 'cmp_2',
      parentId: 'a-2',
      compactSummary: 'Summary level 2: covered both topics.',
      rawType: 'workbuddy:compaction',
    });

    const merged = mergeSession(graph);
    expect(merged.preCompactionHistory).toHaveLength(2);
    expect(merged.preCompactionHistory[0]).toMatchObject({
      index: 1,
      summary: 'Summary level 1: discussed first topic.',
    });
    expect(merged.preCompactionHistory[0].items.map((i) => i.text)).toEqual([
      'First question',
      'First answer',
    ]);

    expect(merged.preCompactionHistory[1]).toMatchObject({
      index: 2,
      summary: 'Summary level 2: covered both topics.',
    });
    expect(merged.preCompactionHistory[1].items[0].kind).toBe('compact');
    expect(merged.preCompactionHistory[1].items.slice(1).map((i) => i.text)).toEqual([
      'Second question',
      'Second answer',
    ]);

    expect(merged.mainChain[0].kind).toBe('compact');
    expect(merged.mainChain.slice(1).map((i) => i.text)).toEqual([
      'Third question',
      'Third answer',
    ]);
    expect(merged.abandonedBranches).toHaveLength(0);
  });

  it('preserves parentId tree across non-emitted lines and puts discarded edit/resend forks into abandonedBranches', async () => {
    const rootDir = await makeTempDir('ah-wb-fork-');
    const projDir = path.join(rootDir, 'proj-fork');
    await mkdir(projDir, { recursive: true });

    await writeFile(
      path.join(projDir, 'sess-fork.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-root',
          cwd: '/workspace/fork-proj',
          timestamp: '2026-12-13T02:00:00.000Z',
          content: [{ type: 'input_text', text: 'Initial prompt' }],
        }),
        JSON.stringify({
          type: 'reasoning',
          id: 'r-1',
          parentId: 'u-root',
          timestamp: '2026-12-13T02:00:01.000Z',
          content: [{ type: 'reasoning_text', text: 'Initial thinking' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-root',
          parentId: 'r-1',
          timestamp: '2026-12-13T02:00:02.000Z',
          content: [{ type: 'output_text', text: 'Initial reply' }],
        }),
        JSON.stringify({
          type: 'context-usage',
          id: 'cu-1',
          parentId: 'a-root',
          timestamp: '2026-12-13T02:00:03.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-old',
          parentId: 'cu-1',
          timestamp: '2026-12-13T02:00:10.000Z',
          content: [{ type: 'input_text', text: 'Old branch question' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-old',
          parentId: 'u-old',
          timestamp: '2026-12-13T02:00:12.000Z',
          content: [{ type: 'output_text', text: 'Old branch reply' }],
        }),
        JSON.stringify({
          type: 'file-history-snapshot',
          id: 'fhs-1',
          parentId: 'a-root',
          timestamp: '2026-12-13T02:01:00.000Z',
        }),
        JSON.stringify({
          type: 'resend-fork-notice',
          id: 'fork-notice-1',
          parentId: 'fhs-1',
          timestamp: '2026-12-13T02:01:01.000Z',
          text: 'User edited and resent message',
        }),
        JSON.stringify({
          type: 'credit-usage',
          id: 'cr-1',
          parentId: 'fork-notice-1',
          timestamp: '2026-12-13T02:01:02.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-new',
          parentId: 'cr-1',
          timestamp: '2026-12-13T02:01:05.000Z',
          content: [{ type: 'input_text', text: 'Resent edited question' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-new',
          parentId: 'u-new',
          timestamp: '2026-12-13T02:01:08.000Z',
          content: [{ type: 'output_text', text: 'New branch reply' }],
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createWorkbuddyPlugin({ rootDir });
    const graph = await plugin.parseSession('sess-fork');
    const merged = mergeSession(graph);

    expect(merged.mainChain.map((i) => i.text)).toEqual([
      'Initial prompt',
      'Initial reply',
      'Resent edited question',
      'New branch reply',
    ]);
    expect(merged.mainChain.some((i) => i.text.includes('edited and resent'))).toBe(false);

    expect(merged.abandonedBranches).toHaveLength(1);
    expect(merged.abandonedBranches[0]).toMatchObject({
      leafId: 'a-old',
      forkPointId: 'a-root',
      messageCount: 2,
    });
    expect(merged.abandonedBranches[0].items.map((i) => i.text)).toEqual([
      'Old branch question',
      'Old branch reply',
    ]);
  });

  it('extracts crisp description and subagent_type labels for WorkBuddy Agent subagents with bidirectional linking', async () => {
    const rootDir = await makeTempDir('ah-wb-agent-');
    const projDir = path.join(rootDir, 'proj-agent');
    const subDir = path.join(projDir, 'sess-agent', 'subagents');
    await mkdir(subDir, { recursive: true });

    await writeFile(
      path.join(projDir, 'sess-agent.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-1',
          cwd: '/workspace/agent-proj',
          timestamp: '2026-12-13T03:00:00.000Z',
          content: [{ type: 'input_text', text: 'Translate SDD articles' }],
        }),
        JSON.stringify({
          type: 'function_call',
          id: 'fc-1',
          parentId: 'u-1',
          name: 'Agent',
          callId: 'wb-call-agent-1',
          arguments: JSON.stringify({
            description: '翻译 SDD 等三篇',
            prompt: 'Please translate the three SDD specification articles into Chinese carefully.',
          }),
          timestamp: '2026-12-13T03:00:01.000Z',
        }),
        JSON.stringify({
          type: 'function_call_result',
          id: 'fcr-1',
          parentId: 'fc-1',
          callId: 'wb-call-agent-1',
          output: 'agentId: agent-1 completed.',
          timestamp: '2026-12-13T03:00:10.000Z',
        }),
        JSON.stringify({
          type: 'function_call',
          id: 'fc-2',
          parentId: 'fcr-1',
          name: 'Agent',
          callId: 'wb-call-agent-2',
          arguments: JSON.stringify({
            subagent_type: 'code-reviewer',
            description: '审查翻译术语',
            prompt: 'Review terminology consistency.',
          }),
          timestamp: '2026-12-13T03:00:11.000Z',
        }),
        JSON.stringify({
          type: 'function_call_result',
          id: 'fcr-2',
          parentId: 'fc-2',
          callId: 'wb-call-agent-2',
          output: 'agentId: agent-2 completed.',
          timestamp: '2026-12-13T03:00:20.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-1',
          parentId: 'fcr-2',
          timestamp: '2026-12-13T03:00:25.000Z',
          content: [{ type: 'output_text', text: 'All done.' }],
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(subDir, 'agent-1.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          content: 'Please translate the three SDD specification articles into Chinese carefully.',
          timestamp: '2026-12-13T03:00:02.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          content: 'Translated all three articles.',
          timestamp: '2026-12-13T03:00:09.000Z',
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(subDir, 'agent-2.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          content: 'Review terminology consistency.',
          timestamp: '2026-12-13T03:00:12.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          content: 'Terminology looks consistent.',
          timestamp: '2026-12-13T03:00:19.000Z',
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createWorkbuddyPlugin({ rootDir });
    const graph = await plugin.parseSession('sess-agent');
    const merged = mergeSession(graph);

    const call1 = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'wb-call-agent-1');
    const call2 = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'wb-call-agent-2');
    expect(call1?.subagentId).toBe('agent-1');
    expect(call2?.subagentId).toBe('agent-2');

    const sub1 = merged.subagents.find((s) => s.id === 'agent-1');
    const sub2 = merged.subagents.find((s) => s.id === 'agent-2');

    expect(sub1).toMatchObject({
      id: 'agent-1',
      role: '翻译 SDD 等三篇',
      task: '翻译 SDD 等三篇',
      spawnCallId: 'wb-call-agent-1',
      spawnAnchorId: '#call-1',
      status: 'done',
    });

    expect(sub2).toMatchObject({
      id: 'agent-2',
      role: 'code-reviewer',
      task: '审查翻译术语',
      spawnCallId: 'wb-call-agent-2',
      spawnAnchorId: '#call-2',
      status: 'done',
    });
  });

  it('skips unreadable or vanished jsonl files during scan without crashing listSessions or listProjects', async () => {
    const rootDir = await makeTempDir('ah-wb-io-');
    const projDir = path.join(rootDir, 'proj-io');
    await mkdir(projDir, { recursive: true });

    const goodFile = path.join(projDir, 'good-wb.jsonl');
    const badFile = path.join(projDir, 'bad-wb.jsonl');

    await writeFile(
      goodFile,
      JSON.stringify({
        type: 'message',
        role: 'user',
        cwd: '/workspace/good-wb',
        content: [{ type: 'input_text', text: 'Valid WorkBuddy turn' }],
        timestamp: '2026-12-13T06:40:00.000Z',
      }),
      'utf8',
    );
    await writeFile(
      badFile,
      JSON.stringify({
        type: 'message',
        role: 'user',
        cwd: '/workspace/bad-wb',
        content: [{ type: 'input_text', text: 'Vanished WorkBuddy turn' }],
        timestamp: '2026-12-13T06:41:00.000Z',
      }),
      'utf8',
    );

    failingJsonlPath.current = badFile;

    const plugin = createWorkbuddyPlugin({ rootDir });
    const sessions = await plugin.listSessions();
    expect(sessions.map((s) => s.id)).toEqual(['good-wb']);

    const projects = await plugin.listProjects();
    expect(projects.map((p) => p.name)).toEqual(['good-wb']);
  });
});
