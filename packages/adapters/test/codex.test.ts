import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentPluginSchema, mergeSession } from '@agent-handoff/core';
import { createCodexPlugin, readJsonlOrZstSafe, readJsonlSafe } from '../src/index.js';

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

describe('readJsonlSafe', () => {
  it('parses valid object lines, skips blank lines, and counts malformed or non-object lines', async () => {
    const dir = await makeTempDir('ah-jsonl-');
    const file = path.join(dir, 'sample.jsonl');
    await writeFile(
      file,
      [
        '{"a":1}',
        '',
        '   ',
        '{broken json',
        '[1, 2, 3]',
        '"just a string"',
        'null',
        '{"b":"ok"}',
      ].join('\n'),
      'utf8',
    );

    const res = await readJsonlSafe(file);
    expect(res.malformedCount).toBe(4);
    expect(res.lines).toEqual([
      { lineNo: 1, value: { a: 1 } },
      { lineNo: 8, value: { b: 'ok' } },
    ]);
  });
});

describe('readJsonlOrZstSafe', () => {
  it('reads plain .jsonl and .jsonl.zst files and returns malformedCount=1 on corrupt zstd data', async () => {
    const dir = await makeTempDir('ah-jsonl-zst-');
    const plainFile = path.join(dir, 'plain.jsonl');
    await writeFile(plainFile, '{"hello":"plain"}\n', 'utf8');
    expect(await readJsonlOrZstSafe(plainFile)).toEqual({
      lines: [{ lineNo: 1, value: { hello: 'plain' } }],
      malformedCount: 0,
    });

    const zstFile = path.join(dir, 'rollout.jsonl.zst');
    const compressed = zlib.zstdCompressSync(Buffer.from('{"a":1}\n{bad\n{"b":2}\n', 'utf8'));
    await writeFile(zstFile, compressed);
    expect(await readJsonlOrZstSafe(zstFile)).toEqual({
      lines: [
        { lineNo: 1, value: { a: 1 } },
        { lineNo: 3, value: { b: 2 } },
      ],
      malformedCount: 1,
    });

    const corruptZst = path.join(dir, 'corrupt.jsonl.zst');
    await writeFile(corruptZst, Buffer.from('not valid zstd bytes'));
    expect(await readJsonlOrZstSafe(corruptZst)).toEqual({
      lines: [],
      malformedCount: 1,
    });
  });
});

