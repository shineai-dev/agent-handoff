import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HandoffStateStore,
  PluginRegistry,
  type AgentPlugin,
  type RawSessionGraph,
  type SessionSummary,
} from '@agent-handoff/core';
import { createMcpServer, SessionCache } from '@agent-handoff/server';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agent-handoff-mcp-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function setupMcpFixture() {
  const fixtureDir = await makeTempDir('agent-handoff-mcp-src-');
  const exportRoot = await makeTempDir('agent-handoff-mcp-export-');
  const sourceFile = path.join(fixtureDir, 'session-1.jsonl');
  await writeFile(sourceFile, '{"version":1}\n', 'utf8');

  let parseCalls = 0;
  let dynamicNote = 'initial source version';

  const registry = new PluginRegistry();
  const plugin: AgentPlugin = {
    id: 'codex',
    displayName: 'Codex CLI',
    version: '1.0.0',
    detect: async () => true,
    listSessions: async (): Promise<SessionSummary[]> => [
      {
        id: 'session-1',
        agent: 'codex',
        title: 'Investigate caching & subagents',
        cwd: '/workspace/demo',
        sourcePath: sourceFile,
        updatedAt: '2026-01-05T12:00:00.000Z',
      },
    ],
    listProjects: async () => [],
    parseSession: async (sessionId: string): Promise<RawSessionGraph> => {
      parseCalls++;
      if (sessionId !== 'session-1') {
        throw new Error(`Session "${sessionId}" not found`);
      }
      return {
        meta: {
          agent: 'codex',
          sessionId: 'session-1',
          title: 'Investigate caching & subagents',
          cwd: '/workspace/demo',
          sourcePath: sourceFile,
          parserVersion: '1.0.0',
        },
        nodes: [
          {
            id: 'u1',
            kind: 'user',
            time: '2026-01-05T12:00:00.000Z',
            text: `Run diagnostic (${dynamicNote})`,
          },
          {
            id: 'c1',
            parentId: 'u1',
            kind: 'call',
            toolRaw: 'exec_command',
            shell: 'cat report.log',
            callId: 'call-1',
            result: Array.from({ length: 40 }, (_, i) => `log line ${i + 1}: NEEDLE_${i + 1}`).join(
              '\n',
            ),
          },
          {
            id: 'a1',
            parentId: 'c1',
            kind: 'assistant',
            text: 'Diagnostic complete.',
          },
        ],
        subagents: [
          {
            id: 'sub1',
            role: 'researcher',
            task: 'Inspect nested child',
            graph: {
              meta: {
                agent: 'codex',
                sessionId: 'sub1',
                cwd: '/workspace/demo',
                sourcePath: sourceFile,
                parserVersion: '1.0.0',
              },
              nodes: [
                {
                  id: 'su1',
                  kind: 'user',
                  text: 'Inspect sub1',
                },
                {
                  id: 'sa1',
                  parentId: 'su1',
                  kind: 'assistant',
                  text: 'Sub1 findings line 1\nSub1 findings line 2\nSub1 findings line 3',
                },
              ],
              subagents: [
                {
                  id: 'child',
                  role: 'verifier',
                  task: 'Deep check',
                  graph: {
                    meta: {
                      agent: 'codex',
                      sessionId: 'child',
                      cwd: '/workspace/demo',
                      sourcePath: sourceFile,
                      parserVersion: '1.0.0',
                    },
                    nodes: [
                      {
                        id: 'cu1',
                        kind: 'user',
                        text: 'Run deep check',
                      },
                      {
                        id: 'cc1',
                        parentId: 'cu1',
                        kind: 'call',
                        toolRaw: 'read',
                        input: 'deep.txt',
                        callId: 'deep-call',
                        result: 'DEEP_CHILD_SECRET_VALUE',
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
      };
    },
  };

  registry.register(plugin);

  const cache = new SessionCache(registry);
  const server = createMcpServer({ registry, exportRoot, cache });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    client,
    server,
    exportRoot,
    sourceFile,
    getParseCalls: () => parseCalls,
    setDynamicNote: (note: string) => {
      dynamicNote = note;
    },
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.find((c) => c.type === 'text')?.text ?? '';
}

describe('MCP Server tools', () => {
  it('list_sessions returns fixture sessions', async () => {
    const fx = await setupMcpFixture();
    try {
      const res = await fx.client.callTool({
        name: 'list_sessions',
        arguments: { agent: 'codex' },
      });
      expect(res.isError).not.toBe(true);
      const sessions = JSON.parse(textOf(res)) as SessionSummary[];
      expect(sessions).toHaveLength(1);
      expect(sessions[0]?.id).toBe('session-1');
      expect(sessions[0]?.title).toBe('Investigate caching & subagents');
    } finally {
      await fx.close();
    }
  });

  it('read_handoff returns mainMd without writing files to disk and caches until source mtime changes', async () => {
    const fx = await setupMcpFixture();
    try {
      const first = await fx.client.callTool({
        name: 'read_handoff',
        arguments: { agent: 'codex', sessionId: 'session-1' },
      });
      expect(first.isError).not.toBe(true);
      const firstBody = JSON.parse(textOf(first)) as {
        mainMd: string;
        subagents: Array<{ path: string; id: string }>;
      };
      expect(firstBody.mainMd).toContain('initial source version');
      expect(firstBody.subagents.some((s) => s.path === '01-sub1')).toBe(true);
      expect(fx.getParseCalls()).toBe(1);
      // Never writes files to exportRoot on read
      expect(await readdir(fx.exportRoot)).toEqual([]);

      // Update dynamicNote WITHOUT changing sourceFile mtime/size -> must serve cached result
      fx.setDynamicNote('updated while cached');
      const second = await fx.client.callTool({
        name: 'read_handoff',
        arguments: { agent: 'codex', sessionId: 'session-1' },
      });
      const secondBody = JSON.parse(textOf(second)) as { mainMd: string };
      expect(secondBody.mainMd).toContain('initial source version');
      expect(fx.getParseCalls()).toBe(1);

      // Now update sourceFile content + mtime -> cache must invalidate
      await writeFile(fx.sourceFile, '{"version":2,"extra":true}\n', 'utf8');
      const future = new Date(Date.now() + 5000);
      await utimes(fx.sourceFile, future, future);

      const third = await fx.client.callTool({
        name: 'read_handoff',
        arguments: { agent: 'codex', sessionId: 'session-1' },
      });
      const thirdBody = JSON.parse(textOf(third)) as { mainMd: string };
      expect(thirdBody.mainMd).toContain('updated while cached');
      expect(fx.getParseCalls()).toBe(2);
    } finally {
      await fx.close();
    }
  });

  it('read_supplement retrieves by anchorId, query, startLine/endLine, and nested subagentPath', async () => {
    const fx = await setupMcpFixture();
    try {
      // 1. anchorId lookup on root history
      const byAnchor = await fx.client.callTool({
        name: 'read_supplement',
        arguments: {
          agent: 'codex',
          sessionId: 'session-1',
          target: 'history',
          anchorId: 'call-1',
        },
      });
      expect(byAnchor.isError).not.toBe(true);
      const anchorText = textOf(byAnchor);
      expect(anchorText).toContain('## #call-1');
      expect(anchorText).toContain('NEEDLE_25');
      expect(anchorText).not.toContain('Diagnostic complete.');

      // 2. query match on root history
      const byQuery = await fx.client.callTool({
        name: 'read_supplement',
        arguments: {
          agent: 'codex',
          sessionId: 'session-1',
          target: 'history',
          query: 'NEEDLE_33',
        },
      });
      expect(byQuery.isError).not.toBe(true);
      expect(textOf(byQuery)).toContain('NEEDLE_33');

      // 3. startLine/endLine pagination (1-based)
      const byLines = await fx.client.callTool({
        name: 'read_supplement',
        arguments: {
          agent: 'codex',
          sessionId: 'session-1',
          target: 'subagent',
          subagentPath: '01-sub1',
          startLine: 1,
          endLine: 5,
        },
      });
      expect(byLines.isError).not.toBe(true);
      const slicedLines = textOf(byLines).split('\n');
      expect(slicedLines.length).toBeLessThanOrEqual(5);
      expect(slicedLines[0]).toContain('Session Handoff');

      // 4. Nested subagentPath ('01-sub1/01-child') for both subagent and history
      const nestedSub = await fx.client.callTool({
        name: 'read_supplement',
        arguments: {
          agent: 'codex',
          sessionId: 'session-1',
          target: 'subagent',
          subagentPath: '01-sub1/01-child',
        },
      });
      expect(nestedSub.isError).not.toBe(true);
      expect(textOf(nestedSub)).toContain('Run deep check');

      const nestedHistory = await fx.client.callTool({
        name: 'read_supplement',
        arguments: {
          agent: 'codex',
          sessionId: 'session-1',
          target: 'history',
          subagentPath: '01-sub1/01-child',
          query: 'DEEP_CHILD_SECRET_VALUE',
        },
      });
      expect(nestedHistory.isError).not.toBe(true);
      expect(textOf(nestedHistory)).toContain('DEEP_CHILD_SECRET_VALUE');

      // 5. Missing anchor / subagentPath returns isError: true
      const missingAnchor = await fx.client.callTool({
        name: 'read_supplement',
        arguments: {
          agent: 'codex',
          sessionId: 'session-1',
          target: 'history',
          anchorId: 'nonexistent-anchor',
        },
      });
      expect(missingAnchor.isError).toBe(true);

      const missingSub = await fx.client.callTool({
        name: 'read_supplement',
        arguments: {
          agent: 'codex',
          sessionId: 'session-1',
          target: 'subagent',
          subagentPath: '01-sub1/unknown-child',
        },
      });
      expect(missingSub.isError).toBe(true);
    } finally {
      await fx.close();
    }
  });

  it('export_session writes recursive bundle to exportRoot and returns exportDir + prompt', async () => {
    const fx = await setupMcpFixture();
    try {
      const res = await fx.client.callTool({
        name: 'export_session',
        arguments: { agent: 'codex', sessionId: 'session-1' },
      });
      expect(res.isError).not.toBe(true);
      const body = JSON.parse(textOf(res)) as {
        exportDir: string;
        mainMdPath: string;
        historyFullMdPath: string;
        manifestPath: string;
        prompt: string;
        verify: { ok: boolean };
      };

      expect(body.exportDir.startsWith(fx.exportRoot)).toBe(true);
      expect(body.prompt).toContain(body.exportDir);
      expect(body.verify.ok).toBe(true);
      expect((await stat(body.mainMdPath)).isFile()).toBe(true);
      expect((await stat(body.historyFullMdPath)).isFile()).toBe(true);
      expect((await stat(body.manifestPath)).isFile()).toBe(true);
      expect(
        (await stat(path.join(body.exportDir, 'subagents', '01-sub1', 'subagents', '01-child', 'main.md'))).isFile(),
      ).toBe(true);
    } finally {
      await fx.close();
    }
  });

  it('export_session honors rawOutputs argument and McpServerOptions.rawOutputs', async () => {
    const fx = await setupMcpFixture();
    try {
      const compressedRes = await fx.client.callTool({
        name: 'export_session',
        arguments: { agent: 'codex', sessionId: 'session-1' },
      });
      expect(compressedRes.isError).not.toBe(true);
      const compressedBody = JSON.parse(textOf(compressedRes)) as { mainMdPath: string };
      const compressedMain = await readFile(compressedBody.mainMdPath, 'utf8');
      expect(compressedMain).not.toContain('NEEDLE_20');

      const rawRes = await fx.client.callTool({
        name: 'export_session',
        arguments: { agent: 'codex', sessionId: 'session-1', rawOutputs: true },
      });
      expect(rawRes.isError).not.toBe(true);
      const rawBody = JSON.parse(textOf(rawRes)) as { mainMdPath: string };
      const rawMain = await readFile(rawBody.mainMdPath, 'utf8');
      expect(rawMain).toContain('NEEDLE_20');
    } finally {
      await fx.close();
    }
  });

  it('read_handoff and export_session honor detail: "conversation"', async () => {
    const fx = await setupMcpFixture();
    try {
      const stdRead = await fx.client.callTool({
        name: 'read_handoff',
        arguments: { agent: 'codex', sessionId: 'session-1' },
      });
      expect(stdRead.isError).not.toBe(true);
      const stdBody = JSON.parse(textOf(stdRead)) as { mainMd: string };
      expect(stdBody.mainMd).toContain('cat report.log');

      const convRead = await fx.client.callTool({
        name: 'read_handoff',
        arguments: { agent: 'codex', sessionId: 'session-1', detail: 'conversation' },
      });
      expect(convRead.isError).not.toBe(true);
      const convBody = JSON.parse(textOf(convRead)) as { mainMd: string };
      expect(convBody.mainMd).toContain('Diagnostic complete.');
      expect(convBody.mainMd).not.toContain('cat report.log');
      expect(convBody.mainMd).not.toContain('NEEDLE_1');

      const convExport = await fx.client.callTool({
        name: 'export_session',
        arguments: { agent: 'codex', sessionId: 'session-1', detail: 'conversation' },
      });
      expect(convExport.isError).not.toBe(true);
      const convExportBody = JSON.parse(textOf(convExport)) as { mainMdPath: string };
      const exportedMain = await readFile(convExportBody.mainMdPath, 'utf8');
      expect(exportedMain).toContain('Diagnostic complete.');
      expect(exportedMain).not.toContain('cat report.log');
      expect(exportedMain).not.toContain('NEEDLE_1');
    } finally {
      await fx.close();
    }
  });

  it('export_session supports incremental targetAgent/targetSessionId, sinceTurn, and records to stateStore', async () => {
    const exportRoot = await makeTempDir('agent-handoff-mcp-incr-');
    const stateDbPath = path.join(await makeTempDir('agent-handoff-mcp-db-'), 'state.sqlite');
    const stateStore = new HandoffStateStore(stateDbPath);

    const registry = new PluginRegistry();
    registry.register({
      id: 'codex',
      displayName: 'Codex',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (sessionId) => ({
        meta: {
          agent: 'codex',
          sessionId,
          cwd: '/workspace/demo',
          sourcePath: `/tmp/nonexistent-mcp-${sessionId}.jsonl`,
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'u1', kind: 'user', text: 'Shared initial prompt across agents' },
          { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'Shared initial reply.' },
          { id: 'u2', parentId: 'a1', kind: 'user', text: 'New work only in codex' },
          { id: 'a2', parentId: 'u2', kind: 'assistant', text: 'New work completed.' },
        ],
      }),
    });
    registry.register({
      id: 'claude',
      displayName: 'Claude',
      version: '1.0.0',
      detect: async () => true,
      listSessions: async () => [],
      listProjects: async () => [],
      parseSession: async (sessionId) => ({
        meta: {
          agent: 'claude',
          sessionId,
          cwd: '/workspace/demo',
          sourcePath: `/tmp/nonexistent-mcp-claude-${sessionId}.jsonl`,
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'cu1', kind: 'user', text: 'Shared initial prompt across agents' },
          { id: 'ca1', parentId: 'cu1', kind: 'assistant', text: 'Shared initial reply.' },
        ],
      }),
    });

    const server = createMcpServer({ registry, exportRoot, stateStore });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const res = await client.callTool({
        name: 'export_session',
        arguments: {
          agent: 'codex',
          sessionId: 'c1',
          targetAgent: 'claude',
          targetSessionId: 'cl1',
        },
      });
      expect(res.isError).not.toBe(true);
      const body = JSON.parse(textOf(res)) as {
        handoffId: string;
        mode: string;
        sinceTurn: number;
        mainMdPath: string;
      };
      expect(body.mode).toBe('incremental');
      expect(body.sinceTurn).toBe(2);
      const mainMd = await readFile(body.mainMdPath, 'utf8');
      expect(mainMd).toContain('New work only in codex');
      expect(mainMd).not.toContain('Shared initial prompt across agents');
      expect(stateStore.getHandoff(body.handoffId)?.mode).toBe('incremental');

      // Manual sinceTurn override
      const manualRes = await client.callTool({
        name: 'export_session',
        arguments: {
          agent: 'codex',
          sessionId: 'c1',
          sinceTurn: 2,
          mode: 'incremental',
        },
      });
      expect(manualRes.isError).not.toBe(true);
      const manualBody = JSON.parse(textOf(manualRes)) as { mode: string; sinceTurn: number };
      expect(manualBody.mode).toBe('incremental');
      expect(manualBody.sinceTurn).toBe(2);
    } finally {
      await client.close();
      await server.close();
      stateStore.close();
    }
  });
});
