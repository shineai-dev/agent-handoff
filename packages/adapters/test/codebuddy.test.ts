import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentPluginSchema, mergeSession } from '@agent-handoff/core';
import { createCodebuddyPlugin } from '../src/index.js';

const tempDirs: string[] = [];
const originalCodebuddyConfigDir = process.env.CODEBUDDY_CONFIG_DIR;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (originalCodebuddyConfigDir === undefined) {
    delete process.env.CODEBUDDY_CONFIG_DIR;
  } else {
    process.env.CODEBUDDY_CONFIG_DIR = originalCodebuddyConfigDir;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('createCodebuddyPlugin', () => {
  it('detects CodeBuddy root, reads meta.json cwd fallback, parses usage/labels, and skips 0-byte or empty JSONL files', async () => {
    const cbHome = await makeTempDir('ah-cb-home-');
    const rootDir = path.join(cbHome, 'projects');
    const wbRootDir = await makeTempDir('ah-wb-other-');
    const projDir = path.join(rootDir, 'proj-a');
    const userDir = path.join(cbHome, 'user-1');
    await mkdir(projDir, { recursive: true });
    await mkdir(userDir, { recursive: true });

    await writeFile(
      path.join(userDir, 'sidebar-list-snapshot.json'),
      JSON.stringify({
        sessions: [
          {
            id: 'cb-sess-1',
            title: 'Snapshot Title Override',
            space: { type: 'local', name: '/workspace/cb-proj-a' },
          },
        ],
      }),
      'utf8',
    );

    await writeFile(
      path.join(projDir, 'cb-sess-1.meta.json'),
      JSON.stringify({ cwd: '/workspace/cb-proj-a' }),
      'utf8',
    );

    await writeFile(
      path.join(projDir, 'cb-sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'ai-title',
          aiTitle: 'Stale AI Title',
          timestamp: 1765200000000,
        }),
        JSON.stringify({
          type: 'message',
          role: 'system',
          timestamp: 1765200000500,
          content: 'You are CodeBuddy engineering assistant.',
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          timestamp: 1765200001000,
          content: [
            {
              type: 'input_text',
              text: '<system-reminder>Workspace rules</system-reminder>\n<user_query>Implement health endpoint</user_query>',
            },
          ],
        }),
        JSON.stringify({
          type: 'function_call',
          timestamp: 1765200002000,
          callId: 'cb-call-1',
          name: 'read_file',
          arguments: JSON.stringify({ path: 'src/health.ts' }),
          providerData: {
            messageId: 'cb-msg-1',
            usage: {
              inputTokens: 900,
              outputTokens: 40,
              inputTokensDetails: [{ cached_tokens: 300 }],
            },
          },
        }),
        JSON.stringify({
          type: 'function_call_result',
          timestamp: 1765200003000,
          callId: 'cb-call-1',
          output: { text: 'export const ok = true;' },
          is_error: false,
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          timestamp: 1765200004000,
          content: [{ type: 'output_text', text: 'Health endpoint inspected.' }],
          providerData: {
            messageId: 'cb-msg-1',
            usage: {
              inputTokens: 1100,
              outputTokens: 120,
              inputTokensDetails: [{ cached_tokens: 300 }],
              cacheCreationTokens: 50,
            },
          },
        }),
      ].join('\n'),
      'utf8',
    );

    // 0-byte empty file + whitespace/non-node metadata-only file should both be skipped
    await writeFile(path.join(projDir, 'empty-zero.jsonl'), '', 'utf8');
    await writeFile(
      path.join(projDir, 'empty-meta-only.jsonl'),
      JSON.stringify({ type: 'context-usage', timestamp: 1765200005000 }) + '\n',
      'utf8',
    );
    const subDir = path.join(projDir, 'cb-sess-1', 'subagents');
    await mkdir(subDir, { recursive: true });
    await writeFile(path.join(subDir, 'empty-sub.jsonl'), '', 'utf8');

    const plugin = createCodebuddyPlugin({ rootDir, workbuddyRootDir: wbRootDir });
    expect(AgentPluginSchema.safeParse(plugin).success).toBe(true);
    expect(plugin.id).toBe('codebuddy');
    expect(plugin.displayName).toBe('CodeBuddy');
    expect(await plugin.detect()).toBe(true);

    process.env.CODEBUDDY_CONFIG_DIR = cbHome;
    const envPlugin = createCodebuddyPlugin({ workbuddyRootDir: wbRootDir });
    expect(await envPlugin.detect()).toBe(true);
    expect(await envPlugin.listSessions()).toHaveLength(1);

    const missingPlugin = createCodebuddyPlugin({
      rootDir: path.join(cbHome, 'missing'),
      workbuddyRootDir: wbRootDir,
    });
    expect(await missingPlugin.detect()).toBe(false);

    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'cb-sess-1',
      agent: 'codebuddy',
      title: 'Snapshot Title Override',
      cwd: '/workspace/cb-proj-a',
      projectName: 'cb-proj-a',
      subagentCount: 0,
    });
    expect(sessions[0].tokenUsage).toEqual({
      total: {
        input: 750,
        output: 120,
        cacheRead: 300,
        cacheWrite: 50,
      },
    });

    const graph = await plugin.parseSession('cb-sess-1');
    const merged = mergeSession(graph);
    const notices = merged.mainChain.filter((i) => i.kind === 'notice');
    expect(notices.map((n) => n.text)).toEqual([
      '[系统提示词 · system]\nYou are CodeBuddy engineering assistant.',
      '[上下文注入 · system-reminder]\n<system-reminder>Workspace rules</system-reminder>',
    ]);
  });

  it('parses multi-compaction (<cb_summary> + isCompacted) into recursive preCompactionHistory', async () => {
    const rootDir = await makeTempDir('ah-cb-compact-');
    const wbRootDir = await makeTempDir('ah-wb-compact-other-');
    const projDir = path.join(rootDir, 'proj-compact');
    await mkdir(projDir, { recursive: true });

    await writeFile(
      path.join(projDir, 'cb-compact.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-1',
          cwd: '/workspace/cb-compact',
          timestamp: '2026-12-13T01:00:00.000Z',
          content: [{ type: 'input_text', text: 'Phase 1 prompt' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-1',
          parentId: 'u-1',
          timestamp: '2026-12-13T01:00:05.000Z',
          content: [{ type: 'output_text', text: 'Phase 1 answer' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'cmp_1',
          timestamp: '2026-12-13T01:01:00.000Z',
          providerData: {
            isCompacted: true,
            isCompactInternal: true,
            compactionId: 'cmp_1',
            compactionSeq: 1,
          },
          content: [
            {
              type: 'input_text',
              text: '<cb_summary>\nCompact summary 1\n</cb_summary>',
            },
          ],
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-2',
          parentId: 'cmp_1',
          timestamp: '2026-12-13T01:01:10.000Z',
          content: [{ type: 'input_text', text: 'Phase 2 prompt' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-2',
          parentId: 'u-2',
          timestamp: '2026-12-13T01:01:15.000Z',
          content: [{ type: 'output_text', text: 'Phase 2 answer' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'cmp_2',
          timestamp: '2026-12-13T01:02:00.000Z',
          providerData: {
            isCompacted: true,
            isCompactInternal: true,
            compactionId: 'cmp_2',
            compactionSeq: 2,
          },
          content: [
            {
              type: 'input_text',
              text: '<cb_summary>\nCompact summary 2\n</cb_summary>',
            },
          ],
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-3',
          parentId: 'cmp_2',
          timestamp: '2026-12-13T01:02:10.000Z',
          content: [{ type: 'input_text', text: 'Phase 3 prompt' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-3',
          parentId: 'u-3',
          timestamp: '2026-12-13T01:02:15.000Z',
          content: [{ type: 'output_text', text: 'Phase 3 answer' }],
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createCodebuddyPlugin({ rootDir, workbuddyRootDir: wbRootDir });
    const sessions = await plugin.listSessions();
    expect(sessions[0]).toMatchObject({
      id: 'cb-compact',
      hasCompaction: true,
    });

    const graph = await plugin.parseSession('cb-compact');
    const merged = mergeSession(graph);
    expect(merged.preCompactionHistory).toHaveLength(2);
    expect(merged.preCompactionHistory[0].summary).toBe('Compact summary 1');
    expect(merged.preCompactionHistory[1].summary).toBe('Compact summary 2');
    expect(merged.mainChain[0].kind).toBe('compact');
    expect(merged.mainChain.slice(1).map((i) => i.text)).toEqual([
      'Phase 3 prompt',
      'Phase 3 answer',
    ]);
  });

  it('preserves parentId resend branches into abandonedBranches and strips resend-fork-notice', async () => {
    const rootDir = await makeTempDir('ah-cb-fork-');
    const wbRootDir = await makeTempDir('ah-wb-fork-other-');
    const projDir = path.join(rootDir, 'proj-fork');
    await mkdir(projDir, { recursive: true });

    await writeFile(
      path.join(projDir, 'cb-fork.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-root',
          cwd: '/workspace/cb-fork',
          timestamp: '2026-12-13T02:00:00.000Z',
          content: [{ type: 'input_text', text: 'Root prompt' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-root',
          parentId: 'u-root',
          timestamp: '2026-12-13T02:00:02.000Z',
          content: [{ type: 'output_text', text: 'Root reply' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-old',
          parentId: 'a-root',
          timestamp: '2026-12-13T02:00:10.000Z',
          content: [{ type: 'input_text', text: 'Discarded branch prompt' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-old',
          parentId: 'u-old',
          timestamp: '2026-12-13T02:00:12.000Z',
          content: [{ type: 'output_text', text: 'Discarded branch reply' }],
        }),
        JSON.stringify({
          type: 'resend-fork-notice',
          id: 'fork-notice-1',
          parentId: 'a-root',
          timestamp: '2026-12-13T02:01:00.000Z',
          text: 'User edited and resent message',
        }),
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-new',
          parentId: 'fork-notice-1',
          timestamp: '2026-12-13T02:01:05.000Z',
          content: [{ type: 'input_text', text: 'Resent prompt' }],
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-new',
          parentId: 'u-new',
          timestamp: '2026-12-13T02:01:08.000Z',
          content: [{ type: 'output_text', text: 'Active reply' }],
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createCodebuddyPlugin({ rootDir, workbuddyRootDir: wbRootDir });
    const graph = await plugin.parseSession('cb-fork');
    const merged = mergeSession(graph);

    expect(merged.mainChain.map((i) => i.text)).toEqual([
      'Root prompt',
      'Root reply',
      'Resent prompt',
      'Active reply',
    ]);
    expect(merged.abandonedBranches).toHaveLength(1);
    expect(merged.abandonedBranches[0]).toMatchObject({
      leafId: 'a-old',
      forkPointId: 'a-root',
      messageCount: 2,
    });
  });

  it('links Agent subagents bidirectionally with crisp description/subagent_type role', async () => {
    const rootDir = await makeTempDir('ah-cb-agent-');
    const wbRootDir = await makeTempDir('ah-wb-agent-other-');
    const projDir = path.join(rootDir, 'proj-agent');
    const subDir = path.join(projDir, 'cb-agent', 'subagents');
    await mkdir(subDir, { recursive: true });

    await writeFile(
      path.join(projDir, 'cb-agent.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          id: 'u-1',
          cwd: '/workspace/cb-agent-proj',
          timestamp: '2026-12-13T03:00:00.000Z',
          content: [{ type: 'input_text', text: 'Audit codebase' }],
        }),
        JSON.stringify({
          type: 'function_call',
          id: 'fc-1',
          parentId: 'u-1',
          name: 'Agent',
          callId: 'cb-call-agent-1',
          arguments: JSON.stringify({
            subagent_type: 'security-auditor',
            description: 'Audit auth module',
            prompt: 'Inspect auth middleware for token validation bugs.',
          }),
          timestamp: '2026-12-13T03:00:01.000Z',
        }),
        JSON.stringify({
          type: 'function_call_result',
          id: 'fcr-1',
          parentId: 'fc-1',
          callId: 'cb-call-agent-1',
          output: 'agentId: sub-sec-1 completed.',
          timestamp: '2026-12-13T03:00:10.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          id: 'a-1',
          parentId: 'fcr-1',
          timestamp: '2026-12-13T03:00:12.000Z',
          content: [{ type: 'output_text', text: 'Audit complete.' }],
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(subDir, 'sub-sec-1.jsonl'),
      [
        JSON.stringify({
          type: 'message',
          role: 'user',
          content: 'Inspect auth middleware for token validation bugs.',
          timestamp: '2026-12-13T03:00:02.000Z',
        }),
        JSON.stringify({
          type: 'message',
          role: 'assistant',
          content: 'No issues found.',
          timestamp: '2026-12-13T03:00:09.000Z',
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createCodebuddyPlugin({ rootDir, workbuddyRootDir: wbRootDir });
    const graph = await plugin.parseSession('cb-agent');
    const merged = mergeSession(graph);

    const call = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'cb-call-agent-1');
    expect(call?.subagentId).toBe('sub-sec-1');
    expect(merged.subagents).toHaveLength(1);
    expect(merged.subagents[0]).toMatchObject({
      id: 'sub-sec-1',
      role: 'security-auditor',
      task: 'Audit auth module',
      spawnCallId: 'cb-call-agent-1',
      spawnAnchorId: '#call-1',
      status: 'done',
    });
  });

  it('treats temp/probe paths as unassigned while grouping real workspaces by normalized cwd', async () => {
    const rootDir = await makeTempDir('ah-cb-proj-');
    const wbRootDir = await makeTempDir('ah-wb-proj-other-');
    const projDir = path.join(rootDir, 'sessions');
    await mkdir(projDir, { recursive: true });

    const cases = [
      { id: 'real-1', cwd: '/workspace/my-repo', text: 'real repo 1' },
      { id: 'real-2', cwd: '/workspace/my-repo/', text: 'real repo 2' },
      { id: 'temp-win', cwd: 'C:\\Users\\alice\\AppData\\Local\\Temp\\probe-1', text: 'win temp' },
      { id: 'temp-posix', cwd: '/tmp/probe-run-2', text: 'posix tmp' },
      { id: 'temp-probe', cwd: '/Users/alice/agent-probe/run-3', text: 'agent probe' },
      { id: 'temp-wt', cwd: '/Users/alice/.codex/worktrees/ab12/repo', text: 'codex worktree' },
      { id: 'temp-wb', cwd: 'C:\\Users\\alice\\WorkBuddy\\2026-12-10-16-18-40', text: 'wb task' },
      { id: 'temp-interview', cwd: 'C:\\Users\\alice\\AppData\\Local\\InterviewAll\\agent-cwd\\run-1', text: 'interview harness' },
      { id: 'temp-learnall', cwd: '/Users/alice/.learnall/topic/topic-42', text: 'learnall topic' },
    ];

    for (const c of cases) {
      await writeFile(
        path.join(projDir, `${c.id}.jsonl`),
        JSON.stringify({ type: 'message', role: 'user', cwd: c.cwd, content: c.text }),
        'utf8',
      );
    }

    const plugin = createCodebuddyPlugin({ rootDir, workbuddyRootDir: wbRootDir });
    const projects = await plugin.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      agent: 'codebuddy',
      name: 'my-repo',
      id: '/workspace/my-repo',
    });

    const sessions = await plugin.listSessions();
    const byId = new Map(sessions.map((s) => [s.id, s]));

    expect(byId.get('real-1')?.projectId).toBe('/workspace/my-repo');
    expect(byId.get('real-1')?.projectName).toBe('my-repo');
    expect(byId.get('real-2')?.projectId).toBe('/workspace/my-repo');
    expect(byId.get('real-2')?.projectName).toBe('my-repo');

    for (const tempId of [
      'temp-win',
      'temp-posix',
      'temp-probe',
      'temp-wt',
      'temp-wb',
      'temp-interview',
      'temp-learnall',
    ]) {
      expect(byId.get(tempId)?.projectId).toBeUndefined();
      expect(byId.get(tempId)?.projectName).toBeUndefined();
    }
  });

  it('deduplicates against WorkBuddy when rootDir resolves via realpath to workbuddyRootDir', async () => {
    const sharedRoot = await makeTempDir('ah-cb-shared-');
    const projDir = path.join(sharedRoot, 'proj-shared');
    await mkdir(projDir, { recursive: true });
    await writeFile(
      path.join(projDir, 'shared-sess.jsonl'),
      JSON.stringify({
        type: 'message',
        role: 'user',
        cwd: '/workspace/shared-proj',
        content: 'Hello shared world',
      }),
      'utf8',
    );

    const directDedup = createCodebuddyPlugin({
      rootDir: sharedRoot,
      workbuddyRootDir: sharedRoot,
    });
    expect(await directDedup.detect()).toBe(false);
    expect(await directDedup.listSessions()).toEqual([]);
    expect(await directDedup.listProjects()).toEqual([]);

    // Also test non-trivial path / symlink resolution if symlink creation is permitted on host
    const aliasParent = await makeTempDir('ah-cb-alias-');
    const aliasPath = path.join(aliasParent, 'projects-link');
    let symlinkCreated = false;
    try {
      await symlink(sharedRoot, aliasPath, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    if (symlinkCreated) {
      const symlinkDedup = createCodebuddyPlugin({
        rootDir: aliasPath,
        workbuddyRootDir: sharedRoot,
      });
      expect(await symlinkDedup.detect()).toBe(false);
      expect(await symlinkDedup.listSessions()).toEqual([]);
      expect(await symlinkDedup.listProjects()).toEqual([]);
    }
  });
});
