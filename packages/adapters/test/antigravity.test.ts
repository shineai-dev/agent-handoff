import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentPluginSchema, mergeSession } from '@agent-handoff/core';
import {
  createAntigravityPlugin,
  createBuiltinPlugins,
  querySqliteReadOnly,
} from '../src/index.js';
import { countPendingCalls } from '../src/shared/utils.js';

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

describe('querySqliteReadOnly', () => {
  it('returns [] cleanly when database file does not exist or query fails', async () => {
    const dir = await makeTempDir('ah-sqlite-');
    const missing = await querySqliteReadOnly(path.join(dir, 'missing.db'), 'SELECT 1');
    expect(missing).toEqual([]);

    const dbPath = path.join(dir, 'bad.db');
    await writeFile(dbPath, 'not a sqlite db', 'utf8');
    const bad = await querySqliteReadOnly(dbPath, 'SELECT * FROM nope');
    expect(bad).toEqual([]);
  });
});

describe('createAntigravityPlugin', () => {
  it('discovers transcripts, reads conversation_summaries.db, pairs calls/subagents, and merges cleanly', async () => {
    const rootDir = await makeTempDir('ah-agy-');
    const convLogs = path.join(rootDir, 'brain', 'conv-1', '.system_generated', 'logs');
    const subLogs = path.join(rootDir, 'brain', 'sub-1', '.system_generated', 'logs');
    await mkdir(convLogs, { recursive: true });
    await mkdir(subLogs, { recursive: true });

    const dbPath = path.join(rootDir, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          workspace_uris TEXT,
          last_modified_time TEXT,
          project_id TEXT
        );
      `);
      const insert = db.prepare(
        'INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, last_modified_time, project_id) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insert.run(
        'conv-1',
        'Fix Windows Path Parsing',
        'Fix Windows Path Parsing',
        JSON.stringify(['file:///c:/Users/test/repo']),
        '2026-12-07T10:05:00.000Z',
        'proj-repo',
      );
    } finally {
      db.close();
    }

    const mainLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-07T10:00:00.000Z',
        content:
          '<USER_REQUEST>\nFix the file URI path parser\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nOS: windows\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-07T10:00:02.000Z',
        thinking: 'Let me inspect the path helper and delegate research.',
        content: 'Checking the parser and spawning a helper.',
        input_tokens: 1500,
        cache_read_tokens: 500,
        output_tokens: 80,
        tool_calls: [
          {
            name: 'read_file',
            args: { Path: 'src/path.ts' },
          },
          {
            id: 'call-sub-1',
            name: 'invoke_subagent',
            args: { task: 'Check POSIX edge cases' },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-07T10:00:03.000Z',
        content: 'Created At: 2026-12-07T10:00:03Z\nCompleted At: 2026-12-07T10:00:03Z\nexport function parseUri() {}',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        call_id: 'call-sub-1',
        created_at: '2026-12-07T10:00:04.000Z',
        content: JSON.stringify({ conversationId: 'sub-1', status: 'done' }),
      }),
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM',
        created_at: '2026-12-07T10:00:05.000Z',
        content: 'Rate limit retry succeeded.',
      }),
      '{corrupt jsonl line',
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-07T10:00:06.000Z',
        input_tokens: 200,
        cache_read_tokens: 100,
        output_tokens: 40,
        content: 'Fixed the file URI parser for Windows and POSIX.',
      }),
    ];

    const subLines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-07T10:00:03.100Z',
        content: '<USER_REQUEST>\nCheck POSIX edge cases\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-07T10:00:03.900Z',
        content: 'POSIX file:///home/user/repo paths resolve to /home/user/repo.',
      }),
    ];

    await writeFile(path.join(convLogs, 'transcript_full.jsonl'), mainLines.join('\n'), 'utf8');
    await writeFile(path.join(subLogs, 'transcript_full.jsonl'), subLines.join('\n'), 'utf8');

    const plugin = createAntigravityPlugin({ rootDirs: [rootDir] });
    expect(() => AgentPluginSchema.parse(plugin)).not.toThrow();
    expect(await plugin.detect()).toBe(true);

    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'conv-1',
      agent: 'antigravity',
      title: 'Fix Windows Path Parsing',
      cwd: 'c:\\Users\\test\\repo',
      projectId: 'proj-repo',
      projectName: 'repo',
      subagentCount: 1,
      pendingCallCount: 0,
    });

    const projects = await plugin.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      id: 'proj-repo',
      agent: 'antigravity',
      name: 'repo',
    });

    const graph = await plugin.parseSession('conv-1');
    expect(graph.meta.cwd).toBe('c:\\Users\\test\\repo');
    expect(graph.meta.title).toBe('Fix Windows Path Parsing');
    expect(graph.usage?.total).toEqual({
      input: 1700,
      output: 120,
      cacheRead: 600,
      cacheWrite: 0,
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
    const userItem = normalized.mainChain.find((n) => n.kind === 'user');
    expect(userItem?.text).toBe('Fix the file URI path parser');
    expect(
      normalized.mainChain.some((n) => n.kind === 'user' && n.text.includes('<ADDITIONAL_METADATA>')),
    ).toBe(false);

    const metaNotice = normalized.mainChain.find(
      (n) => n.kind === 'notice' && n.text.startsWith('[上下文注入 · metadata]'),
    );
    expect(metaNotice?.text).toBe('[上下文注入 · metadata]\nOS: windows');

    const plannerItem = normalized.mainChain.find(
      (n) => n.kind === 'assistant' && n.thinking !== undefined,
    );
    expect(plannerItem?.thinking).toBe('Let me inspect the path helper and delegate research.');

    const calls = normalized.mainChain.filter((n) => n.kind === 'call');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.status).toBe('ok');
    expect(calls[0]?.result).toContain('export function parseUri() {}');
    expect(calls[1]?.status).toBe('ok');

    const systemNotice = normalized.mainChain.find(
      (n) => n.kind === 'notice' && n.text.startsWith('[系统提示词 · system]'),
    );
    expect(systemNotice?.text).toBe('[系统提示词 · system]\nRate limit retry succeeded.');
    expect(normalized.subagents).toHaveLength(1);
    expect(normalized.subagents[0]?.status).toBe('done');
  });

  it('falls back gracefully when conversation_summaries.db is absent and parses transcript.jsonl + POSIX URIs', async () => {
    const rootDir = await makeTempDir('ah-agy-nodb-');
    const convLogs = path.join(rootDir, 'brain', 'conv-2', '.system_generated', 'logs');
    await mkdir(convLogs, { recursive: true });

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-07T11:00:00.000Z',
        content:
          '<USER_REQUEST>\nRun tests on Linux\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nWorkspace: file:///home/dev/project\n</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-07T11:00:01.000Z',
        content: 'All tests passed.',
      }),
    ];
    await writeFile(path.join(convLogs, 'transcript.jsonl'), lines.join('\n'), 'utf8');

    const plugin = createAntigravityPlugin({ rootDirs: [rootDir] });
    expect(await plugin.detect()).toBe(true);

    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: 'conv-2',
      title: 'Run tests on Linux',
      cwd: '/home/dev/project',
    });

    const graph = await plugin.parseSession('conv-2');
    const normalized = mergeSession(graph);
    expect(normalized.meta.cwd).toBe('/home/dev/project');
    expect(normalized.mainChain.find((n) => n.kind === 'user')?.text).toBe('Run tests on Linux');
    expect(
      normalized.mainChain.some(
        (n) =>
          n.kind === 'notice' &&
          n.text === '[上下文注入 · metadata]\nWorkspace: file:///home/dev/project',
      ),
    ).toBe(true);

    const builtins = createBuiltinPlugins({ antigravityRootDirs: [rootDir] });
    expect(builtins.map((p) => p.id)).toEqual([
      'antigravity',
      'codex',
      'workbuddy',
      'dsh',
      'codebuddy',
      'claude',
      'opencode',
      'pi',
    ]);
  });

  it('omits projectId/projectName when cwd is empty and returns empty listProjects when db is absent', async () => {
    const rootDir = await makeTempDir('ah-agy-empty-');
    const convLogs = path.join(rootDir, 'brain', 'conv-empty', '.system_generated', 'logs');
    await mkdir(convLogs, { recursive: true });
    await writeFile(
      path.join(convLogs, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-07T11:00:00.000Z',
        content: '<USER_REQUEST>\nNo cwd here\n</USER_REQUEST>',
      }),
      'utf8',
    );

    const plugin = createAntigravityPlugin({ rootDirs: [rootDir] });
    expect(await plugin.listProjects()).toEqual([]);
    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]?.cwd).toBe('');
    expect(list[0]?.projectId).toBeUndefined();
    expect(list[0]?.projectName).toBeUndefined();
  });

  it('pairs ERROR_MESSAGE with failed tool calls in FIFO order, emits SYSTEM_MESSAGE/unpaired ERROR_MESSAGE notices, and clears stale pending calls across turns', async () => {
    const rootDir = await makeTempDir('ah-agy-err-fifo-');
    const convLogs = path.join(rootDir, 'brain', 'conv-err', '.system_generated', 'logs');
    await mkdir(convLogs, { recursive: true });

    const lines = [
      // Turn 1: 2 tool calls -> 1 GENERIC + 1 ERROR_MESSAGE
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-08T10:00:00.000Z',
        content: '<USER_REQUEST>\nCheck repo and run build\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T10:00:01.000Z',
        content: 'Reading config and running command.',
        tool_calls: [
          { name: 'read_file', args: { Path: 'package.json' } },
          { name: 'run_command', args: { CommandLine: 'pnpm build' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-08T10:00:02.000Z',
        content: 'Created At: 2026-12-08T10:00:02Z\n{"name":"demo"}',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        created_at: '2026-12-08T10:00:03.000Z',
        content: 'Command failed with exit code 1',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-08T10:00:04.000Z',
        content: 'Context window checkpoint saved.',
      }),
      JSON.stringify({
        step_index: 5,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        created_at: '2026-12-08T10:00:04.500Z',
        content: 'Transient telemetry timeout',
      }),
      // Turn 2: 3 tool calls -> 3 GENERIC results
      JSON.stringify({
        step_index: 6,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-08T10:01:00.000Z',
        content: '<USER_REQUEST>\nSearch docs instead\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T10:01:01.000Z',
        content: 'Updating focus and searching web.',
        tool_calls: [
          { name: 'update_focus', args: { topic: 'build' } },
          { name: 'search_web', args: { query: 'vite error' } },
          { name: 'search_web', args: { query: 'tsup error' } },
        ],
      }),
      JSON.stringify({
        step_index: 8,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-08T10:01:02.000Z',
        content: 'Focus updated',
      }),
      JSON.stringify({
        step_index: 9,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-08T10:01:03.000Z',
        content: 'Vite results',
      }),
      JSON.stringify({
        step_index: 10,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-08T10:01:04.000Z',
        content: 'Tsup results',
      }),
    ];

    await writeFile(path.join(convLogs, 'transcript_full.jsonl'), lines.join('\n'), 'utf8');

    const plugin = createAntigravityPlugin({ rootDirs: [rootDir] });
    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]?.pendingCallCount).toBe(0);

    const graph = await plugin.parseSession('conv-err');
    const merged = mergeSession(graph);

    const calls = merged.mainChain.filter((n) => n.kind === 'call');
    expect(calls).toHaveLength(5);
    expect(calls[0]).toMatchObject({ tool: 'read', status: 'ok', result: '{"name":"demo"}' });
    expect(calls[1]).toMatchObject({
      tool: 'shell',
      status: 'error',
      result: 'Command failed with exit code 1',
    });
    expect(calls[2]).toMatchObject({ status: 'ok', result: 'Focus updated' });
    expect(calls[3]).toMatchObject({ status: 'ok', result: 'Vite results' });
    expect(calls[4]).toMatchObject({ status: 'ok', result: 'Tsup results' });

    expect(
      merged.mainChain.some(
        (n) =>
          n.kind === 'notice' &&
          n.text === '[系统通知 · SYSTEM_MESSAGE]\nContext window checkpoint saved.',
      ),
    ).toBe(true);
    expect(
      merged.mainChain.some(
        (n) =>
          n.kind === 'notice' &&
          n.text === '[错误记录 · ERROR_MESSAGE]\nTransient telemetry timeout',
      ),
    ).toBe(true);
  });

  it('clears stale pending calls when a new USER_INPUT or post-non-tool PLANNER_RESPONSE starts', async () => {
    const rootDir = await makeTempDir('ah-agy-stale-');
    const convLogs = path.join(rootDir, 'brain', 'conv-stale', '.system_generated', 'logs');
    await mkdir(convLogs, { recursive: true });

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-08T11:00:00.000Z',
        content: '<USER_REQUEST>\nRun slow command\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T11:00:01.000Z',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 60' } }],
      }),
      // Interrupted call: a non-tool PLANNER_RESPONSE arrives, then a new PLANNER_RESPONSE with tool_calls
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T11:00:05.000Z',
        content: 'Command was interrupted, trying another approach.',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T11:00:06.000Z',
        tool_calls: [{ name: 'read_file', args: { Path: 'README.md' } }],
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-08T11:00:07.000Z',
        content: '# README',
      }),
      // Another interrupted call cleared by USER_INPUT
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T11:00:08.000Z',
        tool_calls: [{ name: 'read_file', args: { Path: 'never-finished.ts' } }],
      }),
      JSON.stringify({
        step_index: 6,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-08T11:01:00.000Z',
        content: '<USER_REQUEST>\nNew turn\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 7,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-08T11:01:01.000Z',
        tool_calls: [{ name: 'search_web', args: { query: 'final' } }],
      }),
      JSON.stringify({
        step_index: 8,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-08T11:01:02.000Z',
        content: 'Final search result',
      }),
    ];

    await writeFile(path.join(convLogs, 'transcript_full.jsonl'), lines.join('\n'), 'utf8');

    const plugin = createAntigravityPlugin({ rootDirs: [rootDir] });
    const graph = await plugin.parseSession('conv-stale');
    const merged = mergeSession(graph);
    const calls = merged.mainChain.filter((n) => n.kind === 'call');
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({ tool: 'shell', status: 'interrupted' });
    expect(calls[1]).toMatchObject({ tool: 'read', status: 'ok', result: '# README' });
    expect(calls[2]).toMatchObject({ tool: 'read', status: 'interrupted' });
    expect(calls[3]).toMatchObject({ status: 'ok', result: 'Final search result' });
  });

  it('groups sessions by real project_id + conversations_fts.project across shared folders and leaves pseudo/missing project_ids unassigned', async () => {
    const rootDir = await makeTempDir('ah-agy-real-projects-');
    const convIds = [
      'conv-docs',
      'conv-agent',
      'conv-docs-2',
      'conv-cli',
      'conv-outside',
      'conv-empty-pid',
      'conv-no-db',
    ];
    for (const id of convIds) {
      const logsDir = path.join(rootDir, 'brain', id, '.system_generated', 'logs');
      await mkdir(logsDir, { recursive: true });
      const metaLine =
        id === 'conv-no-db'
          ? '<USER_REQUEST>\nNo DB row\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nWorkspace: file:///C:/Temp/meta-only\n</ADDITIONAL_METADATA>'
          : `<USER_REQUEST>\nSession ${id}\n</USER_REQUEST>`;
      await writeFile(
        path.join(logsDir, 'transcript_full.jsonl'),
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-10T10:00:00.000Z',
          content: metaLine,
        }),
        'utf8',
      );
    }

    const dbPath = path.join(rootDir, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          workspace_uris TEXT,
          last_modified_time TEXT,
          project_id TEXT
        );
        CREATE TABLE conversations_fts (
          conversation_id TEXT,
          project TEXT
        );
      `);
      const insertSummary = db.prepare(
        'INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, last_modified_time, project_id) VALUES (?, ?, ?, ?, ?, ?)',
      );
      const insertFts = db.prepare(
        'INSERT INTO conversations_fts (conversation_id, project) VALUES (?, ?)',
      );

      insertSummary.run(
        'conv-docs',
        'Docs task',
        'Docs task',
        JSON.stringify(['file:///C:/Users/alice/Documents']),
        '2026-12-10T10:05:00.000Z',
        'proj-docs',
      );
      insertFts.run('conv-docs', 'Documents');

      insertSummary.run(
        'conv-agent',
        'Agent config task',
        'Agent config task',
        JSON.stringify(['file:///C:/Users/alice/Documents']),
        '2026-12-10T10:06:00.000Z',
        'proj-agent',
      );
      insertFts.run('conv-agent', 'Agent配置');

      insertSummary.run(
        'conv-docs-2',
        'Second docs task',
        'Second docs task',
        JSON.stringify(['file:///C:/Users/alice/Documents']),
        '2026-12-10T10:07:00.000Z',
        'proj-docs',
      );
      insertFts.run('conv-docs-2', '');

      insertSummary.run(
        'conv-cli',
        'CLI scratch',
        'CLI scratch',
        JSON.stringify(['file:///C:/Temp/cli-scratch']),
        '2026-12-10T10:08:00.000Z',
        'default-cli-project',
      );
      insertSummary.run(
        'conv-outside',
        'Outside project',
        'Outside project',
        JSON.stringify(['file:///C:/Temp/outside']),
        '2026-12-10T10:09:00.000Z',
        'outside-of-project',
      );
      insertSummary.run(
        'conv-empty-pid',
        'Empty pid',
        'Empty pid',
        JSON.stringify(['file:///C:/Temp/empty-pid']),
        '2026-12-10T10:10:00.000Z',
        '',
      );
    } finally {
      db.close();
    }

    const plugin = createAntigravityPlugin({ rootDirs: [rootDir] });
    const projects = await plugin.listProjects();
    expect(projects).toHaveLength(2);
    expect(projects.map((p) => ({ id: p.id, name: p.name }))).toEqual([
      { id: 'proj-agent', name: 'Agent配置' },
      { id: 'proj-docs', name: 'Documents' },
    ]);

    const sessions = await plugin.listSessions();
    const byId = new Map(sessions.map((s) => [s.id, s]));

    expect(byId.get('conv-docs')).toMatchObject({
      projectId: 'proj-docs',
      projectName: 'Documents',
    });
    expect(byId.get('conv-docs-2')).toMatchObject({
      projectId: 'proj-docs',
      projectName: 'Documents',
    });
    expect(byId.get('conv-agent')).toMatchObject({
      projectId: 'proj-agent',
      projectName: 'Agent配置',
    });

    for (const unassignedId of ['conv-cli', 'conv-outside', 'conv-empty-pid', 'conv-no-db']) {
      const s = byId.get(unassignedId);
      expect(s?.projectId).toBeUndefined();
      expect(s?.projectName).toBeUndefined();
    }

    const agentGraph = await plugin.parseSession('conv-agent');
    expect(agentGraph.meta.projectId).toBe('proj-agent');
    expect(agentGraph.meta.projectName).toBe('Agent配置');

    const cliGraph = await plugin.parseSession('conv-cli');
    expect(cliGraph.meta.projectId).toBeUndefined();
    expect(cliGraph.meta.projectName).toBeUndefined();
  });

  it('excludes DB child conversations from listSessions and attaches them to parent via parent_conversation_id', async () => {
    const rootDir = await makeTempDir('ah-agy-db-children-');
    const rootId = 'conv-root-1';
    const child1Id = 'conv-child-1';
    const child2Id = 'conv-child-2';

    for (const id of [rootId, child1Id, child2Id]) {
      const logsDir = path.join(rootDir, 'brain', id, '.system_generated', 'logs');
      await mkdir(logsDir, { recursive: true });
      await writeFile(
        path.join(logsDir, 'transcript_full.jsonl'),
        [
          JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            created_at: '2026-12-12T10:00:00.000Z',
            content: `<USER_REQUEST>\nPrompt for ${id}\n</USER_REQUEST>`,
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            created_at: '2026-12-12T10:00:05.000Z',
            content: `Response from ${id}`,
          }),
        ].join('\n'),
        'utf8',
      );
    }

    const dbPath = path.join(rootDir, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          workspace_uris TEXT,
          last_modified_time TEXT,
          project_id TEXT,
          parent_conversation_id TEXT,
          nesting_depth INTEGER,
          agent_name TEXT
        );
      `);
      const insert = db.prepare(
        'INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, last_modified_time, project_id, parent_conversation_id, nesting_depth, agent_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      insert.run(
        rootId,
        'Root Orchestrator Session',
        'Root Orchestrator Session',
        JSON.stringify(['file:///c:/Users/test/repo']),
        '2026-12-12T10:05:00.000Z',
        'proj-repo',
        '',
        0,
        'orchestrator',
      );
      insert.run(
        child1Id,
        'Audit auth middleware',
        'Audit auth middleware',
        JSON.stringify(['file:///c:/Users/test/repo']),
        '2026-12-12T10:02:00.000Z',
        'proj-repo',
        rootId,
        1,
        'security-reviewer',
      );
      insert.run(
        child2Id,
        'Verify test coverage',
        'Verify test coverage',
        JSON.stringify(['file:///c:/Users/test/repo']),
        '2026-12-12T10:03:00.000Z',
        'proj-repo',
        rootId,
        1,
        'qa-verifier',
      );
    } finally {
      db.close();
    }

    const plugin = createAntigravityPlugin({ rootDirs: [rootDir] });
    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      id: rootId,
      title: 'Root Orchestrator Session',
      subagentCount: 2,
    });

    const graph = await plugin.parseSession(rootId);
    expect(graph.subagents).toHaveLength(2);
    const subById = new Map((graph.subagents ?? []).map((s) => [s.id, s]));
    expect(subById.get(child1Id)).toMatchObject({
      id: child1Id,
      role: 'security-reviewer',
      task: 'Audit auth middleware',
    });
    expect(subById.get(child2Id)).toMatchObject({
      id: child2Id,
      role: 'qa-verifier',
      task: 'Verify test coverage',
    });
    expect(subById.get(child1Id)?.graph?.meta.sessionId).toBe(child1Id);
    expect(subById.get(child2Id)?.graph?.meta.sessionId).toBe(child2Id);
  });

  it('populates call.subagentId and subagent.spawnCallId for invoke_subagent calls and cross-links after mergeSession', async () => {
    const rootDir = await makeTempDir('ah-agy-bidir-link-');
    const rootLogs = path.join(rootDir, 'brain', 'conv-parent', '.system_generated', 'logs');
    const childLogs = path.join(rootDir, 'brain', 'conv-child-99', '.system_generated', 'logs');
    await mkdir(rootLogs, { recursive: true });
    await mkdir(childLogs, { recursive: true });

    await writeFile(
      path.join(rootLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-13T01:00:00.000Z',
          content: '<USER_REQUEST>\nDelegate audit\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-13T01:00:02.000Z',
          content: 'Spawning subagent.',
          tool_calls: [
            {
              id: 'call-agy-sub-1',
              name: 'invoke_subagent',
              args: { role: 'security', task: 'Audit auth' },
            },
          ],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'TOOL_RESPONSE',
          created_at: '2026-12-13T01:00:10.000Z',
          call_id: 'call-agy-sub-1',
          content: JSON.stringify({ conversationId: 'conv-child-99', status: 'done' }),
        }),
      ].join('\n'),
      'utf8',
    );

    await writeFile(
      path.join(childLogs, 'transcript_full.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          created_at: '2026-12-13T01:00:03.000Z',
          content: '<USER_REQUEST>\nAudit auth\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-13T01:00:09.000Z',
          content: 'Auth audit completed cleanly.',
        }),
      ].join('\n'),
      'utf8',
    );

    const plugin = createAntigravityPlugin({ rootDirs: [rootDir] });
    const graph = await plugin.parseSession('conv-parent');

    const callNode = graph.nodes.find((n) => n.kind === 'call' && n.callId === 'call-agy-sub-1') as
      | (typeof graph.nodes[number] & { subagentId?: string })
      | undefined;
    expect(callNode?.subagentId).toBe('conv-child-99');
    expect(graph.subagents?.[0]).toMatchObject({
      id: 'conv-child-99',
      spawnCallId: 'call-agy-sub-1',
    });

    const merged = mergeSession(graph);
    const mergedCall = merged.mainChain.find((i) => i.kind === 'call' && i.callId === 'call-agy-sub-1');
    expect(mergedCall?.subagentId).toBe('conv-child-99');
    expect(merged.subagents[0]).toMatchObject({
      id: 'conv-child-99',
      spawnCallId: 'call-agy-sub-1',
      spawnAnchorId: '#call-1',
    });
  });

  it('marks flushed calls as interrupted on PLANNER_RESPONSE(ERROR) (Step 191 simulation) and excludes interrupted/mid-session calls from countPendingCalls', async () => {
    const rootDir = await makeTempDir('ah-agy-step191-');
    const convLogs = path.join(rootDir, 'brain', 'conv-step191', '.system_generated', 'logs');
    await mkdir(convLogs, { recursive: true });

    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        created_at: '2026-12-13T03:00:00.000Z',
        content: '<USER_REQUEST>\nRun diagnostics and fix tests\n</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-13T03:00:01.000Z',
        content: 'Running three checks.',
        tool_calls: [
          { id: 'c1', name: 'run_command', args: { CommandLine: 'pnpm test' } },
          { id: 'c2', name: 'read_file', args: { Path: 'src/a.ts' } },
          { id: 'c3', name: 'read_file', args: { Path: 'src/b.ts' } },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'SYSTEM',
        type: 'ERROR_MESSAGE',
        created_at: '2026-12-13T03:00:02.000Z',
        content: 'Command aborted by runner',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'ERROR',
        created_at: '2026-12-13T03:00:03.000Z',
        content: '',
      }),
      JSON.stringify({
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-13T03:00:04.000Z',
        content: 'Retrying single read.',
        tool_calls: [{ id: 'c4', name: 'read_file', args: { Path: 'src/c.ts' } }],
      }),
      JSON.stringify({
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        call_id: 'c4',
        created_at: '2026-12-13T03:00:05.000Z',
        content: 'export const c = 3;',
      }),
      JSON.stringify({
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-13T03:00:06.000Z',
        content: 'Recovered and completed inspection.',
      }),
    ];

    await writeFile(path.join(convLogs, 'transcript_full.jsonl'), lines.join('\n'), 'utf8');

    const plugin = createAntigravityPlugin({ rootDirs: [rootDir] });
    const list = await plugin.listSessions();
    expect(list).toHaveLength(1);
    expect(list[0]?.pendingCallCount).toBe(0);

    const graph = await plugin.parseSession('conv-step191');
    const rawCalls = graph.nodes.filter((n) => n.kind === 'call');
    expect(rawCalls).toHaveLength(4);
    expect((rawCalls[1] as { status?: string })?.status).toBe('interrupted');
    expect((rawCalls[2] as { status?: string })?.status).toBe('interrupted');

    const merged = mergeSession(graph);
    const mergedCalls = merged.mainChain.filter((n) => n.kind === 'call');
    expect(mergedCalls.map((c) => c.status)).toEqual(['error', 'interrupted', 'interrupted', 'ok']);

    // Verify countPendingCalls rules directly
    expect(
      countPendingCalls([
        { id: '1', kind: 'call', callId: 'a', status: 'interrupted' } as never,
        { id: '2', kind: 'call', callId: 'b' },
        { id: '3', kind: 'user', text: 'next' },
        { id: '4', kind: 'call', callId: 'c' },
      ]),
    ).toBe(1);
    expect(
      countPendingCalls([
        { id: '1', kind: 'call', callId: 'a' },
        { id: '2', kind: 'call', callId: 'b' },
        { id: '3', kind: 'result', callId: 'b', result: 'ok' },
      ]),
    ).toBe(0);
  });
});