describe('createCodexPlugin', () => {
  it('discovers main sessions, links subagents, preserves compaction/calls/usage/losses, and merges cleanly', async () => {
    const rootDir = await makeTempDir('ah-codex-');
    const dayDir = path.join(rootDir, '2026', '12', '07');
    await mkdir(dayDir, { recursive: true });

    const mainFile = path.join(dayDir, 'rollout-2026-12-07T10-00-00-sess-main.jsonl');
    const subFile = path.join(dayDir, 'rollout-2026-12-07T10-01-00-sess-child.jsonl');

    const mainLines = [
      JSON.stringify({
        timestamp: '2026-12-07T10:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'sess-main',
          session_id: 'sess-main',
          cwd: '/workspace/demo-app',
          forked_from_id: 'sess-origin',
          source: 'cli',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:01.000Z',
        type: 'turn_context',
        payload: {
          cwd: '/workspace/demo-app',
          model: 'gpt-5-codex',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Inspect failing tests and fix them' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'reasoning',
          summary: [{ type: 'summary_text', text: 'Let me run pnpm test first.' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Running the test suite now.' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'exec_command',
          call_id: 'call-1',
          arguments: JSON.stringify({ cmd: 'pnpm test', workdir: '/workspace/demo-app' }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:06.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call-1',
          output: 'All 4 tests passed',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:07.000Z',
        type: 'compacted',
        payload: {
          message: 'Compacted earlier test diagnostics.',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:08.000Z',
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: 'Now check git status',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:09.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'exec_command',
          call_id: 'call-pending',
          arguments: JSON.stringify({ cmd: 'git status' }),
        },
      }),
      '{"broken": true', // 1 malformed JSONL line
      JSON.stringify({
        timestamp: '2026-12-07T10:00:10.000Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 1500,
              cached_input_tokens: 1000,
              output_tokens: 250,
            },
            last_token_usage: {
              input_tokens: 900,
              cached_input_tokens: 600,
              output_tokens: 120,
            },
          },
        },
      }),
    ];

    const subLines = [
      JSON.stringify({
        timestamp: '2026-12-07T10:00:11.000Z',
        type: 'session_meta',
        payload: {
          id: 'sess-child',
          session_id: 'sess-child',
          parent_thread_id: 'sess-main',
          cwd: '/workspace/demo-app',
          agent_nickname: 'reviewer',
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: 'sess-main',
              },
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:12.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Review diff for edge cases' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T10:00:13.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Looks solid, no regressions found.' }],
        },
      }),
    ];

    await writeFile(mainFile, mainLines.join('\n'), 'utf8');
    await writeFile(subFile, subLines.join('\n'), 'utf8');

    const plugin = createCodexPlugin({ rootDir });
    expect(AgentPluginSchema.safeParse(plugin).success).toBe(true);
    expect(await plugin.detect()).toBe(true);

    const missingPlugin = createCodexPlugin({ rootDir: path.join(rootDir, 'does-not-exist') });
    expect(await missingPlugin.detect()).toBe(false);

    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'sess-main',
      agent: 'codex',
      cwd: '/workspace/demo-app',
      forkOf: 'sess-origin',
      subagentCount: 1,
      hasCompaction: true,
      pendingCallCount: 1,
    });
    expect(sessions[0].tokenUsage).toEqual({
      total: {
        input: 500,
        output: 250,
        cacheRead: 1000,
        cacheWrite: 0,
      },
      lastContextTokens: 900,
    });

    const graph = await plugin.parseSession('sess-main');
    expect(graph.meta.cwd).toBe('/workspace/demo-app');
    expect(graph.meta.forkOf).toBe('sess-origin');
    expect(graph.subagents).toHaveLength(1);
    expect(graph.subagents?.[0].id).toBe('sess-child');
    expect(graph.subagents?.[0].role).toBe('reviewer');
    expect(graph.losses).toEqual([
      expect.objectContaining({
        stage: 'parse',
        code: 'MALFORMED_JSONL',
        count: 1,
      }),
    ]);

    const merged = mergeSession(graph);
    expect(merged.preCompactionHistory).toHaveLength(1);
    expect(merged.preCompactionHistory[0].summary).toBe('Compacted earlier test diagnostics.');
    expect(merged.mainChain.some((item) => item.kind === 'compact')).toBe(true);
    expect(merged.mainChain.some((item) => item.kind === 'call' && item.status === 'pending')).toBe(true);
    expect(
      merged.preCompactionHistory[0].items.some(
        (item) => item.kind === 'call' && item.status === 'ok' && item.result === 'All 4 tests passed',
      ),
    ).toBe(true);
    expect(
      merged.preCompactionHistory[0].items.some(
        (item) => item.kind === 'assistant' && item.thinking === 'Let me run pnpm test first.',
      ),
    ).toBe(true);
    expect(merged.subagents).toHaveLength(1);
    expect(merged.subagents[0].status).toBe('done');
    expect(merged.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'parse', code: 'MALFORMED_JSONL', count: 1 }),
      ]),
    );
  });

  it('supports compacted replacement_history, custom_tool_call, and ParentSession subagent linkage', async () => {
    const rootDir = await makeTempDir('ah-codex-v2-');
    const mainFile = path.join(rootDir, 'rollout-main2.jsonl');
    const subFile = path.join(rootDir, 'rollout-sub2.jsonl');

    await writeFile(
      mainFile,
      [
        JSON.stringify({
          timestamp: '2026-12-07T11:00:00.000Z',
          type: 'session_meta',
          payload: { session_id: 'main-2' },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T11:00:01.000Z',
          type: 'turn_context',
          payload: { cwd: '/repo/two', model: 'gpt-5' },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T11:00:02.000Z',
          type: 'compacted',
          payload: {
            replacement_history: [
              {
                type: 'message',
                role: 'user',
                content: [{ type: 'input_text', text: 'Summary of earlier tasks' }],
              },
            ],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T11:00:03.000Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call',
            name: 'apply_patch',
            call_id: 'patch-1',
            input: '*** Begin Patch\n*** End Patch',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T11:00:04.000Z',
          type: 'response_item',
          payload: {
            type: 'custom_tool_call_output',
            call_id: 'patch-1',
            output: 'Applied patch',
          },
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      subFile,
      [
        JSON.stringify({
          timestamp: '2026-12-07T11:00:05.000Z',
          type: 'session_meta',
          payload: { id: 'sub-2', ParentSession: 'main-2', cwd: '/repo/two' },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T11:00:06.000Z',
          type: 'event_msg',
          payload: { type: 'agent_message', message: 'Subagent done' },
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createCodexPlugin({ rootDir });
    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].id).toBe('main-2');
    expect(sessions[0].cwd).toBe('/repo/two');
    expect(sessions[0].subagentCount).toBe(1);
    expect(sessions[0].hasCompaction).toBe(true);

    const graph = await plugin.parseSession('main-2');
    const merged = mergeSession(graph);
    expect(merged.preCompactionHistory).toHaveLength(1);
    expect(merged.mainChain.some((i) => i.kind === 'call' && i.tool === 'edit' && i.result === 'Applied patch')).toBe(true);
    expect(merged.subagents).toHaveLength(1);
    expect(merged.subagents[0].status).toBe('done');
  });

  it('keeps root session visible when subagent shares session_id, extracts thread_spawn agent_nickname, and prefixes developer/context notices', async () => {
    const rootDir = await makeTempDir('ah-codex-desktop-');
    const dayDir = path.join(rootDir, '2026', '12', '07');
    await mkdir(dayDir, { recursive: true });

    const rootFile = path.join(dayDir, 'rollout-2026-12-07T12-00-00-root-1.jsonl');
    const subFile = path.join(dayDir, 'rollout-2026-12-07T12-01-00-sub-1.jsonl');

    await writeFile(
      rootFile,
      [
        JSON.stringify({
          timestamp: '2026-12-07T12:00:00.000Z',
          type: 'session_meta',
          payload: {
            id: 'root-1',
            session_id: 'root-1',
            cwd: '/workspace/codex-desktop',
            source: 'vscode',
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T12:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'developer',
            content: [{ type: 'input_text', text: '<permissions instructions>Allow workspace writes</permissions instructions>' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T12:00:02.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<app-context>Open file: src/index.ts</app-context>' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T12:00:03.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '<environment_context><cwd>/workspace/codex-desktop</cwd></environment_context>' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T12:00:04.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: '# AGENTS.md instructions for /workspace/codex-desktop\nFollow TDD.' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T12:00:05.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Investigate subagent parsing' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T12:00:06.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Delegating to Heisenberg.' }],
          },
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      subFile,
      [
        JSON.stringify({
          timestamp: '2026-12-07T12:01:00.000Z',
          type: 'session_meta',
          payload: {
            id: 'sub-1',
            session_id: 'root-1',
            cwd: '/workspace/codex-desktop',
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: 'root-1',
                  agent_nickname: 'Heisenberg',
                  agent_role: 'explorer',
                },
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T12:01:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Check codex rollout parser' }],
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-07T12:01:02.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Found id collision.' }],
          },
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createCodexPlugin({ rootDir });
    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'root-1',
      title: 'Investigate subagent parsing',
      subagentCount: 1,
    });

    const graph = await plugin.parseSession('root-1');
    expect(graph.subagents).toHaveLength(1);
    expect(graph.subagents?.[0]).toMatchObject({
      id: 'sub-1',
      role: 'Heisenberg',
    });

    const notices = graph.nodes.filter((n) => n.kind === 'notice');
    expect(notices.map((n) => (n.text ?? '').split('\n')[0])).toEqual([
      '[系统提示词 · developer]',
      '[上下文注入 · app-context]',
      '[上下文注入 · environment_context]',
      '[上下文注入 · AGENTS.md]',
    ]);
  });

  it('supports .jsonl.zst in sessions/ and archived_sessions/, session_index.jsonl titles, .codex-global-state.json projects, and base_instructions', async () => {
    const codexHome = await makeTempDir('ah-codex-home-');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '07');
    const archivedDir = path.join(codexHome, 'archived_sessions');
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(archivedDir, { recursive: true });

    await writeFile(
      path.join(codexHome, 'session_index.jsonl'),
      [
        JSON.stringify({ id: 'sess-active-zst', thread_name: 'Draft Title' }),
        JSON.stringify({ id: 'sess-active-zst', thread_name: 'Authoritative Active Title' }),
        JSON.stringify({ id: 'sess-archived-zst', thread_name: 'Archived Session Title' }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(codexHome, '.codex-global-state.json'),
      JSON.stringify({
        'local-projects': {
          'proj-alpha': {
            name: 'Alpha App',
            rootPaths: ['/workspace/alpha'],
          },
          'proj-beta': {
            name: 'Beta Monorepo',
            rootPaths: ['/workspace/beta', '/workspace/beta/packages/web'],
          },
        },
        'project-order': ['proj-beta', 'proj-alpha'],
        'thread-project-assignments': {
          'sess-active-zst': { projectId: 'proj-alpha' },
        },
      }),
      'utf8',
    );

    const activeLines = [
      JSON.stringify({
        timestamp: '2026-12-07T14:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'sess-active-zst',
          cwd: '/workspace/other-path',
          base_instructions: {
            text: 'You are Codex, an engineering assistant.',
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T14:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<collaboration_mode>Default mode</collaboration_mode>' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T14:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'First user prompt text' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T14:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Active response.' }],
        },
      }),
    ].join('\n');

    const archivedLines = [
      JSON.stringify({
        timestamp: '2026-12-07T13:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'sess-archived-zst',
          cwd: '/workspace/beta/packages/web',
          base_instructions: {
            text: 'Archived base instructions.',
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T13:00:00.500Z',
        type: 'session_meta',
        payload: {
          id: 'sess-archived-zst',
          base_instructions: {
            text: 'Duplicate base instructions should not emit twice.',
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T13:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Original archived prompt' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-07T13:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Archived reply.' }],
        },
      }),
    ].join('\n');

    await writeFile(
      path.join(sessionsDir, 'rollout-2026-12-07T14-00-00-sess-active-zst.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from(activeLines, 'utf8')),
    );
    await writeFile(
      path.join(archivedDir, 'rollout-2026-12-07T13-00-00-sess-archived-zst.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from(archivedLines, 'utf8')),
    );

    const plugin = createCodexPlugin({ rootDir: path.join(codexHome, 'sessions') });
    expect(await plugin.detect()).toBe(true);

    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(2);

    const activeSummary = sessions.find((s) => s.id === 'sess-active-zst');
    expect(activeSummary).toMatchObject({
      id: 'sess-active-zst',
      title: 'Authoritative Active Title',
      projectId: 'proj-alpha',
      projectName: 'Alpha App',
    });

    const archivedSummary = sessions.find((s) => s.id === 'sess-archived-zst');
    expect(archivedSummary).toMatchObject({
      id: 'sess-archived-zst',
      title: 'Archived Session Title',
      projectId: 'proj-beta',
      projectName: 'Beta Monorepo',
    });

    const projects = await plugin.listProjects();
    expect(projects).toEqual([
      {
        id: 'proj-beta',
        agent: 'codex',
        name: 'Beta Monorepo',
        rootPaths: ['/workspace/beta', '/workspace/beta/packages/web'],
        order: 0,
      },
      {
        id: 'proj-alpha',
        agent: 'codex',
        name: 'Alpha App',
        rootPaths: ['/workspace/alpha'],
        order: 1,
      },
    ]);

    const activeGraph = await plugin.parseSession('sess-active-zst');
    expect(activeGraph.meta).toMatchObject({
      title: 'Authoritative Active Title',
      projectId: 'proj-alpha',
      projectName: 'Alpha App',
    });
    expect(activeGraph.nodes[0]).toMatchObject({
      kind: 'notice',
      rawType: 'session_meta:base_instructions',
      text: '[系统提示词 · base_instructions]\nYou are Codex, an engineering assistant.',
    });
    expect(
      activeGraph.nodes.some(
        (n) =>
          n.kind === 'notice' &&
          n.text === '[上下文注入 · collaboration_mode]\n<collaboration_mode>Default mode</collaboration_mode>',
      ),
    ).toBe(true);

    const archivedGraph = await plugin.parseSession('sess-archived-zst');
    expect(archivedGraph.meta).toMatchObject({
      title: 'Archived Session Title',
      projectId: 'proj-beta',
      projectName: 'Beta Monorepo',
    });
    const baseNotices = archivedGraph.nodes.filter(
      (n) => n.rawType === 'session_meta:base_instructions',
    );
    expect(baseNotices).toHaveLength(1);
    expect(baseNotices[0].text).toBe(
      '[系统提示词 · base_instructions]\nArchived base instructions.',
    );
  });

  it('keeps root session visible when subagent .jsonl.zst has a 2nd session_meta with parent id and source vscode', async () => {
    const codexHome = await makeTempDir('ah-codex-multimeta-');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '10');
    await mkdir(sessionsDir, { recursive: true });

    const rootLines = [
      JSON.stringify({
        timestamp: '2026-12-10T10:00:00.000Z',
        type: 'session_meta',
        payload: {
          id: 'root-multi-meta',
          session_id: 'root-multi-meta',
          cwd: '/work/anim',
          source: 'vscode',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T10:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Quantum Computing Primer' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Starting subagent.' }],
        },
      }),
    ].join('\n');

    const subLines = [
      JSON.stringify({
        timestamp: '2026-12-10T10:00:03.000Z',
        type: 'session_meta',
        payload: {
          id: 'sub-multi-meta',
          session_id: 'root-multi-meta',
          cwd: '/work/anim',
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: 'root-multi-meta',
                agent_nickname: 'animator',
              },
            },
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T10:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Render scene 1' }],
        },
      }),
      // Embedded 2nd session_meta carrying parent id + source: 'vscode'
      JSON.stringify({
        timestamp: '2026-12-10T10:00:05.000Z',
        type: 'session_meta',
        payload: {
          id: 'root-multi-meta',
          session_id: 'root-multi-meta',
          cwd: '/work/anim',
          source: 'vscode',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-10T10:00:06.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Scene 1 rendered.' }],
        },
      }),
    ].join('\n');

    await writeFile(
      path.join(sessionsDir, 'rollout-2026-12-10T10-00-00-root-multi-meta.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from(rootLines, 'utf8')),
    );
    await writeFile(
      path.join(sessionsDir, 'rollout-2026-12-10T10-00-03-sub-multi-meta.jsonl.zst'),
      zlib.zstdCompressSync(Buffer.from(subLines, 'utf8')),
    );

    const plugin = createCodexPlugin({ rootDir: path.join(codexHome, 'sessions') });
    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'root-multi-meta',
      title: 'Quantum Computing Primer',
      subagentCount: 1,
    });

    const graph = await plugin.parseSession('root-multi-meta');
    expect(graph.subagents).toHaveLength(1);
    expect(graph.subagents?.[0]).toMatchObject({
      id: 'sub-multi-meta',
      role: 'animator',
    });
  });

  it('resolves multi-folder projects via explicit assignments, projectless-thread-ids, and unambiguous longest-prefix cwd match', async () => {
    const codexHome = await makeTempDir('ah-codex-multiroots-');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '10');
    await mkdir(sessionsDir, { recursive: true });

    await writeFile(
      path.join(codexHome, '.codex-global-state.json'),
      JSON.stringify({
        'local-projects': {
          'proj-multi': {
            name: 'Multi Folder Project',
            rootPaths: ['/work/a', '/work/b'],
          },
        },
        'project-order': ['proj-multi'],
        'thread-project-assignments': {
          'thread-explicit': { projectId: 'proj-multi' },
        },
        'projectless-thread-ids': ['thread-projectless'],
      }),
      'utf8',
    );

    const writeSession = async (id: string, cwd: string, prompt: string) => {
      const lines = [
        JSON.stringify({
          timestamp: '2026-12-10T11:00:00.000Z',
          type: 'session_meta',
          payload: { id, cwd, source: 'vscode' },
        }),
        JSON.stringify({
          timestamp: '2026-12-10T11:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: prompt }],
          },
        }),
      ].join('\n');
      await writeFile(
        path.join(sessionsDir, `rollout-2026-12-10T11-00-00-${id}.jsonl`),
        lines,
        'utf8',
      );
    };

    await writeSession('thread-explicit', '/unrelated/dir', 'Explicitly assigned');
    await writeSession('thread-projectless', '/work/a/sub', 'Explicitly projectless');
    await writeSession('thread-cwd-match', '/work/b/sub', 'Matched by second rootPath');

    const plugin = createCodexPlugin({ rootDir: path.join(codexHome, 'sessions') });
    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(3);

    const sExplicit = sessions.find((s) => s.id === 'thread-explicit');
    const sProjectless = sessions.find((s) => s.id === 'thread-projectless');
    const sCwdMatch = sessions.find((s) => s.id === 'thread-cwd-match');

    expect(sExplicit).toMatchObject({
      projectId: 'proj-multi',
      projectName: 'Multi Folder Project',
    });
    expect(sProjectless?.projectId).toBeUndefined();
    expect(sProjectless?.projectName).toBeUndefined();
    expect(sCwdMatch).toMatchObject({
      projectId: 'proj-multi',
      projectName: 'Multi Folder Project',
    });
  });

  it('merges rootPaths from state_5.sqlite stripping \\\\?\\, skips ambiguous rootPath ties, and resolves worktrees via runtime_workspace_roots', async () => {
    const codexHome = await makeTempDir('ah-codex-sqlite-roots-');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '10');
    await mkdir(sessionsDir, { recursive: true });

    await writeFile(
      path.join(codexHome, '.codex-global-state.json'),
      JSON.stringify({
        'local-projects': {
          'proj-dev': {
            name: '项目开发',
            rootPaths: ['\\\\?\\C:\\Users\\alice\\Documents'],
          },
          'proj-docs': {
            name: '文档归档',
            rootPaths: ['C:\\Users\\alice\\Documents'],
          },
        },
        'project-order': ['proj-dev', 'proj-docs'],
      }),
      'utf8',
    );

    const dbPath = path.join(codexHome, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE project_roots (project_id TEXT, root_path TEXT);
        CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, runtime_workspace_roots TEXT);
      `);
      db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('sqlite-proj-1', '项目开发');
      db.prepare('INSERT INTO project_roots (project_id, root_path) VALUES (?, ?)').run(
        'sqlite-proj-1',
        '\\\\?\\C:\\Users\\alice\\Documents\\projects',
      );
      db.prepare('INSERT INTO threads (id, cwd, runtime_workspace_roots) VALUES (?, ?, ?)').run(
        'thread-worktree',
        'C:\\Users\\alice\\.codex\\worktrees\\w1\\repo',
        JSON.stringify(['\\\\?\\C:\\Users\\alice\\Documents\\projects']),
      );
    } finally {
      db.close();
    }

    const writeSession = async (id: string, cwd: string, prompt: string) => {
      const lines = [
        JSON.stringify({
          timestamp: '2026-12-10T12:00:00.000Z',
          type: 'session_meta',
          payload: { id, cwd, source: 'vscode' },
        }),
        JSON.stringify({
          timestamp: '2026-12-10T12:00:01.000Z',
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: prompt }],
          },
        }),
      ].join('\n');
      await writeFile(
        path.join(sessionsDir, `rollout-2026-12-10T12-00-00-${id}.jsonl`),
        lines,
        'utf8',
      );
    };

    await writeSession('thread-unique-child', 'C:\\Users\\alice\\Documents\\projects', 'AgentPassage模块开发');
    await writeSession('thread-tied-parent', 'C:\\Users\\alice\\Documents', 'Ambiguous shared root');
    await writeSession('thread-worktree', 'C:\\Users\\alice\\.codex\\worktrees\\w1\\repo', 'Worktree task');

    const plugin = createCodexPlugin({ rootDir: path.join(codexHome, 'sessions') });
    const projects = await plugin.listProjects();
    const devProj = projects.find((p) => p.id === 'proj-dev');
    expect(devProj?.rootPaths).toEqual([
      'C:\\Users\\alice\\Documents',
      'C:\\Users\\alice\\Documents\\projects',
    ]);

    const sessions = await plugin.listSessions();
    const uniqueChild = sessions.find((s) => s.id === 'thread-unique-child');
    const tiedParent = sessions.find((s) => s.id === 'thread-tied-parent');
    const worktree = sessions.find((s) => s.id === 'thread-worktree');

    expect(uniqueChild).toMatchObject({ projectId: 'proj-dev', projectName: '项目开发' });
    expect(tiedParent?.projectId).toBeUndefined();
    expect(tiedParent?.projectName).toBeUndefined();
    expect(worktree).toMatchObject({ projectId: 'proj-dev', projectName: '项目开发' });
  });

  it('extracts informative compactSummary from retained_context and replacement_history across multi-compaction Codex sessions', async () => {
    const codexHome = await makeTempDir('ah-codex-multicompact-');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '12');
    await mkdir(sessionsDir, { recursive: true });

    const lines = [
      JSON.stringify({
        timestamp: '2026-12-12T10:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'codex-multi-compact', cwd: '/workspace/multi', source: 'vscode' },
      }),
      JSON.stringify({
        timestamp: '2026-12-12T10:01:00.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Phase 1 prompt' }] },
      }),
      JSON.stringify({
        timestamp: '2026-12-12T10:02:00.000Z',
        type: 'compacted',
        payload: {
          message: '',
          retained_context: {
            summary: 'Phase 1 completed database schema migration.',
            user_messages: ['Phase 1 prompt'],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-12T10:03:00.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Phase 2 prompt' }] },
      }),
      JSON.stringify({
        timestamp: '2026-12-12T10:04:00.000Z',
        type: 'compacted',
        payload: {
          replacement_history: [
            {
              type: 'message',
              role: 'developer',
              content: [{ type: 'input_text', text: '<permissions instructions>Allow all</permissions instructions>' }],
            },
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: '<summary>Phase 2 wired API routes and passed unit tests.</summary>' }],
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-12T10:05:00.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Phase 3 active prompt' }] },
      }),
    ].join('\n');

    await writeFile(
      path.join(sessionsDir, 'rollout-2026-12-12T10-00-00-codex-multi-compact.jsonl'),
      lines,
      'utf8',
    );

    const plugin = createCodexPlugin({ rootDir: path.join(codexHome, 'sessions') });
    const graph = await plugin.parseSession('codex-multi-compact');
    const merged = mergeSession(graph);

    expect(merged.preCompactionHistory).toHaveLength(2);
    expect(merged.preCompactionHistory[0].summary).toContain(
      'Phase 1 completed database schema migration.',
    );
    expect(merged.preCompactionHistory[0].summary).toContain('Phase 1 prompt');
    expect(merged.preCompactionHistory[1].summary).toBe(
      'Phase 2 wired API routes and passed unit tests.',
    );
    expect(merged.preCompactionHistory[1].items[0].kind).toBe('compact');
    expect(merged.mainChain.map((i) => i.kind)).toEqual(['compact', 'user']);
    expect(merged.mainChain[1].text).toBe('Phase 3 active prompt');
  });

  it('formats server-side encrypted compaction summary with deduplicated retained user messages and records ENCRYPTED_COMPACTION_SUMMARY loss', async () => {
    const codexHome = await makeTempDir('ah-codex-encrypted-compact-');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '13');
    await mkdir(sessionsDir, { recursive: true });

    const longPrompt = `Long prompt detail ${'a'.repeat(300)}`;
    const lines = [
      JSON.stringify({
        timestamp: '2026-12-13T01:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'codex-encrypted-compact', cwd: '/workspace/enc', source: 'vscode' },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T01:01:00.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First retained request' }] },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T01:02:00.000Z',
        type: 'compacted',
        payload: {
          message: '',
          retained_context: {
            user_messages: ['First retained request', 'Duplicate request'],
          },
          replacement_history: [
            {
              type: 'message',
              role: 'developer',
              content: [{ type: 'input_text', text: '<permissions instructions>Allow all</permissions instructions>' }],
            },
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: '<environment_context><cwd>/workspace/enc</cwd></environment_context>' }],
            },
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Duplicate request' }],
            },
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: 'Second user request' }],
            },
            {
              type: 'message',
              role: 'user',
              content: [{ type: 'input_text', text: longPrompt }],
            },
            {
              type: 'compaction',
              encrypted_content: 'gAAAAABencryptedServerSideCompactionBlob==',
            },
          ],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T01:03:00.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue after compaction' }] },
      }),
    ].join('\n');

    await writeFile(
      path.join(sessionsDir, 'rollout-2026-12-13T01-00-00-codex-encrypted-compact.jsonl'),
      lines,
      'utf8',
    );

    const plugin = createCodexPlugin({ rootDir: path.join(codexHome, 'sessions') });
    const graph = await plugin.parseSession('codex-encrypted-compact');

    expect(graph.losses).toEqual([
      {
        stage: 'parse',
        code: 'ENCRYPTED_COMPACTION_SUMMARY',
        message: 'Codex server-side compaction summary is encrypted and cannot be decrypted locally.',
      },
    ]);

    const compactNode = graph.nodes.find((n) => n.kind === 'compact');
    expect(compactNode?.compactSummary).toBeDefined();
    expect(compactNode?.compactSummary).toContain('[Codex 服务端加密压缩摘要，本地无法解密]\n保留的用户诉求：\n');
    expect(compactNode?.compactSummary).toContain('- First retained request');
    expect(compactNode?.compactSummary).toContain('- Second user request');
    expect(compactNode?.compactSummary?.split('- Duplicate request').length).toBe(2);
    expect(compactNode?.compactSummary).not.toContain('permissions instructions');
    expect(compactNode?.compactSummary).not.toContain('environment_context');
    expect(compactNode?.compactSummary).toContain('Long prompt detail ');
    expect(compactNode?.compactSummary).toContain('…');
    expect(compactNode?.compactSummary).not.toContain('a'.repeat(300));

    const merged = mergeSession(graph);
    expect(merged.preCompactionHistory).toHaveLength(1);
    expect(merged.preCompactionHistory[0].summary).toBe(compactNode?.compactSummary);
    expect(merged.losses).toContainEqual({
      stage: 'parse',
      code: 'ENCRYPTED_COMPACTION_SUMMARY',
      message: 'Codex server-side compaction summary is encrypted and cannot be decrypted locally.',
    });
  });

  it('links spawn_agent calls and SubAgentActivity / sub_agent_activity with subagentId and spawnCallId after mergeSession', async () => {
    const codexHome = await makeTempDir('ah-codex-bidir-link-');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '13');
    await mkdir(sessionsDir, { recursive: true });

    const rootLines = [
      JSON.stringify({
        timestamp: '2026-12-13T02:00:00.000Z',
        type: 'session_meta',
        payload: { id: 'root-bidir', cwd: '/workspace/bidir', source: 'vscode' },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Run two subagents' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'spawn_agent',
          call_id: 'call-spawn-1',
          arguments: JSON.stringify({ task_name: 'Check API' }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:00:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'SubAgentActivity',
            kind: 'started',
            id: 'call-spawn-1',
            agent_thread_id: 'sub-child-1',
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call-spawn-1',
          output: '{"status":"ok"}',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:00:05.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'spawn_agent',
          call_id: 'call-spawn-2',
          arguments: JSON.stringify({ prompt: 'Verify tests' }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:00:06.000Z',
        type: 'event_msg',
        payload: {
          type: 'sub_agent_activity',
          kind: 'started',
          event_id: 'call-spawn-2',
          agent_thread_id: 'sub-child-2',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:00:07.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call-spawn-2',
          output: '{"status":"ok"}',
        },
      }),
    ].join('\n');

    const makeSubLines = (id: string, nick: string, reply: string) =>
      [
        JSON.stringify({
          timestamp: '2026-12-13T02:00:02.500Z',
          type: 'session_meta',
          payload: {
            id,
            cwd: '/workspace/bidir',
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: 'root-bidir',
                  agent_nickname: nick,
                },
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T02:00:03.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: reply }] },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T02:00:03.500Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] },
        }),
      ].join('\n');

    await writeFile(
      path.join(sessionsDir, 'rollout-2026-12-13T02-00-00-root-bidir.jsonl'),
      rootLines,
      'utf8',
    );
    await writeFile(
      path.join(sessionsDir, 'rollout-2026-12-13T02-00-02-sub-child-1.jsonl'),
      makeSubLines('sub-child-1', 'reviewer', 'API OK'),
      'utf8',
    );
    await writeFile(
      path.join(sessionsDir, 'rollout-2026-12-13T02-00-05-sub-child-2.jsonl'),
      makeSubLines('sub-child-2', 'tester', 'Tests OK'),
      'utf8',
    );

    const plugin = createCodexPlugin({ rootDir: path.join(codexHome, 'sessions') });
    const graph = await plugin.parseSession('root-bidir');
    const merged = mergeSession(graph);

    const c1 = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'call-spawn-1');
    const c2 = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'call-spawn-2');
    const s1 = merged.subagents.find((s) => s.id === 'sub-child-1');
    const s2 = merged.subagents.find((s) => s.id === 'sub-child-2');

    expect(c1?.subagentId).toBe('sub-child-1');
    expect(s1).toMatchObject({
      id: 'sub-child-1',
      spawnCallId: 'call-spawn-1',
      spawnAnchorId: '#call-1',
    });

    expect(c2?.subagentId).toBe('sub-child-2');
    expect(s2).toMatchObject({
      id: 'sub-child-2',
      spawnCallId: 'call-spawn-2',
      spawnAnchorId: '#call-2',
    });
  });

  it('links Codex Desktop exec spawn_agent calls (both CollabAgentToolCall and output JSON) to single and parallel subagents without linking later wait_agent calls', async () => {
    const codexHome = await makeTempDir('ah-codex-exec-spawn-');
    const sessionsDir = path.join(codexHome, 'sessions', '2026', '12', '13');
    await mkdir(sessionsDir, { recursive: true });

    const subUuid1 = '019d8000-0000-7000-8000-000000000001';
    const subUuid2 = '019d8000-0000-7000-8000-000000000002';

    const rootLines = [
      JSON.stringify({
        timestamp: '2026-12-13T02:30:00.000Z',
        type: 'session_meta',
        payload: { id: 'root-exec-spawn', cwd: '/workspace/exec-spawn', source: 'vscode' },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:30:01.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Spawn two parallel subagents via exec' }],
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:30:02.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec',
          call_id: 'call-exec-spawn',
          input:
            'const [a, b] = await Promise.all([tools.multi_agent_v1__spawn_agent({ message: "Audit A" }), tools.multi_agent_v1__spawn_agent({ message: "Audit B" })]); return { a, b };',
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:30:03.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'CollabAgentToolCall',
            tool: 'spawn_agent',
            receiver_thread_ids: [subUuid1, subUuid2],
            receiver_agents: [
              { thread_id: subUuid1, agent_nickname: 'Aristotle' },
              { thread_id: subUuid2, agent_nickname: 'Bohr' },
            ],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:30:04.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call-exec-spawn',
          output: JSON.stringify({
            a: { agent_id: subUuid1 },
            b: { agent_id: subUuid2 },
          }),
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:30:05.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec',
          call_id: 'call-exec-wait',
          input: `await tools.multi_agent_v1__wait_agent({ targets: ["${subUuid1}", "${subUuid2}"] });`,
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:30:06.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: {
            type: 'CollabAgentToolCall',
            tool: 'wait_agent',
            receiver_thread_ids: [subUuid1, subUuid2],
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-12-13T02:30:07.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call-exec-wait',
          output: JSON.stringify({
            status: { [subUuid1]: { completed: 'A ok' }, [subUuid2]: { completed: 'B ok' } },
          }),
        },
      }),
    ].join('\n');

    const makeSubLines = (id: string, nick: string, reply: string) =>
      [
        JSON.stringify({
          timestamp: '2026-12-13T02:30:02.500Z',
          type: 'session_meta',
          payload: {
            id,
            cwd: '/workspace/exec-spawn',
            source: {
              subagent: {
                thread_spawn: {
                  parent_thread_id: 'root-exec-spawn',
                  agent_nickname: nick,
                },
              },
            },
          },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T02:30:03.000Z',
          type: 'response_item',
          payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: reply }] },
        }),
        JSON.stringify({
          timestamp: '2026-12-13T02:30:03.500Z',
          type: 'response_item',
          payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: reply }] },
        }),
      ].join('\n');

    await writeFile(
      path.join(sessionsDir, 'rollout-2026-12-13T02-30-00-root-exec-spawn.jsonl'),
      rootLines,
      'utf8',
    );
    await writeFile(
      path.join(sessionsDir, `rollout-2026-12-13T02-30-02-${subUuid1}.jsonl`),
      makeSubLines(subUuid1, 'Aristotle', 'Audit A done'),
      'utf8',
    );
    await writeFile(
      path.join(sessionsDir, `rollout-2026-12-13T02-30-02-${subUuid2}.jsonl`),
      makeSubLines(subUuid2, 'Bohr', 'Audit B done'),
      'utf8',
    );

    const plugin = createCodexPlugin({ rootDir: path.join(codexHome, 'sessions') });
    const graph = await plugin.parseSession('root-exec-spawn');
    const merged = mergeSession(graph);

    const spawnCall = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'call-exec-spawn');
    const waitCall = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'call-exec-wait');
    const sub1 = merged.subagents.find((s) => s.id === subUuid1);
    const sub2 = merged.subagents.find((s) => s.id === subUuid2);

    expect(spawnCall?.subagentId).toBe(subUuid1);
    expect((spawnCall as { subagentIds?: string[] } | undefined)?.subagentIds).toEqual([
      subUuid1,
      subUuid2,
    ]);
    expect(waitCall?.subagentId).toBeUndefined();
    expect((waitCall as { subagentIds?: string[] } | undefined)?.subagentIds).toBeUndefined();

    expect(sub1).toMatchObject({
      id: subUuid1,
      spawnCallId: 'call-exec-spawn',
      spawnAnchorId: spawnCall?.anchorId,
    });
    expect(sub2).toMatchObject({
      id: subUuid2,
      spawnCallId: 'call-exec-spawn',
      spawnAnchorId: spawnCall?.anchorId,
    });
  });
});
