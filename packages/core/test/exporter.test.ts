import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prependVerifyWarning } from '../src/exporter/render-main.js';
import {
  buildHandoffPrompt,
  defaultExportRoot,
  exportSessionBundle,
  ManifestSchema,
  mergeSession,
  renderSessionBundle,
  sessionExportSlug,
  verifyBundle,
  type NormalizedSession,
  type RawSessionGraph,
} from '@agent-handoff/core';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agent-handoff-exporter-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.AGENT_HANDOFF_EXPORT_DIR;
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function buildRichSession(): NormalizedSession {
  const longReadLines = Array.from({ length: 45 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
  const longShellLines = [
    ...Array.from({ length: 20 }, (_, i) => `✓ test case ${i + 1} passed`),
    'Test Files  1 passed (1)',
    'Tests       20 passed (20)',
  ];

  const graph: RawSessionGraph = {
    meta: {
      agent: 'codex',
      sessionId: 'sess-alpha-123456',
      title: 'Fix authentication flow',
      cwd: '/workspace/my-awesome-app',
      gitBranch: 'feat/auth-fix',
      sourcePath: '/home/user/.codex/sessions/sess-alpha-123456.jsonl',
      startedAt: '2026-12-07T01:00:00Z',
      updatedAt: '2026-12-07T01:30:00Z',
      mtimeMs: Date.now() - 60_000,
      parserVersion: '1.0.0',
    },
    losses: [
      {
        stage: 'parse',
        code: 'ENCRYPTED_REASONING',
        message: '1 encrypted reasoning payload could not be decoded',
        count: 1,
      },
    ],
    nodes: [
      {
        id: 'n1',
        kind: 'user',
        time: '2026-12-07T01:00:00Z',
        text: 'Please investigate login regression before compaction.',
      },
      {
        id: 'n2',
        parentId: 'n1',
        kind: 'assistant',
        time: '2026-12-07T01:01:00Z',
        text: 'Checking old auth config first.',
        thinking: 'Pre-compaction thinking: look at token expiry.',
      },
      // Abandoned branch off n1
      {
        id: 'b1',
        parentId: 'n1',
        kind: 'assistant',
        time: '2026-12-07T01:00:30Z',
        text: 'Abandoned attempt: rewrite session middleware from scratch.',
      },
      {
        id: 'n3',
        parentId: 'n2',
        kind: 'compact',
        time: '2026-12-07T01:05:00Z',
        compactSummary: 'Summarized initial investigation of login regression.',
        compactCoversCount: 2,
      },
      {
        id: 'n4',
        parentId: 'n3',
        kind: 'user',
        time: '2026-12-07T01:10:00Z',
        text: 'Now inspect auth.ts, run tests, and update the guard.',
        images: [
          {
            id: 'img-1',
            filename: 'error-screen.png',
            mimeType: 'image/png',
            data: new Uint8Array([137, 80, 78, 71]),
          },
        ],
      },
      {
        id: 'n5',
        parentId: 'n4',
        kind: 'assistant',
        time: '2026-12-07T01:11:00Z',
        text: 'I will read auth.ts and run the test suite.',
        thinking: 'Secret chain-of-thought: verify JWT clock skew tolerance.',
      },
      {
        id: 'n6',
        parentId: 'n5',
        kind: 'call',
        time: '2026-12-07T01:12:00Z',
        toolRaw: 'Read',
        input: 'src/auth.ts',
        callId: 'c-read',
      },
      {
        id: 'n7',
        parentId: 'n6',
        kind: 'result',
        callId: 'c-read',
        result: longReadLines.join('\n'),
        isError: false,
      },
      {
        id: 'n8',
        parentId: 'n7',
        kind: 'call',
        time: '2026-12-07T01:13:00Z',
        toolRaw: 'Bash',
        shell: 'pnpm test',
        callId: 'c-test',
      },
      {
        id: 'n9',
        parentId: 'n8',
        kind: 'result',
        callId: 'c-test',
        result: longShellLines.join('\n'),
        isError: false,
      },
      {
        id: 'n10',
        parentId: 'n9',
        kind: 'notice',
        time: '2026-12-07T01:14:00Z',
        text: '<system-reminder>Internal harness notice</system-reminder>',
      },
      {
        id: 'n11',
        parentId: 'n10',
        kind: 'call',
        time: '2026-12-07T01:15:00Z',
        toolRaw: 'Edit',
        input: 'src/auth.ts',
        callId: 'c-pending',
      },
    ],
    subagents: [
      {
        id: 'sub-explorer-1',
        role: 'explorer',
        task: 'Audit OAuth callback handlers',
        mtimeMs: Date.now() - 10 * 60 * 1000,
        graph: {
          meta: {
            agent: 'codex',
            sessionId: 'sub-explorer-1',
            cwd: '/workspace/my-awesome-app',
            sourcePath: '/home/user/.codex/sessions/sub-explorer-1.jsonl',
            parserVersion: '1.0.0',
            mtimeMs: Date.now() - 10 * 60 * 1000,
          },
          nodes: [
            { id: 's1', kind: 'user', text: 'Check OAuth callbacks' },
            {
              id: 's2',
              parentId: 's1',
              kind: 'assistant',
              text: 'Delegating deep check to nested sub-subagent.',
            },
          ],
          subagents: [
            {
              id: 'sub-leaf-2',
              role: 'verifier',
              task: 'Verify state parameter nonce',
              mtimeMs: Date.now() - 10 * 60 * 1000,
              graph: {
                meta: {
                  agent: 'codex',
                  sessionId: 'sub-leaf-2',
                  cwd: '/workspace/my-awesome-app',
                  sourcePath: '/home/user/.codex/sessions/sub-leaf-2.jsonl',
                  parserVersion: '1.0.0',
                  mtimeMs: Date.now() - 10 * 60 * 1000,
                },
                nodes: [
                  { id: 'l1', kind: 'user', text: 'Verify nonce entropy' },
                  {
                    id: 'l2',
                    parentId: 'l1',
                    kind: 'assistant',
                    text: 'Nonce uses 32 random bytes from crypto.',
                  },
                ],
              },
            },
          ],
        },
      },
    ],
  };

  return mergeSession(graph, { nowMs: Date.now(), preferredLeafId: 'n11' });
}

describe('exporter helpers', () => {
  it('resolves defaultExportRoot from env override or home directory', () => {
    delete process.env.AGENT_HANDOFF_EXPORT_DIR;
    expect(defaultExportRoot()).toBe(path.join(os.homedir(), '.agent-handoff', 'exports'));

    process.env.AGENT_HANDOFF_EXPORT_DIR = '/tmp/custom-handoff-exports';
    expect(defaultExportRoot()).toBe('/tmp/custom-handoff-exports');
  });

  it('builds filesystem-safe sessionExportSlug', () => {
    const slug = sessionExportSlug({
      agent: 'codex',
      sessionId: 'sess-alpha-123456',
      cwd: 'C:\\Users\\dev\\my-project',
      sourcePath: '/tmp/a.jsonl',
      parserVersion: '1.0.0',
    });
    expect(slug).toMatch(/^codex-my-project-/);
    expect(slug).not.toMatch(/[\\/:*?"<>|]/);
  });
});

describe('exportSessionBundle & renderSessionBundle', () => {
  it('writes main.md, history-full.md, manifest.json, and assets atomically and overwrites cleanly on repeat export', async () => {
    const outRoot = await makeTempDir();
    const session = buildRichSession();

    const first = await exportSessionBundle(session, {
      outRoot,
      exportedAt: '2026-12-07T02:00:00Z',
    });

    expect(first.verify.ok).toBe(true);
    expect(existsSync(first.mainMdPath)).toBe(true);
    expect(existsSync(first.historyFullMdPath)).toBe(true);
    expect(existsSync(first.manifestPath)).toBe(true);
    expect(existsSync(path.join(first.exportDir, 'assets', 'error-screen.png'))).toBe(true);

    const parsedManifest = ManifestSchema.parse(
      JSON.parse(await readFile(first.manifestPath, 'utf8')),
    );
    expect(parsedManifest.source.cwd).toBe('/workspace/my-awesome-app');
    expect(parsedManifest.verify.ok).toBe(true);

    // Leave a stale sentinel file in exportDir to verify clean atomic replacement
    const staleFile = path.join(first.exportDir, 'stale-leftover.txt');
    await writeFile(staleFile, 'stale', 'utf8');

    const second = await exportSessionBundle(session, {
      outRoot,
      exportedAt: '2026-12-07T02:05:00Z',
    });

    expect(second.exportDir).toBe(first.exportDir);
    expect(existsSync(staleFile)).toBe(false);
    expect(second.manifest.exportedAt).toBe('2026-12-07T02:05:00Z');

    // No leftover .tmp-* directories in outRoot
    const rootEntries = await readdir(outRoot);
    expect(rootEntries.some((name) => name.includes('.tmp-'))).toBe(false);
  });

  it('omits assets/ and subagents/ directories when session has none', async () => {
    const outRoot = await makeTempDir();
    const simpleSession = mergeSession({
      meta: {
        agent: 'dsh',
        sessionId: 'simple-1',
        cwd: '/tmp/simple',
        sourcePath: '/tmp/simple.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        { id: 'u1', kind: 'user', text: 'Hello' },
        { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'Hi there' },
      ],
    });

    const result = await exportSessionBundle(simpleSession, { outRoot });
    expect(existsSync(path.join(result.exportDir, 'assets'))).toBe(false);
    expect(existsSync(path.join(result.exportDir, 'subagents'))).toBe(false);
  });

  it('renders main.md with cwd, guide, compaction marker, pending warning, compressed outputs, subagent table, and losses without inlining thinking', async () => {
    const session = buildRichSession();
    const bundle = await renderSessionBundle(session, {
      exportedAt: '2026-12-07T02:00:00Z',
    });

    const { mainMd } = bundle;
    expect(mainMd).toContain('/workspace/my-awesome-app');
    expect(mainMd).toContain('feat/auth-fix');
    expect(mainMd).toContain('怎么读这份文档');
    expect(mainMd).toContain('【压缩点】');
    expect(mainMd).toContain('history-full.md#compact-1');
    expect(mainMd).toContain(
      '⚠️ **未完成**：这个调用没有记录到结果（会话在此中断，或仍在运行）。不要假设它成功或失败。',
    );
    expect(mainMd).toContain('[Read] src/auth.ts');
    expect(mainMd).toContain('history-full.md#call-1');
    expect(mainMd).toContain('history-full.md#call-2');
    expect(mainMd).toContain('<details>');
    expect(mainMd).toContain('01-sub-explorer-1/main.md');
    expect(mainMd).toContain('01-sub-explorer-1/history-full.md');
    expect(mainMd).toContain('ENCRYPTED_REASONING');

    // Thinking must NOT be inlined in main.md, and must be reported in losses
    expect(mainMd).not.toContain('Secret chain-of-thought: verify JWT clock skew tolerance.');
    expect(mainMd).toContain('THINKING_OMITTED_FROM_MAIN');
    expect(bundle.manifest.losses.some((l) => l.code === 'THINKING_OMITTED_FROM_MAIN')).toBe(true);
  });

  it('renders history-full.md with pre-compaction history, full tool outputs, thinking blocks, and abandoned branches', async () => {
    const session = buildRichSession();
    const bundle = await renderSessionBundle(session);

    const { historyFullMd } = bundle;
    expect(historyFullMd).toContain('<a id="compact-1"></a>');
    expect(historyFullMd).toContain('## #compact-1');
    expect(historyFullMd).toContain('Please investigate login regression before compaction.');
    expect(historyFullMd).toContain('Pre-compaction thinking: look at token expiry.');

    expect(historyFullMd).toContain('<a id="call-1"></a>');
    expect(historyFullMd).toContain('## #call-1');
    expect(historyFullMd).toContain('export const line45 = 45;');

    expect(historyFullMd).toContain('<a id="call-2"></a>');
    expect(historyFullMd).toContain('✓ test case 20 passed');

    expect(historyFullMd).toContain('Secret chain-of-thought: verify JWT clock skew tolerance.');
    expect(historyFullMd).toContain('Abandoned attempt: rewrite session middleware from scratch.');
  });

  it('exports recursive subagents (root -> subagent -> sub-subagent) with isomorphic bundles', async () => {
    const outRoot = await makeTempDir();
    const session = buildRichSession();
    const result = await exportSessionBundle(session, { outRoot });

    const subDir = path.join(result.exportDir, 'subagents', '01-sub-explorer-1');
    const subSubDir = path.join(subDir, 'subagents', '01-sub-leaf-2');

    expect(existsSync(path.join(subDir, 'main.md'))).toBe(true);
    expect(existsSync(path.join(subDir, 'history-full.md'))).toBe(true);
    expect(existsSync(path.join(subDir, 'manifest.json'))).toBe(true);

    expect(existsSync(path.join(subSubDir, 'main.md'))).toBe(true);
    expect(existsSync(path.join(subSubDir, 'history-full.md'))).toBe(true);
    expect(existsSync(path.join(subSubDir, 'manifest.json'))).toBe(true);

    const subMain = await readFile(path.join(subDir, 'main.md'), 'utf8');
    expect(subMain).toContain('explorer');
    expect(subMain).toContain('done');
    expect(subMain).toContain('01-sub-leaf-2/main.md');

    const subSubManifest = ManifestSchema.parse(
      JSON.parse(await readFile(path.join(subSubDir, 'manifest.json'), 'utf8')),
    );
    expect(subSubManifest.source.sessionId).toBe('sub-leaf-2');
    expect(subSubManifest.verify.ok).toBe(true);
  });
});

describe('buildHandoffPrompt', () => {
  it('includes execution mode, cwd, main.md, history-full.md anchors, subagents/, MCP read_supplement, and pending disclaimer', () => {
    const prompt = buildHandoffPrompt({
      agent: 'codex',
      cwd: '/workspace/my-awesome-app',
      exportDir: '/home/user/.agent-handoff/exports/codex-my-awesome-app-sess-alpha',
      subagentCount: 2,
      hasCompaction: true,
    });

    expect(prompt).toContain('codex');
    expect(prompt).toContain('不要只做总结');
    expect(prompt).toContain('/workspace/my-awesome-app');
    expect(prompt).toContain('/home/user/.agent-handoff/exports/codex-my-awesome-app-sess-alpha/main.md');
    expect(prompt).toContain('history-full.md');
    expect(prompt).toContain('#compact-');
    expect(prompt).toContain('#call-');
    expect(prompt).toContain('subagents/');
    expect(prompt).toContain('read_supplement');
    expect(prompt).toContain('⚠️ 未完成');
  });
});

describe('verifyBundle', () => {
  it('passes on a consistent rendered bundle', async () => {
    const session = buildRichSession();
    const bundle = await renderSessionBundle(session);
    const report = verifyBundle(session, bundle);

    expect(report.ok).toBe(true);
    expect(report.checks.every((c) => c.passed)).toBe(true);
    expect(report.checks.map((c) => c.name)).toEqual([
      'user_count',
      'pending_calls',
      'subagent_count',
      'asset_count',
    ]);
  });

  it('detects user count, pending call count, subagent count, and asset count mismatches', async () => {
    const session = buildRichSession();
    const bundle = await renderSessionBundle(session);

    const badUserReport = verifyBundle(session, {
      ...bundle,
      mainMd: bundle.mainMd.replace(/^### 👤 User.*$/m, '### Removed'),
    });
    expect(badUserReport.ok).toBe(false);
    expect(badUserReport.checks.find((c) => c.name === 'user_count')?.passed).toBe(false);

    const badPendingReport = verifyBundle(session, {
      ...bundle,
      mainMd: bundle.mainMd.replace(/⚠️ \*\*未完成\*\*/g, 'done'),
    });
    expect(badPendingReport.ok).toBe(false);
    expect(badPendingReport.checks.find((c) => c.name === 'pending_calls')?.passed).toBe(false);

    const badSubagentReport = verifyBundle(session, {
      ...bundle,
      subagents: [],
    });
    expect(badSubagentReport.ok).toBe(false);
    expect(badSubagentReport.checks.find((c) => c.name === 'subagent_count')?.passed).toBe(false);

    const badAssetReport = verifyBundle(session, {
      ...bundle,
      assets: [],
    });
    expect(badAssetReport.ok).toBe(false);
    expect(badAssetReport.checks.find((c) => c.name === 'asset_count')?.passed).toBe(false);
  });

  it('does not trigger false positives when user body text quotes ### 👤 User or ⚠️ **未完成**', async () => {
    const quotedSession = mergeSession({
      meta: {
        agent: 'codex',
        sessionId: 'quoted-body-1',
        cwd: '/tmp/quoted',
        sourcePath: '/tmp/quoted.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        {
          id: 'u1',
          kind: 'user',
          text: [
            'Here is quoted markdown from another log:',
            '### 👤 User',
            '> ⚠️ **未完成**：quoted warning inside user text',
            '```md',
            '### 👤 User <!-- ah:user:fake -->',
            '> ⚠️ **未完成** <!-- ah:pending:fake -->',
            '```',
          ].join('\n'),
        },
        {
          id: 'a1',
          parentId: 'u1',
          kind: 'assistant',
          text: 'Understood, quoted markers ignored.',
        },
      ],
    });

    const bundle = await renderSessionBundle(quotedSession);
    expect(bundle.manifest.verify.ok).toBe(true);
    expect(bundle.manifest.verify.checks.every((c) => c.passed)).toBe(true);
    expect(bundle.mainMd.startsWith('> ⚠️ **自检警告')).toBe(false);
  });

  it('prepends a clear warning banner at the top of main.md when verify.ok is false', () => {
    const warned = prependVerifyWarning('# Session Handoff\n', {
      ok: false,
      checks: [
        {
          name: 'user_count',
          passed: false,
          expected: 2,
          actual: 1,
          message: 'Expected 2 rendered user marker(s) in main.md, found 1',
        },
      ],
    });

    expect(warned.startsWith('> ⚠️ **自检警告')).toBe(true);
    expect(warned).toContain('user_count');
  });

  it('sanitizes malicious asset filenames against path traversal', async () => {
    const outRoot = await makeTempDir();
    const evilSession = mergeSession({
      meta: {
        agent: 'codex',
        sessionId: 'evil-assets-1',
        cwd: '/tmp/assets',
        sourcePath: '/tmp/assets.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        {
          id: 'u1',
          kind: 'user',
          text: 'Check uploaded images',
          images: [
            { id: 'i1', filename: '..', mimeType: 'image/png', data: new Uint8Array([1]) },
            { id: 'i2', filename: '.', mimeType: 'image/png', data: new Uint8Array([2]) },
            { id: 'i3', filename: '../../evil.png', mimeType: 'image/png', data: new Uint8Array([3]) },
            { id: 'i4', filename: 'foo\\..\\bar.png', mimeType: 'image/png', data: new Uint8Array([4]) },
          ],
        },
      ],
    });

    const result = await exportSessionBundle(evilSession, { outRoot });
    expect(result.verify.ok).toBe(true);

    const assetsDir = path.join(result.exportDir, 'assets');
    const assetFiles = await readdir(assetsDir);
    expect(assetFiles).toHaveLength(4);
    expect(assetFiles).toContain('asset');
    expect(assetFiles).toContain('i2-asset');
    expect(assetFiles).toContain('evil.png');
    expect(assetFiles).toContain('bar.png');

    expect(existsSync(path.join(result.exportDir, 'evil.png'))).toBe(false);
    expect(existsSync(path.join(outRoot, 'evil.png'))).toBe(false);
    expect(existsSync(path.join(result.exportDir, 'bar.png'))).toBe(false);
  });

  it('produces identical anchors in main.md and history-full.md when item.anchorId is empty', async () => {
    const manualSession: NormalizedSession = {
      meta: {
        agent: 'codex',
        sessionId: 'empty-anchors-1',
        cwd: '/tmp/anchors',
        sourcePath: '/tmp/anchors.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        { id: 'u1', kind: 'user', anchorId: '', text: 'Run check' },
        {
          id: 'c1',
          kind: 'call',
          anchorId: '',
          text: '',
          tool: 'shell',
          toolRaw: 'Bash',
          shell: 'echo hi',
          status: 'ok',
          result: 'hi',
        },
        {
          id: 'c2',
          kind: 'call',
          anchorId: '',
          text: '',
          tool: 'edit',
          toolRaw: 'Edit',
          input: 'a.ts',
          status: 'pending',
        },
      ],
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: [],
      tree: { leaves: ['c2'], chosenLeafId: 'c2', nodeCount: 3 },
      losses: [],
    };

    const bundle = await renderSessionBundle(manualSession);
    expect(bundle.manifest.verify.ok).toBe(true);
    expect(bundle.mainMd).toContain('history-full.md#call-1');
    expect(bundle.mainMd).toContain('— #call-2');
    expect(bundle.mainMd).toContain('<!-- ah:pending:call-2 -->');
    expect(bundle.historyFullMd).toContain('<a id="call-1"></a>');
    expect(bundle.historyFullMd).toContain('## #call-1');
    expect(bundle.historyFullMd).toContain('<a id="call-2"></a>');
    expect(bundle.historyFullMd).toContain('## #call-2');
  });

  it('renders recursive multi-compaction segments cleanly without duplicating inner summaries and passes verifyBundle', async () => {
    const multiCompactSession = mergeSession({
      meta: {
        agent: 'codex',
        sessionId: 'multi-compact-render',
        cwd: '/tmp/multi-compact',
        sourcePath: '/tmp/multi-compact.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        { id: 'u1', kind: 'user', text: 'First prompt' },
        { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'First answer' },
        { id: 'c1', parentId: 'a1', kind: 'compact', time: '2026-12-07T01:05:00Z', compactSummary: 'Unique summary one' },
        { id: 'u2', parentId: 'c1', kind: 'user', text: 'Second prompt' },
        { id: 'c2', parentId: 'u2', kind: 'compact', time: '2026-12-07T01:10:00Z', compactSummary: 'Unique summary two' },
        { id: 'u3', parentId: 'c2', kind: 'user', text: 'Third prompt' },
        { id: 'c3', parentId: 'u3', kind: 'compact', time: '2026-12-07T01:15:00Z', compactSummary: 'Unique summary three' },
        { id: 'u4', parentId: 'c3', kind: 'user', text: 'Active prompt' },
      ],
    });

    const bundle = await renderSessionBundle(multiCompactSession);
    expect(bundle.manifest.verify.ok).toBe(true);
    expect(bundle.manifest.tree.compactionCount).toBe(3);

    expect(bundle.mainMd).toContain('[history-full.md#compact-3](history-full.md#compact-3)');
    expect(bundle.mainMd).not.toContain('[history-full.md#compact-1](history-full.md#compact-1)');
    expect(bundle.mainMd).not.toContain('[history-full.md#compact-2](history-full.md#compact-2)');
    expect(bundle.mainMd).not.toContain('Unique summary one');
    expect(bundle.mainMd).not.toContain('Unique summary two');
    expect(bundle.mainMd).toContain('Unique summary three');

    expect(bundle.historyFullMd).toContain('<a id="compact-1"></a>');
    expect(bundle.historyFullMd).toContain('<a id="compact-2"></a>');
    expect(bundle.historyFullMd).toContain('<a id="compact-3"></a>');
    expect(bundle.historyFullMd).toContain('[#compact-1](#compact-1)');
    expect(bundle.historyFullMd).toContain('[#compact-2](#compact-2)');
    expect(bundle.historyFullMd.match(/Unique summary one/g)).toHaveLength(2);
    expect(bundle.historyFullMd.match(/Unique summary two/g)).toHaveLength(2);
    expect(bundle.historyFullMd.match(/Unique summary three/g)).toHaveLength(1);
  });

  it('renders nested recursive Ref ranges for 2-level compaction across all agents and inline subagent call links in main.md', async () => {
    const nestedCompactSession = mergeSession({
      meta: {
        agent: 'claude-code',
        sessionId: 'nested-ref-session',
        cwd: '/workspace/nested-ref',
        sourcePath: '/tmp/nested-ref.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        { id: 'u1', kind: 'user', time: '2026-12-13T01:00:00Z', text: 'Step 1 prompt' },
        { id: 'a1', parentId: 'u1', kind: 'assistant', time: '2026-12-13T01:00:10Z', text: 'Step 1 reply' },
        { id: 'call1', parentId: 'a1', kind: 'call', time: '2026-12-13T01:00:20Z', toolRaw: 'Read', input: 'src/a.ts', callId: 'c1', result: 'const a = 1;' },
        { id: 'cmp1', parentId: 'call1', kind: 'compact', time: '2026-12-13T01:05:00Z', compactSummary: 'Level 1 compaction summary' },
        { id: 'u2', parentId: 'cmp1', kind: 'user', time: '2026-12-13T01:06:00Z', text: 'Step 2 prompt' },
        { id: 'a2', parentId: 'u2', kind: 'assistant', time: '2026-12-13T01:06:10Z', text: 'Step 2 reply' },
        { id: 'cmp2', parentId: 'a2', kind: 'compact', time: '2026-12-13T01:10:00Z', compactSummary: 'Level 2 compaction summary' },
        { id: 'u3', parentId: 'cmp2', kind: 'user', time: '2026-12-13T01:11:00Z', text: 'Active step 3 prompt' },
        {
          id: 'call2',
          parentId: 'u3',
          kind: 'call',
          time: '2026-12-13T01:11:10Z',
          toolRaw: 'invoke_subagent',
          input: '{"task":"Audit module"}',
          callId: 'c-sub-1',
          subagentId: 'sub-audit-1',
          result: '{"conversationId":"sub-audit-1"}',
        } as RawSessionGraph['nodes'][number],
        { id: 'a3', parentId: 'call2', kind: 'assistant', time: '2026-12-13T01:12:00Z', text: 'Active step 3 reply' },
      ],
      subagents: [
        {
          id: 'sub-audit-1',
          role: 'auditor',
          task: 'Audit module',
          graph: {
            meta: {
              agent: 'claude-code',
              sessionId: 'sub-audit-1',
              cwd: '/workspace/nested-ref',
              sourcePath: '/tmp/sub-audit-1.jsonl',
              parserVersion: '1.0.0',
            },
            nodes: [
              { id: 'su1', kind: 'user', text: 'Audit src/a.ts' },
              { id: 'sa1', parentId: 'su1', kind: 'assistant', text: 'Looks good' },
            ],
          },
        },
      ],
    });

    const bundle = await renderSessionBundle(nestedCompactSession, {
      exportedAt: '2026-12-13T02:00:00Z',
    });
    expect(bundle.manifest.verify.ok).toBe(true);

    // C1 has 3 items: R001..R003. C2 has [C1 pointer (R004), u2 (R005), a2 (R006)] -> R004..R006.
    const historyLines = bundle.historyFullMd.split('\n');
    expect(bundle.mainMd).toContain('`R004..R006`（`history-full.md`');
    expect(bundle.mainMd).toContain('如需恢复更早细节，请按 Ref 或行号读取同目录');
    expect(bundle.mainMd).toContain('若区间首条为更早压缩点，可沿其嵌套引用继续追溯');

    // Every rendered turn/call in main.md carries its [Rxxx] ref
    expect(bundle.mainMd).toMatch(/### 👤 User \[R007\]/);
    expect(bundle.mainMd).toMatch(/#### 🔧 \[other\] invoke_subagent \[R008\]/);
    expect(bundle.mainMd).toMatch(/### 🤖 Assistant \[R009\]/);
    expect(bundle.mainMd).toMatch(/\[R008 \| history-full\.md L\d+-L\d+ #call-2\]/);

    // Inline subagent link rendered right below the spawning tool call
    expect(bundle.mainMd).toContain('> ◌ 关联子代理：`subagents/01-sub-audit-1/main.md`');

    // Inside history-full.md, [R004] explicitly points to C1's range R001..R003 with accurate line numbers
    const nestedPointerMatch = bundle.historyFullMd.match(
      /### \[R004\] ⊘ 【压缩点 #1】 → 嵌套引用历史区间 `(R001\.\.R003)`（本文件 `L(\d+)-L(\d+)`）/,
    );
    expect(nestedPointerMatch).not.toBeNull();
    const c1Start = Number(nestedPointerMatch![2]);
    const c1End = Number(nestedPointerMatch![3]);
    expect(historyLines[c1Start - 1]).toContain('## #compact-1');
    const c1Slice = historyLines.slice(c1Start - 1, c1End).join('\n');
    expect(c1Slice).toContain('[R001]');
    expect(c1Slice).toContain('[R002]');
    expect(c1Slice).toContain('[R003]');
    expect(bundle.historyFullMd).toContain('Level 1 compaction summary');
  });

  it('assigns sequential Ref IDs in history-full.md and emits exact line-range pointers in main.md', async () => {
    const session = buildRichSession();
    const bundle = await renderSessionBundle(session, {
      exportedAt: '2026-12-07T02:00:00Z',
    });

    const historyLines = bundle.historyFullMd.split('\n');
    expect(bundle.historyFullMd).toContain('[R001]');
    expect(bundle.historyFullMd).toMatch(/## #call-1 \[R\d{3}\]/);

    // Every [Rxxx | history-full.md Lstart-Lend #anchor] pointer in main.md must match exact lines in history-full.md
    const itemPointers = [
      ...bundle.mainMd.matchAll(/\[(R\d{3}) \| history-full\.md L(\d+)-L(\d+) #([^\]]+)\]/g),
    ];
    expect(itemPointers.length).toBeGreaterThanOrEqual(2);

    for (const [, ref, startStr, endStr, anchor] of itemPointers) {
      const startLine = Number(startStr);
      const endLine = Number(endStr);
      expect(startLine).toBeGreaterThanOrEqual(1);
      expect(endLine).toBeGreaterThanOrEqual(startLine);
      expect(endLine).toBeLessThanOrEqual(historyLines.length);

      const sliceText = historyLines.slice(startLine - 1, endLine).join('\n');
      expect(historyLines[startLine - 1]).toContain(`[${ref}]`);
      expect(historyLines[startLine - 1]).toContain(`#${anchor}`);
      expect(sliceText).toContain(`kind:`);
    }
  });

  it('renders precision compaction index for encrypted Codex-style compactions with exact line ranges', async () => {
    const encryptedSession = mergeSession({
      meta: {
        agent: 'codex',
        sessionId: 'codex-encrypted-compact-1',
        cwd: '/workspace/app',
        sourcePath: '/home/user/.codex/sessions/codex-encrypted-compact-1.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        {
          id: 'u1',
          kind: 'user',
          time: '2026-12-07T01:00:00Z',
          text: 'Fix the login token validator and update unit tests.',
        },
        {
          id: 'c1',
          parentId: 'u1',
          kind: 'call',
          time: '2026-12-07T01:01:00Z',
          toolRaw: 'apply_patch',
          input: '*** Begin Patch\n*** Update File: src/auth/validator.ts\n@@\n-old\n+new\n*** End Patch',
          callId: 'patch-1',
          result: 'Applied patch',
        },
        {
          id: 'c2',
          parentId: 'c1',
          kind: 'call',
          time: '2026-12-07T01:02:00Z',
          toolRaw: 'write_file',
          input: JSON.stringify({ file_path: 'test/validator.test.ts', content: 'test' }),
          callId: 'write-1',
          result: 'Wrote file',
        },
        {
          id: 'a1',
          parentId: 'c2',
          kind: 'assistant',
          time: '2026-12-07T01:03:00Z',
          text: 'Updated src/auth/validator.ts and added test/validator.test.ts.',
        },
        {
          id: 'cmp1',
          parentId: 'a1',
          kind: 'compact',
          time: '2026-12-07T01:05:00Z',
          compactSummary:
            '[Codex server-side compaction: encrypted summary payload; exact pre-compaction items are preserved in history-full.md]',
          compactCoversCount: 4,
        },
        {
          id: 'u2',
          parentId: 'cmp1',
          kind: 'user',
          time: '2026-12-07T01:06:00Z',
          text: 'Continue with deployment checks.',
        },
      ],
    });

    const bundle = await renderSessionBundle(encryptedSession, {
      exportedAt: '2026-12-07T02:00:00Z',
    });

    expect(bundle.mainMd).toContain('精准定位索引（无需通读全文）');
    expect(bundle.mainMd).toContain('历史区间');
    expect(bundle.mainMd).toContain('关键用户指令');
    expect(bundle.mainMd).toContain('涉及改动文件');
    expect(bundle.mainMd).toContain('压缩前最后结论');
    expect(bundle.mainMd).toContain('src/auth/validator.ts');
    expect(bundle.mainMd).toContain('test/validator.test.ts');

    const historyLines = bundle.historyFullMd.split('\n');
    const rangeMatches = [...bundle.mainMd.matchAll(/\[(R\d{3}) \| L(\d+)-L(\d+)\]/g)];
    expect(rangeMatches.length).toBeGreaterThanOrEqual(2);

    for (const [, ref, startStr, endStr] of rangeMatches) {
      const startLine = Number(startStr);
      const endLine = Number(endStr);
      expect(historyLines[startLine - 1]).toContain(`[${ref}]`);
      expect(endLine).toBeGreaterThanOrEqual(startLine);
    }

    const segRangeMatch = bundle.mainMd.match(/`(R\d{3}\.\.R\d{3})`（`history-full\.md` `L(\d+)-L(\d+)`）/);
    expect(segRangeMatch).not.toBeNull();
    const segStart = Number(segRangeMatch![2]);
    const segEnd = Number(segRangeMatch![3]);
    expect(historyLines[segStart - 1]).toContain('## #compact-1');
    expect(segEnd).toBeGreaterThan(segStart);

    const prompt = buildHandoffPrompt({
      agent: 'codex',
      cwd: '/workspace/app',
      exportDir: '/tmp/export',
      subagentCount: 0,
      hasCompaction: true,
    });
    expect(prompt).toMatch(/\[R001 \| L\d+-L\d+\]/);
  });

  it('renders inline subagent links in main.md for all linked subagents on a multi-subagent call', async () => {
    const multiSubSession = mergeSession({
      meta: {
        agent: 'codex',
        sessionId: 'codex-multi-sub-render',
        cwd: '/workspace/multi-sub',
        sourcePath: '/tmp/multi-sub.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        { id: 'u1', kind: 'user', text: 'Run two subagents in parallel' },
        {
          id: 'c1',
          parentId: 'u1',
          kind: 'call',
          toolRaw: 'exec',
          input: 'Promise.all([spawn_agent(...), spawn_agent(...)])',
          callId: 'call-exec-1',
          subagentId: 'sub-one',
          subagentIds: ['sub-one', 'sub-two'],
          result: '{"ok":true}',
        } as RawSessionGraph['nodes'][number],
      ],
      subagents: [
        {
          id: 'sub-one',
          role: 'alpha',
          graph: {
            meta: {
              agent: 'codex',
              sessionId: 'sub-one',
              cwd: '/workspace/multi-sub',
              sourcePath: '/tmp/sub-one.jsonl',
              parserVersion: '1.0.0',
            },
            nodes: [
              { id: 's1', kind: 'user', text: 'Task 1' },
              { id: 's2', parentId: 's1', kind: 'assistant', text: 'Done 1' },
            ],
          },
        },
        {
          id: 'sub-two',
          role: 'beta',
          graph: {
            meta: {
              agent: 'codex',
              sessionId: 'sub-two',
              cwd: '/workspace/multi-sub',
              sourcePath: '/tmp/sub-two.jsonl',
              parserVersion: '1.0.0',
            },
            nodes: [
              { id: 't1', kind: 'user', text: 'Task 2' },
              { id: 't2', parentId: 't1', kind: 'assistant', text: 'Done 2' },
            ],
          },
        },
      ],
    });

    const bundle = await renderSessionBundle(multiSubSession);
    expect(bundle.manifest.verify.ok).toBe(true);
    expect(bundle.mainMd).toContain('> ◌ 关联子代理：`subagents/01-sub-one/main.md`');
    expect(bundle.mainMd).toContain('> ◌ 关联子代理：`subagents/02-sub-two/main.md`');
  });

  it('renders interrupted calls with neutral note and ah:interrupted marker while keeping ⚠️ 未完成 strictly for trailing pending calls', async () => {
    const session = mergeSession({
      meta: {
        agent: 'codex',
        sessionId: 'interrupted-vs-pending',
        cwd: '/workspace/app',
        sourcePath: '/tmp/interrupted.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        { id: 'u1', kind: 'user', text: 'First attempt' },
        { id: 'c1', parentId: 'u1', kind: 'call', toolRaw: 'Bash', shell: 'sleep 10', callId: 'call-mid' },
        { id: 'a1', parentId: 'c1', kind: 'assistant', text: 'Interrupted earlier, continuing now.' },
        { id: 'u2', parentId: 'a1', kind: 'user', text: 'Run final check' },
        { id: 'c2', parentId: 'u2', kind: 'call', toolRaw: 'Edit', input: 'src/app.ts', callId: 'call-tail' },
      ],
    });

    const bundle = await renderSessionBundle(session);
    expect(bundle.manifest.verify.ok).toBe(true);
    const pendingCheck = bundle.manifest.verify.checks.find((c) => c.name === 'pending_calls');
    expect(pendingCheck).toMatchObject({ passed: true, expected: 1, actual: 1 });

    expect(bundle.mainMd).toContain(
      '> ⏹ **已中断（未返回结果）**：该调用当时未记录返回结果，但后续对话已继续推进。 <!-- ah:interrupted:call-1 -->',
    );
    expect(bundle.mainMd).not.toContain('<!-- ah:pending:call-1 -->');
    expect(bundle.mainMd).toContain('<!-- ah:pending:call-2 -->');
    expect(bundle.mainMd).toContain('⚠️ **未完成**');
  });

  it('supports rawOutputs option on renderSessionBundle and exportSessionBundle (default compressed vs raw uncompressed with 64KB UTF-8 cap)', async () => {
    const outRoot = await makeTempDir();
    const session = buildRichSession();

    // Default (rawOutputs: false): Read > 15 lines is collapsed and test runner passing lines are folded
    const compressedBundle = await renderSessionBundle(session, {
      exportedAt: '2026-12-07T02:00:00Z',
    });
    expect(compressedBundle.mainMd).toContain('[Read] src/auth.ts (45 lines');
    expect(compressedBundle.mainMd).not.toContain('export const line25 = 25;');
    expect(compressedBundle.mainMd).not.toContain('✓ test case 10 passed');

    // rawOutputs: true: full uncompressed tool outputs are rendered cleanly inside code fences
    const rawBundle = await renderSessionBundle(session, {
      exportedAt: '2026-12-07T02:00:00Z',
      rawOutputs: true,
    });
    expect(rawBundle.manifest.verify.ok).toBe(true);
    expect(rawBundle.mainMd).not.toContain('[Read] src/auth.ts (45 lines');
    expect(rawBundle.mainMd).toContain('export const line1 = 1;');
    expect(rawBundle.mainMd).toContain('export const line25 = 25;');
    expect(rawBundle.mainMd).toContain('export const line45 = 45;');
    expect(rawBundle.mainMd).toContain('✓ test case 10 passed');

    // exportSessionBundle forwards rawOutputs: true
    const exportedRaw = await exportSessionBundle(session, {
      outRoot,
      exportedAt: '2026-12-07T02:00:00Z',
      rawOutputs: true,
    });
    const diskMain = await readFile(exportedRaw.mainMdPath, 'utf8');
    expect(diskMain).toContain('export const line25 = 25;');

    // Enforces 64KB UTF-8 safe cap when rawOutputs is true and output is gigantic
    const giantChunk = '中文测试😀'.repeat(8000); // > 64KB
    const giantSession = mergeSession({
      meta: {
        agent: 'codex',
        sessionId: 'giant-raw-1',
        cwd: '/tmp/giant',
        sourcePath: '/tmp/giant.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        { id: 'u1', kind: 'user', text: 'Run giant command' },
        {
          id: 'c1',
          parentId: 'u1',
          kind: 'call',
          toolRaw: 'Bash',
          shell: 'cat huge.txt',
          callId: 'call-giant',
          result: giantChunk,
        },
      ],
    });
    const giantBundle = await renderSessionBundle(giantSession, { rawOutputs: true });
    expect(giantBundle.manifest.verify.ok).toBe(true);
    expect(giantBundle.mainMd).toContain('truncated to 65536 bytes, see history-full.md#call-1');
    // No unpaired UTF-16 surrogates anywhere in rendered markdown
    expect(giantBundle.mainMd).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('supports export detail presets (conversation, clean, standard, full) and custom ExportProfile with lossless history-full.md', async () => {
    const outRoot = await makeTempDir();
    const longReadLines = Array.from({ length: 30 }, (_, i) => `const r${i + 1} = ${i + 1};`);
    const detailSession = mergeSession({
      meta: {
        agent: 'codex',
        sessionId: 'detail-levels-1',
        cwd: '/workspace/detail-test',
        sourcePath: '/tmp/detail-test.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        { id: 'u0', kind: 'user', text: 'Pre-compaction question' },
        { id: 'a0', parentId: 'u0', kind: 'assistant', text: 'Pre-compaction answer' },
        { id: 'cmp1', parentId: 'a0', kind: 'compact', compactSummary: 'Compacted pre-work' },
        { id: 'u1', parentId: 'cmp1', kind: 'user', text: 'Inspect files and fix bug' },
        {
          id: 'a1-mid',
          parentId: 'u1',
          kind: 'assistant',
          text: 'Intermediate narration: checking config.',
          thinking: 'Intermediate reasoning block',
        },
        {
          id: 'c-read',
          parentId: 'a1-mid',
          kind: 'call',
          toolRaw: 'Read',
          input: 'src/config.ts',
          callId: 'call-read',
          result: longReadLines.join('\n'),
        },
        {
          id: 'c-search',
          parentId: 'c-read',
          kind: 'call',
          toolRaw: 'Grep',
          input: 'authGuard',
          callId: 'call-search',
          result: 'src/auth.ts:10:authGuard',
        },
        {
          id: 'c-err',
          parentId: 'c-search',
          kind: 'call',
          toolRaw: 'Bash',
          shell: 'pnpm test',
          callId: 'call-err',
          isError: true,
          result: 'FAIL test/auth.test.ts',
        },
        {
          id: 'c-int',
          parentId: 'c-err',
          kind: 'call',
          toolRaw: 'Edit',
          input: 'src/broken.ts',
          callId: 'call-int',
        },
        {
          id: 'n-mid',
          parentId: 'c-int',
          kind: 'notice',
          text: '[上下文注入 · system-reminder]\nHarness reminder body',
        },
        {
          id: 'c-write',
          parentId: 'n-mid',
          kind: 'call',
          toolRaw: 'Write',
          input: 'src/fix.ts',
          callId: 'call-write',
          subagentId: 'sub-detail-1',
          result: 'Wrote src/fix.ts successfully',
        } as RawSessionGraph['nodes'][number],
        {
          id: 'a1-final',
          parentId: 'c-write',
          kind: 'assistant',
          text: 'Final turn 1 reply: implemented the fix.',
          thinking: 'Final reasoning block',
        },
        { id: 'u2', parentId: 'a1-final', kind: 'user', text: 'Apply follow-up edit' },
        {
          id: 'a2-mid',
          parentId: 'u2',
          kind: 'assistant',
          text: 'Starting follow-up edit now.',
        },
        {
          id: 'c-pending',
          parentId: 'a2-mid',
          kind: 'call',
          toolRaw: 'Edit',
          input: 'src/app.ts',
          callId: 'call-pending',
        },
      ],
      subagents: [
        {
          id: 'sub-detail-1',
          role: 'worker',
          task: 'Verify fix',
          graph: {
            meta: {
              agent: 'codex',
              sessionId: 'sub-detail-1',
              cwd: '/workspace/detail-test',
              sourcePath: '/tmp/sub-detail-1.jsonl',
              parserVersion: '1.0.0',
            },
            nodes: [
              { id: 'su1', kind: 'user', text: 'Verify fix' },
              {
                id: 'sc1',
                parentId: 'su1',
                kind: 'call',
                toolRaw: 'Read',
                input: 'src/fix.ts',
                callId: 'sub-c1',
                result: 'export const ok = true;',
              },
              { id: 'sa1', parentId: 'sc1', kind: 'assistant', text: 'Verified OK.' },
            ],
          },
        },
      ],
    });

    // 1. conversation: keeps user, final assistant, compact, pending warning; omits intermediate narration, non-pending calls, notices
    const conv = await renderSessionBundle(detailSession, { detail: 'conversation' });
    expect(conv.manifest.verify.ok).toBe(true);
    expect(conv.mainMd).toContain('- **Export Detail:** `conversation`');
    expect(conv.mainMd).toContain('Inspect files and fix bug');
    expect(conv.mainMd).toContain('Final turn 1 reply: implemented the fix.');
    expect(conv.mainMd).toContain('Compacted pre-work');
    expect(conv.mainMd).toContain('<!-- ah:pending:call-6 -->');
    expect(conv.mainMd).not.toContain('Intermediate narration: checking config.');
    expect(conv.mainMd).not.toContain('Starting follow-up edit now.');
    expect(conv.mainMd).not.toContain('#### 🔧 [read] Read');
    expect(conv.mainMd).not.toContain('#### 🔧 [write] Write');
    expect(conv.mainMd).not.toContain('Harness reminder body');
    expect(conv.mainMd).toContain('01-sub-detail-1/main.md');
    expect(conv.subagents[0].bundle.mainMd).toContain('- **Export Detail:** `conversation`');
    expect(conv.subagents[0].bundle.mainMd).not.toContain('#### 🔧 [read] Read');

    const convPlaceholderMatch = conv.mainMd.match(
      /_\(已按 `conversation` 级别省略 ([^，]+)，详见 `history-full\.md` L(\d+)-L(\d+)\)_/,
    );
    expect(convPlaceholderMatch).not.toBeNull();
    expect(convPlaceholderMatch![1]).toContain('次工具调用');
    expect(convPlaceholderMatch![1]).toContain('条中间回复');
    expect(convPlaceholderMatch![1]).toContain('条系统记录');
    const historyLines = conv.historyFullMd.split('\n');
    const omitStart = Number(convPlaceholderMatch![2]);
    const omitEnd = Number(convPlaceholderMatch![3]);
    expect(omitStart).toBeGreaterThanOrEqual(1);
    expect(omitEnd).toBeLessThanOrEqual(historyLines.length);
    expect(omitEnd).toBeGreaterThan(omitStart);
    // history-full.md stays 100% lossless
    expect(conv.historyFullMd).toContain('Intermediate narration: checking config.');
    expect(conv.historyFullMd).toContain('const r30 = 30;');
    expect(conv.historyFullMd).toContain('FAIL test/auth.test.ts');
    expect(conv.historyFullMd).toContain('Final reasoning block');

    // 2. clean: keeps ok calls (read, search, write) + pending; omits error, interrupted, notices
    const clean = await renderSessionBundle(detailSession, { detail: 'clean' });
    expect(clean.manifest.verify.ok).toBe(true);
    expect(clean.mainMd).toContain('- **Export Detail:** `clean`');
    expect(clean.mainMd).toContain('#### 🔧 [read] Read');
    expect(clean.mainMd).toContain('#### 🔧 [search] Grep');
    expect(clean.mainMd).toContain('#### 🔧 [write] Write');
    expect(clean.mainMd).toContain('Intermediate narration: checking config.');
    expect(clean.mainMd).toContain('<!-- ah:pending:call-6 -->');
    expect(clean.mainMd).not.toContain('FAIL test/auth.test.ts');
    expect(clean.mainMd).not.toContain('<!-- ah:interrupted:call-4 -->');
    expect(clean.mainMd).not.toContain('Harness reminder body');
    expect(clean.mainMd).toMatch(/_\(已按 `clean` 级别省略 .*详见 `history-full\.md` L\d+-L\d+\)_/);

    // 3. standard: keeps all calls compressed, notices, omits thinking
    const std = await renderSessionBundle(detailSession, { detail: 'standard' });
    expect(std.manifest.verify.ok).toBe(true);
    expect(std.mainMd).toContain('- **Export Detail:** `standard`');
    expect(std.mainMd).toContain('[Read] src/config.ts (30 lines');
    expect(std.mainMd).toContain('FAIL test/auth.test.ts');
    expect(std.mainMd).toContain('<!-- ah:interrupted:call-4 -->');
    expect(std.mainMd).toContain('Harness reminder body');
    expect(std.mainMd).not.toContain('Final reasoning block');
    expect(std.mainMd).toContain('Thinking block omitted from main.md');

    // 4. full: raw uncompressed outputs + <details> Thinking + notices, no THINKING_OMITTED_FROM_MAIN loss
    const full = await renderSessionBundle(detailSession, { detail: 'full' });
    expect(full.manifest.verify.ok).toBe(true);
    expect(full.mainMd).toContain('- **Export Detail:** `full`');
    expect(full.mainMd).toContain('const r15 = 15;');
    expect(full.mainMd).toContain('const r30 = 30;');
    expect(full.mainMd).toContain('<summary>💭 Thinking</summary>');
    expect(full.mainMd).toContain('Intermediate reasoning block');
    expect(full.mainMd).toContain('Final reasoning block');
    expect(full.mainMd).toContain('Harness reminder body');
    expect(full.manifest.losses.some((l) => l.code === 'THINKING_OMITTED_FROM_MAIN')).toBe(false);

    // 5. custom profile: mutations + omitted outputs
    const custom = await renderSessionBundle(detailSession, {
      exportProfile: {
        preset: 'custom',
        toolCalls: 'mutations',
        toolOutputs: 'omitted',
        includeFailedCalls: false,
        includeThinking: false,
        includeNotices: false,
        onlyFinalAssistant: false,
      },
    });
    expect(custom.manifest.verify.ok).toBe(true);
    expect(custom.mainMd).toContain('- **Export Detail:** `custom`');
    expect(custom.mainMd).not.toContain('#### 🔧 [read] Read');
    expect(custom.mainMd).not.toContain('#### 🔧 [search] Grep');
    expect(custom.mainMd).toContain('#### 🔧 [write] Write');
    expect(custom.mainMd).not.toContain('Wrote src/fix.ts successfully');
    expect(custom.mainMd).toMatch(/完整输出见 \[R\d{3} \| history-full\.md L\d+-L\d+ #call-5\]/);

    // 6. exportSessionBundle forwards detail
    const exportedConv = await exportSessionBundle(detailSession, {
      outRoot,
      detail: 'conversation',
    });
    expect(exportedConv.verify.ok).toBe(true);
    const diskMain = await readFile(exportedConv.mainMdPath, 'utf8');
    expect(diskMain).toContain('- **Export Detail:** `conversation`');
  });
});
