import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentPluginSchema, mergeSession } from '@agent-handoff/core';
import { createOpencodePlugin } from '../src/index.js';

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

describe('createOpencodePlugin', () => {
  it('parses OpenCode v2 SQLite (session_v2 + session_message) with system prompt, reasoning, tool calls, 2-level compaction, subagents, and listProjects filtering', async () => {
    const rootDir = await makeTempDir('ah-oc-v2-');
    const dbPath = path.join(rootDir, 'opencode.db');
    const db = new DatabaseSync(dbPath);

    try {
      db.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          directory TEXT,
          title TEXT,
          parent_id TEXT,
          time_created INTEGER,
          time_updated INTEGER
        );
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          type TEXT NOT NULL,
          data TEXT NOT NULL
        );
      `);

      const insertSession = db.prepare(
        'INSERT INTO session_v2 (id, directory, title, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insertSession.run('oc-v2-main', '/workspace/oc-app', 'Refactor OpenCode Adapter', '', 1765600000000, 1765600090000);
      insertSession.run('oc-v2-sub', '/workspace/oc-app', 'Child session - review', 'oc-v2-main', 1765600050000, 1765600060000);
      insertSession.run(
        'oc-v2-temp',
        'C:\\Users\\dev\\AppData\\Local\\InterviewAll\\agent-cwd\\run-1',
        'Harness run',
        '',
        1765600001000,
        1765600002000,
      );
      insertSession.run(
        'oc-v2-learn',
        '/Users/dev/.learnall/topic/math-1',
        'Topic run',
        '',
        1765600003000,
        1765600004000,
      );

      const insertMsg = db.prepare(
        'INSERT INTO session_message (id, session_id, seq, type, data) VALUES (?, ?, ?, ?, ?)',
      );

      insertMsg.run(
        'm1',
        'oc-v2-main',
        1,
        'system',
        JSON.stringify({ text: 'You are OpenCode assistant.' }),
      );
      insertMsg.run(
        'm2',
        'oc-v2-main',
        2,
        'user',
        JSON.stringify({ text: 'Inspect config and run subagent.', time: { created: 1765600010000 } }),
      );
      insertMsg.run(
        'm3',
        'oc-v2-main',
        3,
        'assistant',
        JSON.stringify({
          time: { created: 1765600015000, completed: 1765600020000 },
          tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 20, write: 5 } },
          content: [
            { type: 'reasoning', text: 'Checking config first.' },
            { type: 'text', text: 'Reading config file.' },
            {
              type: 'tool-call',
              callID: 'call-v2-read',
              tool: 'read',
              input: { filePath: 'package.json' },
              output: '{"name":"oc-app"}',
            },
          ],
        }),
      );
      insertMsg.run(
        'm4',
        'oc-v2-main',
        4,
        'compaction',
        JSON.stringify({ summary: 'Compacted phase 1 config inspection.', time: { created: 1765600030000 } }),
      );
      insertMsg.run(
        'm5',
        'oc-v2-main',
        5,
        'user',
        JSON.stringify({ text: 'Now delegate review to subagent.', time: { created: 1765600040000 } }),
      );
      insertMsg.run(
        'm6',
        'oc-v2-main',
        6,
        'assistant',
        JSON.stringify({
          time: { created: 1765600045000, completed: 1765600065000 },
          tokens: { input: 150, output: 30, cache: { read: 50, write: 0 } },
          content: [
            {
              type: 'tool',
              id: 'call-v2-sub',
              name: 'task',
              state: {
                status: 'completed',
                input: {
                  subagent_type: 'reviewer',
                  description: 'Review diff',
                  prompt: 'Review the diff carefully.',
                },
                output: 'Review completed by child session oc-v2-sub.',
              },
            },
          ],
        }),
      );
      insertMsg.run(
        'm7',
        'oc-v2-main',
        7,
        'compaction',
        JSON.stringify({ text: 'Compacted phase 2 review delegation.', time: { created: 1765600070000 } }),
      );
      insertMsg.run(
        'm8',
        'oc-v2-main',
        8,
        'user',
        JSON.stringify({ text: 'Summarize final state.', time: { created: 1765600080000 } }),
      );
      insertMsg.run(
        'm9',
        'oc-v2-main',
        9,
        'assistant',
        JSON.stringify({
          time: { created: 1765600085000, completed: 1765600090000 },
          tokens: { input: 80, output: 20, cache: { read: 10, write: 0 } },
          content: [{ type: 'text', text: 'All tasks verified and complete.' }],
        }),
      );

      // Child subagent messages
      insertMsg.run(
        'sm1',
        'oc-v2-sub',
        1,
        'user',
        JSON.stringify({ text: 'Review the diff carefully.', time: { created: 1765600051000 } }),
      );
      insertMsg.run(
        'sm2',
        'oc-v2-sub',
        2,
        'assistant',
        JSON.stringify({
          time: { created: 1765600055000, completed: 1765600060000 },
          content: [{ type: 'text', text: 'Looks clean with zero issues.' }],
        }),
      );

      // Temp sessions messages
      insertMsg.run('tm1', 'oc-v2-temp', 1, 'user', JSON.stringify({ text: 'temp task' }));
      insertMsg.run('lm1', 'oc-v2-learn', 1, 'user', JSON.stringify({ text: 'learn task' }));
    } finally {
      db.close();
    }

    const plugin = createOpencodePlugin({ rootDir });
    expect(AgentPluginSchema.safeParse(plugin).success).toBe(true);
    expect(plugin.id).toBe('opencode');
    expect(plugin.displayName).toBe('OpenCode');
    expect(await plugin.detect()).toBe(true);

    const sessions = await plugin.listSessions();
    expect(sessions.map((s) => s.id)).toEqual(['oc-v2-main', 'oc-v2-learn', 'oc-v2-temp']);
    expect(sessions.find((s) => s.id === 'oc-v2-sub')).toBeUndefined();

    const mainSummary = sessions[0];
    expect(mainSummary).toMatchObject({
      id: 'oc-v2-main',
      agent: 'opencode',
      title: 'Refactor OpenCode Adapter',
      cwd: '/workspace/oc-app',
      projectName: 'oc-app',
      hasCompaction: true,
      subagentCount: 1,
      pendingCallCount: 0,
      tokenUsage: {
        total: {
          input: 330,
          output: 100,
          cacheRead: 80,
          cacheWrite: 5,
        },
      },
    });

    const tempSummary = sessions.find((s) => s.id === 'oc-v2-temp');
    expect(tempSummary?.projectId).toBeUndefined();
    expect(tempSummary?.projectName).toBeUndefined();

    const projects = await plugin.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({
      agent: 'opencode',
      name: 'oc-app',
      rootPaths: ['/workspace/oc-app'],
    });

    const graph = await plugin.parseSession('oc-v2-main');
    const merged = mergeSession(graph);

    expect(merged.mainChain[0]).toMatchObject({
      kind: 'notice',
      text: '[系统提示词 · system]\nYou are OpenCode assistant.',
    });
    expect(merged.preCompactionHistory).toHaveLength(2);
    expect(merged.preCompactionHistory[0].summary).toBe('Compacted phase 1 config inspection.');
    expect(merged.preCompactionHistory[0].items.some((i) => i.kind === 'assistant' && i.thinking === 'Checking config first.')).toBe(true);
    expect(merged.preCompactionHistory[0].items.some((i) => i.kind === 'call' && i.status === 'ok' && i.result === '{"name":"oc-app"}')).toBe(true);

    expect(merged.preCompactionHistory[1].summary).toBe('Compacted phase 2 review delegation.');
    const subCall = merged.preCompactionHistory[1].items.find((i) => i.kind === 'call');
    expect(subCall).toMatchObject({
      callId: 'call-v2-sub',
      subagentId: 'oc-v2-sub',
      status: 'ok',
    });

    expect(merged.subagents).toHaveLength(1);
    expect(merged.subagents[0]).toMatchObject({
      id: 'oc-v2-sub',
      role: 'reviewer',
      task: 'Review diff',
      spawnCallId: 'call-v2-sub',
      spawnAnchorId: subCall?.anchorId,
      status: 'done',
    });
    expect(merged.subagents[0].session.mainChain.some((i) => i.text === 'Looks clean with zero issues.')).toBe(true);
  });

  it('parses OpenCode v1 SQLite (session + message + part) including completed/error/pending tools, compaction part, and state.metadata.sessionId subagent link', async () => {
    const rootDir = await makeTempDir('ah-oc-v1-');
    const dbPath = path.join(rootDir, 'opencode.db');
    const db = new DatabaseSync(dbPath);

    try {
      db.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          directory TEXT,
          title TEXT,
          parent_id TEXT,
          time_created INTEGER,
          time_updated INTEGER
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE part (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL,
          data TEXT NOT NULL
        );
      `);

      const insSess = db.prepare(
        'INSERT INTO session (id, directory, title, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insSess.run('oc-v1-main', '/workspace/v1-repo', 'New session - 2026-12-13', '', 1765601000000, 1765601050000);
      insSess.run('oc-v1-child', '/workspace/v1-repo', 'Child session - logs', 'oc-v1-main', 1765601020000, 1765601030000);

      const insMsg = db.prepare('INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)');
      const insPart = db.prepare('INSERT INTO part (id, message_id, data) VALUES (?, ?, ?)');

      insMsg.run('msg-1', 'oc-v1-main', JSON.stringify({ role: 'user', time: { created: 1765601001000 } }));
      insPart.run('prt-1a', 'msg-1', JSON.stringify({ type: 'text', text: 'injected context', synthetic: true }));
      insPart.run('prt-1b', 'msg-1', JSON.stringify({ type: 'text', text: 'Run tests and check error' }));

      insMsg.run(
        'msg-2',
        'oc-v1-main',
        JSON.stringify({
          role: 'assistant',
          time: { created: 1765601005000, completed: 1765601025000 },
          tokens: { input: 50, output: 20, reasoning: 5, cache: { read: 10, write: 0 } },
        }),
      );
      insPart.run('prt-2a', 'msg-2', JSON.stringify({ type: 'reasoning', text: 'Running vitest now.' }));
      insPart.run(
        'prt-2b',
        'msg-2',
        JSON.stringify({
          type: 'tool',
          callID: 'call-v1-ok',
          tool: 'bash',
          state: { status: 'completed', input: { command: 'pnpm test' }, output: '10 passed' },
        }),
      );
      insPart.run(
        'prt-2c',
        'msg-2',
        JSON.stringify({
          type: 'tool',
          callID: 'call-v1-err',
          tool: 'read',
          state: { status: 'error', input: { filePath: 'missing.ts' }, error: 'ENOENT: no such file' },
        }),
      );
      insPart.run(
        'prt-2d',
        'msg-2',
        JSON.stringify({
          type: 'tool',
          callID: 'call-v1-sub',
          tool: 'task',
          state: {
            status: 'completed',
            input: { description: 'Inspect logs', subagent_type: 'explore' },
            output: 'Finished inspecting logs.',
            metadata: { sessionId: 'oc-v1-child' },
          },
        }),
      );
      insPart.run('prt-2e', 'msg-2', JSON.stringify({ type: 'text', text: 'Saw one missing file error.' }));

      insMsg.run('msg-3', 'oc-v1-main', JSON.stringify({ role: 'user', time: { created: 1765601035000 } }));
      insPart.run('prt-3a', 'msg-3', JSON.stringify({ type: 'compaction', summary: 'V1 compacted summary.' }));

      insMsg.run('msg-4', 'oc-v1-main', JSON.stringify({ role: 'assistant', time: { created: 1765601040000 } }));
      insPart.run(
        'prt-4a',
        'msg-4',
        JSON.stringify({
          type: 'tool',
          callID: 'call-v1-pending',
          tool: 'bash',
          state: { status: 'pending', input: { command: 'sleep 10' } },
        }),
      );

      // Child session messages
      insMsg.run('cmsg-1', 'oc-v1-child', JSON.stringify({ role: 'user', time: { created: 1765601021000 } }));
      insPart.run('cprt-1', 'cmsg-1', JSON.stringify({ type: 'text', text: 'Inspect logs' }));
      insMsg.run('cmsg-2', 'oc-v1-child', JSON.stringify({ role: 'assistant', time: { created: 1765601022000, completed: 1765601024000 } }));
      insPart.run('cprt-2', 'cmsg-2', JSON.stringify({ type: 'text', text: 'Logs look clean.' }));
    } finally {
      db.close();
    }

    const plugin = createOpencodePlugin({ rootDir });
    const sessions = await plugin.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: 'oc-v1-main',
      title: 'Run tests and check error',
      hasCompaction: true,
      subagentCount: 1,
      pendingCallCount: 1,
    });

    const graph = await plugin.parseSession('oc-v1-main');
    const merged = mergeSession(graph);

    expect(merged.preCompactionHistory).toHaveLength(1);
    expect(merged.preCompactionHistory[0].summary).toBe('V1 compacted summary.');

    const preCalls = merged.preCompactionHistory[0].items.filter((i) => i.kind === 'call');
    expect(preCalls).toHaveLength(3);
    expect(preCalls.find((c) => c.callId === 'call-v1-ok')).toMatchObject({ status: 'ok', result: '10 passed' });
    expect(preCalls.find((c) => c.callId === 'call-v1-err')).toMatchObject({ status: 'error', result: 'ENOENT: no such file' });

    const subCall = preCalls.find((c) => c.callId === 'call-v1-sub');
    expect(subCall).toMatchObject({ status: 'ok', subagentId: 'oc-v1-child' });
    expect(merged.subagents).toHaveLength(1);
    expect(merged.subagents[0]).toMatchObject({
      id: 'oc-v1-child',
      role: 'explore',
      task: 'Inspect logs',
      spawnCallId: 'call-v1-sub',
      spawnAnchorId: subCall?.anchorId,
      status: 'done',
    });

    const tailPending = merged.mainChain.find((i) => i.kind === 'call');
    expect(tailPending).toMatchObject({ callId: 'call-v1-pending', status: 'pending' });
  });

  it('falls back to legacy storage/ JSON files when opencode.db is absent and links subagents by tool call order', async () => {
    const rootDir = await makeTempDir('ah-oc-json-');
    const sessionDir = path.join(rootDir, 'storage', 'session', 'proj-hash');
    const msgMainDir = path.join(rootDir, 'storage', 'message', 'oc-json-main');
    const msgSub1Dir = path.join(rootDir, 'storage', 'message', 'oc-json-sub-1');
    const msgSub2Dir = path.join(rootDir, 'storage', 'message', 'oc-json-sub-2');
    const partDir = path.join(rootDir, 'storage', 'part');

    await mkdir(sessionDir, { recursive: true });
    await mkdir(msgMainDir, { recursive: true });
    await mkdir(msgSub1Dir, { recursive: true });
    await mkdir(msgSub2Dir, { recursive: true });
    await mkdir(path.join(partDir, 'jm1'), { recursive: true });
    await mkdir(path.join(partDir, 'jm2'), { recursive: true });
    await mkdir(path.join(partDir, 'js1m1'), { recursive: true });
    await mkdir(path.join(partDir, 'js1m2'), { recursive: true });
    await mkdir(path.join(partDir, 'js2m1'), { recursive: true });
    await mkdir(path.join(partDir, 'js2m2'), { recursive: true });

    await writeFile(
      path.join(sessionDir, 'oc-json-main.json'),
      JSON.stringify({
        id: 'oc-json-main',
        directory: '/workspace/legacy-repo',
        title: 'Legacy JSON Session',
        time: { created: 1765602000000, updated: 1765602050000 },
      }),
      'utf8',
    );
    await writeFile(
      path.join(sessionDir, 'oc-json-sub-1.json'),
      JSON.stringify({
        id: 'oc-json-sub-1',
        parentID: 'oc-json-main',
        directory: '/workspace/legacy-repo',
        title: 'Child session - first',
        time: { created: 1765602010000, updated: 1765602020000 },
      }),
      'utf8',
    );
    await writeFile(
      path.join(sessionDir, 'oc-json-sub-2.json'),
      JSON.stringify({
        id: 'oc-json-sub-2',
        parentID: 'oc-json-main',
        directory: '/workspace/legacy-repo',
        title: 'Child session - second',
        time: { created: 1765602030000, updated: 1765602040000 },
      }),
      'utf8',
    );

    await writeFile(
      path.join(msgMainDir, 'jm1.json'),
      JSON.stringify({ id: 'jm1', role: 'user', time: { created: 1765602001000 } }),
      'utf8',
    );
    await writeFile(
      path.join(partDir, 'jm1', 'p1.json'),
      JSON.stringify({ id: 'p1', type: 'text', text: 'Run two subtasks' }),
      'utf8',
    );

    await writeFile(
      path.join(msgMainDir, 'jm2.json'),
      JSON.stringify({ id: 'jm2', role: 'assistant', time: { created: 1765602005000, completed: 1765602045000 } }),
      'utf8',
    );
    await writeFile(
      path.join(partDir, 'jm2', 'p1.json'),
      JSON.stringify({
        id: 'p1',
        type: 'tool',
        callID: 'call-order-1',
        tool: 'task',
        state: { status: 'completed', input: { description: 'Task one' }, output: 'Task one output' },
      }),
      'utf8',
    );
    await writeFile(
      path.join(partDir, 'jm2', 'p2.json'),
      JSON.stringify({
        id: 'p2',
        type: 'tool',
        callID: 'call-order-2',
        tool: 'subagent',
        state: { status: 'completed', input: { description: 'Task two' }, output: 'Task two output' },
      }),
      'utf8',
    );
    await writeFile(
      path.join(partDir, 'jm2', 'p3.json'),
      JSON.stringify({ id: 'p3', type: 'text', text: 'Both legacy subtasks completed.' }),
      'utf8',
    );

    // Subagent 1 & 2 messages
    await writeFile(
      path.join(msgSub1Dir, 'js1m1.json'),
      JSON.stringify({ id: 'js1m1', role: 'user', time: { created: 1765602011000 } }),
      'utf8',
    );
    await writeFile(
      path.join(partDir, 'js1m1', 'p1.json'),
      JSON.stringify({ id: 'p1', type: 'text', text: 'Do task one' }),
      'utf8',
    );
    await writeFile(
      path.join(msgSub1Dir, 'js1m2.json'),
      JSON.stringify({ id: 'js1m2', role: 'assistant', time: { created: 1765602015000 } }),
      'utf8',
    );
    await writeFile(
      path.join(partDir, 'js1m2', 'p1.json'),
      JSON.stringify({ id: 'p1', type: 'text', text: 'Task one done.' }),
      'utf8',
    );

    await writeFile(
      path.join(msgSub2Dir, 'js2m1.json'),
      JSON.stringify({ id: 'js2m1', role: 'user', time: { created: 1765602031000 } }),
      'utf8',
    );
    await writeFile(
      path.join(partDir, 'js2m1', 'p1.json'),
      JSON.stringify({ id: 'p1', type: 'text', text: 'Do task two' }),
      'utf8',
    );
    await writeFile(
      path.join(msgSub2Dir, 'js2m2.json'),
      JSON.stringify({ id: 'js2m2', role: 'assistant', time: { created: 1765602035000 } }),
      'utf8',
    );
    await writeFile(
      path.join(partDir, 'js2m2', 'p1.json'),
      JSON.stringify({ id: 'p1', type: 'text', text: 'Task two done.' }),
      'utf8',
    );

    const plugin = createOpencodePlugin({ rootDir });
    expect(await plugin.detect()).toBe(true);

    const sessions = await plugin.listSessions();
    expect(sessions.map((s) => s.id)).toEqual(['oc-json-main']);
    expect(sessions[0].subagentCount).toBe(2);

    const projects = await plugin.listProjects();
    expect(projects).toHaveLength(1);
    expect(projects[0].name).toBe('legacy-repo');

    const graph = await plugin.parseSession('oc-json-main');
    const merged = mergeSession(graph);
    expect(merged.subagents).toHaveLength(2);
    expect(merged.subagents[0]).toMatchObject({ id: 'oc-json-sub-1', spawnCallId: 'call-order-1', status: 'done' });
    expect(merged.subagents[1]).toMatchObject({ id: 'oc-json-sub-2', spawnCallId: 'call-order-2', status: 'done' });

    const calls = merged.mainChain.filter((i) => i.kind === 'call');
    expect(calls[0].subagentId).toBe('oc-json-sub-1');
    expect(calls[1].subagentId).toBe('oc-json-sub-2');
  });

  it('handles partial v1-to-v2 migration, OPENCODE_DB/XDG_DATA_HOME resolution, and corrupt JSON records gracefully', async () => {
    const xdgDir = await makeTempDir('ah-oc-xdg-');
    const dataDir = path.join(xdgDir, 'opencode');
    await mkdir(dataDir, { recursive: true });
    const customDb = path.join(dataDir, 'custom-oc.db');
    const db = new DatabaseSync(customDb);

    try {
      db.exec(`
        CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          directory TEXT,
          title TEXT,
          parent_id TEXT,
          time_created INTEGER,
          time_updated INTEGER
        );
        CREATE TABLE session_message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          type TEXT NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          directory TEXT,
          title TEXT,
          parent_id TEXT,
          time_created INTEGER,
          time_updated INTEGER
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE part (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL,
          data TEXT NOT NULL
        );
      `);

      db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(
        'migration.v1-v2',
        JSON.stringify({ phase: 'in_progress' }),
      );
      db.prepare(
        'INSERT INTO session_v2 (id, directory, title, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('oc-mig-v2', '/workspace/mig', 'Migrated V2', '', 1765603000000, 1765603010000);
      db.prepare(
        'INSERT INTO session_message (id, session_id, seq, type, data) VALUES (?, ?, ?, ?, ?)',
      ).run('mm1', 'oc-mig-v2', 1, 'user', JSON.stringify({ text: 'v2 prompt' }));
      db.prepare(
        'INSERT INTO session_message (id, session_id, seq, type, data) VALUES (?, ?, ?, ?, ?)',
      ).run('mm-bad', 'oc-mig-v2', 2, 'assistant', '{broken-json');

      db.prepare(
        'INSERT INTO session (id, directory, title, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('oc-unmigrated-v1', '/workspace/mig', 'Unmigrated V1', '', 1765603005000, 1765603020000);
      db.prepare('INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)').run(
        'um1',
        'oc-unmigrated-v1',
        JSON.stringify({ role: 'user', text: 'v1 fallback prompt' }),
      );
    } finally {
      db.close();
    }

    const savedXdg = process.env.XDG_DATA_HOME;
    const savedDb = process.env.OPENCODE_DB;
    try {
      process.env.XDG_DATA_HOME = xdgDir;
      process.env.OPENCODE_DB = 'custom-oc.db';

      const plugin = createOpencodePlugin();
      expect(await plugin.detect()).toBe(true);
      const sessions = await plugin.listSessions();
      expect(sessions.map((s) => s.id)).toEqual(['oc-unmigrated-v1', 'oc-mig-v2']);

      const v2Graph = await plugin.parseSession('oc-mig-v2');
      expect(v2Graph.losses).toEqual([
        expect.objectContaining({ stage: 'parse', code: 'MALFORMED_JSON', count: 1 }),
      ]);

      // When OPENCODE_DB is ':memory:', it is ignored and falls back to opencode.db
      process.env.OPENCODE_DB = ':memory:';
      expect(await plugin.detect()).toBe(false);
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = savedXdg;
      if (savedDb === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = savedDb;
    }
  });

  it('merges v1 two-message compaction summary into a single compact node', async () => {
    const rootDir = await makeTempDir('ah-oc-v1-twomsg-');
    const dbPath = path.join(rootDir, 'opencode.db');
    const db = new DatabaseSync(dbPath);

    try {
      db.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          directory TEXT,
          title TEXT,
          parent_id TEXT,
          time_created INTEGER,
          time_updated INTEGER
        );
        CREATE TABLE message (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          data TEXT NOT NULL
        );
        CREATE TABLE part (
          id TEXT PRIMARY KEY,
          message_id TEXT NOT NULL,
          data TEXT NOT NULL
        );
      `);

      db.prepare(
        'INSERT INTO session (id, directory, title, parent_id, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?)',
      ).run('oc-v1-two', '/workspace/v1-two', 'Two-message compaction', '', 1765604000000, 1765604050000);

      const insMsg = db.prepare('INSERT INTO message (id, session_id, data) VALUES (?, ?, ?)');
      const insPart = db.prepare('INSERT INTO part (id, message_id, data) VALUES (?, ?, ?)');

      insMsg.run('m1', 'oc-v1-two', JSON.stringify({ role: 'user', time: { created: 1765604001000 } }));
      insPart.run('p1', 'm1', JSON.stringify({ type: 'text', text: 'First question' }));

      insMsg.run('m2', 'oc-v1-two', JSON.stringify({ role: 'assistant', time: { created: 1765604002000 } }));
      insPart.run('p2', 'm2', JSON.stringify({ type: 'text', text: 'First answer' }));

      insMsg.run('m3', 'oc-v1-two', JSON.stringify({ role: 'user', time: { created: 1765604010000 } }));
      insPart.run('p3', 'm3', JSON.stringify({ type: 'compaction', auto: true }));

      insMsg.run(
        'm4',
        'oc-v1-two',
        JSON.stringify({ role: 'assistant', summary: true, time: { created: 1765604011000 } }),
      );
      insPart.run('p4', 'm4', JSON.stringify({ type: 'text', text: 'Consolidated compaction summary.' }));

      insMsg.run('m5', 'oc-v1-two', JSON.stringify({ role: 'user', time: { created: 1765604020000 } }));
      insPart.run('p5', 'm5', JSON.stringify({ type: 'text', text: 'Follow-up turn' }));
    } finally {
      db.close();
    }

    const plugin = createOpencodePlugin({ rootDir });
    const graph = await plugin.parseSession('oc-v1-two');
    const merged = mergeSession(graph);

    expect(merged.preCompactionHistory).toHaveLength(1);
    expect(merged.preCompactionHistory[0].summary).toBe('Consolidated compaction summary.');
    expect(merged.preCompactionHistory[0].items.map((i) => i.text)).toEqual([
      'First question',
      'First answer',
    ]);
    expect(merged.mainChain[0]).toMatchObject({
      kind: 'compact',
      compactSummary: 'Consolidated compaction summary.',
    });
    expect(merged.mainChain.slice(1).map((i) => i.text)).toEqual(['Follow-up turn']);
  });

  it('rejects path traversal IDs in legacy storage JSON files without escaping storage/', async () => {
    const rootDir = await makeTempDir('ah-oc-traversal-');
    const sessionDir = path.join(rootDir, 'storage', 'session', 'proj-hash');
    const msgGoodDir = path.join(rootDir, 'storage', 'message', 'oc-safe');
    const partGoodDir = path.join(rootDir, 'storage', 'part', 'gm1');
    const evilDir = path.join(rootDir, 'storage', 'evil');
    await mkdir(sessionDir, { recursive: true });
    await mkdir(msgGoodDir, { recursive: true });
    await mkdir(partGoodDir, { recursive: true });
    await mkdir(evilDir, { recursive: true });

    await writeFile(
      path.join(evilDir, 'escaped.json'),
      JSON.stringify({ id: 'escaped-msg', role: 'user', text: 'Should never be read' }),
      'utf8',
    );
    await writeFile(
      path.join(sessionDir, 'evil.json'),
      JSON.stringify({
        id: '../../evil',
        directory: '/workspace/evil',
        title: 'Evil Traversal',
        time: { created: 1765605000000, updated: 1765605001000 },
      }),
      'utf8',
    );
    await writeFile(
      path.join(sessionDir, 'safe.json'),
      JSON.stringify({
        id: 'oc-safe',
        directory: '/workspace/safe',
        title: 'Safe Session',
        time: { created: 1765605002000, updated: 1765605003000 },
      }),
      'utf8',
    );
    await writeFile(
      path.join(msgGoodDir, 'gm1.json'),
      JSON.stringify({ id: 'gm1', role: 'user', time: { created: 1765605002500 } }),
      'utf8',
    );
    await writeFile(
      path.join(partGoodDir, 'p1.json'),
      JSON.stringify({ id: 'p1', type: 'text', text: 'Safe prompt' }),
      'utf8',
    );

    const plugin = createOpencodePlugin({ rootDir });
    const sessions = await plugin.listSessions();
    expect(sessions.map((s) => s.id)).toEqual(['oc-safe']);
  });

  it('ignores OPENCODE_DB when opts.rootDir is explicitly provided', async () => {
    const dbDir = await makeTempDir('ah-oc-env-db-');
    const envDb = path.join(dbDir, 'env.db');
    const db = new DatabaseSync(envDb);
    try {
      db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER);');
    } finally {
      db.close();
    }

    const missingRoot = path.join(os.tmpdir(), `ah-oc-missing-${Date.now()}`);
    const savedDb = process.env.OPENCODE_DB;
    try {
      process.env.OPENCODE_DB = envDb;
      const plugin = createOpencodePlugin({ rootDir: missingRoot });
      expect(await plugin.detect()).toBe(false);
      expect(await plugin.listSessions()).toEqual([]);
    } finally {
      if (savedDb === undefined) delete process.env.OPENCODE_DB;
      else process.env.OPENCODE_DB = savedDb;
    }
  });
});
