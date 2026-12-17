import { describe, expect, it } from 'vitest';
import {
  codeFence,
  createDefaultCompressor,
  createExternalCompressor,
  truncateUtf8,
  type CompressInput,
} from '@agent-handoff/core';

describe('truncateUtf8', () => {
  it('returns original text with truncated=false when within maxBytes', () => {
    const res = truncateUtf8('hello 世界', 64);
    expect(res).toEqual({ text: 'hello 世界', truncated: false });
  });

  it('truncates CJK multi-byte characters without splitting UTF-8 sequences', () => {
    // Each CJK char is 3 UTF-8 bytes => '你好世界' is 12 bytes
    const res = truncateUtf8('你好世界', 7);
    expect(res.truncated).toBe(true);
    expect(res.text).toBe('你好');
    expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThanOrEqual(7);
  });

  it('truncates emoji surrogate pairs without leaving lone surrogates', () => {
    // 'a' (1) + '😀' (4) + 'b' (1) + '😀' (4) = 10 bytes
    const input = 'a😀b😀c';
    const res = truncateUtf8(input, 8);
    expect(res.truncated).toBe(true);
    expect(res.text).toBe('a😀b');
    expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThanOrEqual(8);
    // Ensure no unpaired surrogate at end
    expect(res.text).not.toMatch(/[\uD800-\uDBFF]$/);
  });

  it('returns empty string when maxBytes <= 0', () => {
    expect(truncateUtf8('abc', 0)).toEqual({ text: '', truncated: true });
    expect(truncateUtf8('', 0)).toEqual({ text: '', truncated: false });
  });
});

describe('codeFence', () => {
  it('wraps content with 3 backticks and optional language tag', () => {
    expect(codeFence('const x = 1;', 'ts')).toBe('```ts\nconst x = 1;\n```');
    expect(codeFence('hello')).toBe('```\nhello\n```');
  });

  it('uses 4+ backticks when content contains triple backticks', () => {
    const content = 'before\n```js\nconsole.log(1);\n```\nafter';
    const fenced = codeFence(content, 'md');
    expect(fenced.startsWith('````md\n')).toBe(true);
    expect(fenced.endsWith('\n````')).toBe(true);
    expect(fenced).toContain(content);
  });

  it('scales fence length beyond 4 when longer backtick runs exist', () => {
    const content = 'here are 5 ticks: ````` end';
    const fenced = codeFence(content);
    expect(fenced.startsWith('``````\n')).toBe(true);
    expect(fenced.endsWith('\n``````')).toBe(true);
  });
});

describe('createDefaultCompressor', () => {
  const compressor = createDefaultCompressor();

  it('strips ANSI escape codes, carriage-return progress overwrites, and 3+ consecutive blank lines', async () => {
    const output = [
      '\u001b[32mStarting...\u001b[0m',
      'Progress 10%\rProgress 50%\r\u001b[36mProgress 100%\u001b[0m',
      '',
      '',
      '',
      '',
      'Done!',
    ].join('\n');

    const res = await compressor.compress({
      tool: 'shell',
      shell: 'echo test',
      status: 'ok',
      output,
      anchorId: 'call-1',
    });

    expect(res.text).not.toContain('\u001b[');
    expect(res.text).not.toContain('Progress 10%');
    expect(res.text).not.toContain('Progress 50%');
    expect(res.text).toContain('Progress 100%');
    expect(res.text).toBe('Starting...\nProgress 100%\n\nDone!');
    expect(res.compressed).toBe(true);
    expect(res.engine).toBe('builtin');
  });

  it('collapses read tool output > 15 lines to a 1-line [Read] summary with anchorId', async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`);
    const res = await compressor.compress({
      tool: 'read',
      input: 'src/index.ts',
      status: 'ok',
      output: lines.join('\n'),
      anchorId: 'call-read-1',
    });

    expect(res.compressed).toBe(true);
    expect(res.originalLines).toBe(200);
    expect(res.keptLines).toBe(1);
    expect(res.text).toBe(
      '[Read] src/index.ts (200 lines — full content in history-full.md#call-read-1)',
    );
  });

  it('keeps short read tool output (<= 15 lines) intact', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
    const output = lines.join('\n');
    const res = await compressor.compress({
      tool: 'read',
      input: 'src/short.ts',
      status: 'ok',
      output,
      anchorId: 'call-read-short',
    });

    expect(res.compressed).toBe(false);
    expect(res.text).toBe(output);
  });

  it('truncates edit/write output > 30 lines keeping first 15, last 10, and anchorId', async () => {
    const lines = Array.from({ length: 50 }, (_, i) => `diff line ${i + 1}`);
    const res = await compressor.compress({
      tool: 'edit',
      input: 'src/file.ts',
      status: 'ok',
      output: lines.join('\n'),
      anchorId: 'call-edit-1',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).toContain('diff line 1');
    expect(res.text).toContain('diff line 15');
    expect(res.text).not.toContain('diff line 20');
    expect(res.text).toContain('diff line 41');
    expect(res.text).toContain('diff line 50');
    expect(res.text).toContain('history-full.md#call-edit-1');
  });

  it('truncates search output > 20 lines keeping first 15 matches and anchorId', async () => {
    const lines = Array.from({ length: 35 }, (_, i) => `src/a.ts:${i + 1}: match`);
    const res = await compressor.compress({
      tool: 'search',
      input: 'match',
      status: 'ok',
      output: lines.join('\n'),
      anchorId: 'call-search-1',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).toContain('src/a.ts:1: match');
    expect(res.text).toContain('src/a.ts:15: match');
    expect(res.text).not.toContain('src/a.ts:16: match');
    expect(res.text).toContain('20 more matches, see history-full.md#call-search-1');
  });

  it('strips git status hint lines and folds verbose git output', async () => {
    const changedFiles = Array.from({ length: 35 }, (_, i) => `\tmodified:   src/file-${i + 1}.ts`);
    const output = [
      'On branch feat/v1',
      'Changes not staged for commit:',
      '  (use "git add <file>..." to update what will be committed)',
      '  (use "git restore <file>..." to discard changes)',
      ...changedFiles,
      'no changes added to commit (use "git add" and "git commit -a")',
    ].join('\n');

    const res = await compressor.compress({
      tool: 'shell',
      shell: 'git status',
      status: 'ok',
      output,
      anchorId: 'call-git-1',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).not.toContain('(use "git add <file>..."');
    expect(res.text).not.toContain('(use "git restore <file>..."');
    expect(res.text).toContain('On branch feat/v1');
    expect(res.text).toContain('history-full.md#call-git-1');
    expect(res.keptLines).toBeLessThan(res.originalLines);
  });

  it('keeps changed file headers when git diff output is long', async () => {
    const diffChunks = [
      'diff --git a/src/one.ts b/src/one.ts',
      ...Array.from({ length: 20 }, (_, i) => `+added line one-${i}`),
      'diff --git a/src/two.ts b/src/two.ts',
      ...Array.from({ length: 20 }, (_, i) => `+added line two-${i}`),
      'diff --git a/src/three.ts b/src/three.ts',
      ...Array.from({ length: 20 }, (_, i) => `+added line three-${i}`),
    ];

    const res = await compressor.compress({
      tool: 'shell',
      shell: 'git diff',
      status: 'ok',
      output: diffChunks.join('\n'),
      anchorId: 'call-git-diff',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).toContain('diff --git a/src/one.ts b/src/one.ts');
    expect(res.text).toContain('diff --git a/src/two.ts b/src/two.ts');
    expect(res.text).toContain('diff --git a/src/three.ts b/src/three.ts');
    expect(res.text).toContain('history-full.md#call-git-diff');
  });

  it('folds passing vitest output into concise summary with anchorId', async () => {
    const passing = Array.from({ length: 40 }, (_, i) => ` ✓ test/suite-${i + 1}.test.ts (5 tests) 10ms`);
    const output = [
      ' RUN  v3.0.0 /repo',
      '',
      ...passing,
      '',
      ' Test Files  40 passed (40)',
      '      Tests  200 passed (200)',
      '   Duration  1.50s',
    ].join('\n');

    const res = await compressor.compress({
      tool: 'shell',
      shell: 'pnpm test',
      status: 'ok',
      output,
      anchorId: 'call-vitest-pass',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).not.toContain('suite-25.test.ts');
    expect(res.text).toContain('Test Files  40 passed (40)');
    expect(res.text).toContain('Tests  200 passed (200)');
    expect(res.text).toContain('history-full.md#call-vitest-pass');
  });

  it('preserves error/failure lines and tail stack trace when shell status is error', async () => {
    const passingNoise = Array.from({ length: 35 }, (_, i) => ` ✓ test/ok-${i + 1}.test.ts (3 tests) 4ms`);
    const output = [
      ...passingNoise,
      ' FAIL  test/auth.test.ts > rejects invalid token',
      'AssertionError: expected 200 to be 401',
      '    at Object.<anonymous> (test/auth.test.ts:42:17)',
      '    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
      ' Test Files  1 failed | 35 passed (36)',
      '      Tests  1 failed | 105 passed (106)',
    ].join('\n');

    const res = await compressor.compress({
      tool: 'shell',
      shell: 'vitest run',
      status: 'error',
      output,
      anchorId: 'call-vitest-err',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).toContain('FAIL  test/auth.test.ts > rejects invalid token');
    expect(res.text).toContain('AssertionError: expected 200 to be 401');
    expect(res.text).toContain('test/auth.test.ts:42:17');
    expect(res.text).toContain('Test Files  1 failed | 35 passed (36)');
    expect(res.text).toContain('history-full.md#call-vitest-err');
    expect(res.text).not.toContain('ok-10.test.ts');
  });

  it('applies headLines, tailLines, and maxBytes for generic long shell output', async () => {
    const custom = createDefaultCompressor({
      maxLines: 20,
      headLines: 4,
      tailLines: 5,
      maxBytes: 1024,
    });
    const lines = Array.from({ length: 50 }, (_, i) => `row-${i + 1}`);
    const res = await custom.compress({
      tool: 'shell',
      shell: 'cat big.log',
      status: 'ok',
      output: lines.join('\n'),
      anchorId: 'call-generic-1',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).toContain('row-1');
    expect(res.text).toContain('row-4');
    expect(res.text).not.toContain('row-25');
    expect(res.text).toContain('row-46');
    expect(res.text).toContain('row-50');
    expect(res.text).toContain('41 lines omitted, see history-full.md#call-generic-1');
    expect(Buffer.byteLength(res.text, 'utf8')).toBeLessThanOrEqual(1024);
  });

  it('collapses consecutive identical lines and repeated non-blank noisy lines with (× N)', async () => {
    const output = [
      'INFO Booting worker',
      'WARN Retrying upstream connection...',
      'WARN Retrying upstream connection...',
      'WARN Retrying upstream connection...',
      'WARN Retrying upstream connection...',
      'INFO Heartbeat OK',
      'DEBUG Request /healthz 200',
      'INFO Heartbeat OK',
      'DEBUG Request /metrics 200',
      'INFO Heartbeat OK',
      'DEBUG Request /readyz 200',
      'INFO Heartbeat OK',
      'Done processing batch',
    ].join('\n');

    const res = await compressor.compress({
      tool: 'shell',
      shell: 'node worker.js',
      status: 'ok',
      output,
      anchorId: 'call-dup-1',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).toContain('WARN Retrying upstream connection... (× 4)');
    expect(res.text).toContain('INFO Heartbeat OK (× 4)');
    expect(res.text).toContain('Done processing batch');
    expect(res.keptLines).toBeLessThan(res.originalLines);
  });

  it('compacts pnpm install logs by stripping download/progress boilerplate while preserving warnings and summary', async () => {
    const downloadLines = Array.from(
      { length: 30 },
      (_, i) => `Downloading registry.npmjs.org/pkg-${i + 1}/-/pkg-${i + 1}-1.0.0.tgz`,
    );
    const output = [
      'Scope: all 5 workspace projects',
      'Progress: resolved 120, reused 80, downloaded 40, added 0',
      ...downloadLines,
      'Progress: resolved 420, reused 300, downloaded 120, added 120',
      'WARN deprecated inflight@1.0.6: This module is not supported',
      'Packages: +120',
      'dependencies:',
      '+ zod 3.24.2',
      'Done in 4.2s',
    ].join('\n');

    const res = await compressor.compress({
      tool: 'shell',
      shell: 'pnpm install',
      status: 'ok',
      output,
      anchorId: 'call-pnpm-1',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).not.toContain('pkg-15-1.0.0.tgz');
    expect(res.text).toContain('WARN deprecated inflight@1.0.6');
    expect(res.text).toContain('Packages: +120');
    expect(res.text).toContain('Done in 4.2s');
    expect(res.text).toContain('history-full.md#call-pnpm-1');
  });

  it('aggregates long eslint output (> 25 lines) with per-file/rule summary and first 12 diagnostics', async () => {
    const fileADiags = Array.from(
      { length: 15 },
      (_, i) => `  ${i + 1}:5  error  Unexpected any value  @typescript-eslint/no-explicit-any`,
    );
    const fileBDiags = Array.from(
      { length: 15 },
      (_, i) => `  ${i + 1}:3  warning  Unused variable x${i + 1}  @typescript-eslint/no-unused-vars`,
    );
    const output = [
      'src/auth.ts',
      ...fileADiags,
      '',
      'src/routes.ts',
      ...fileBDiags,
      '',
      '✖ 30 problems (15 errors, 15 warnings)',
    ].join('\n');

    const res = await compressor.compress({
      tool: 'shell',
      shell: 'npx eslint src/',
      status: 'error',
      output,
      anchorId: 'call-eslint-1',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).toContain('1:5  error  Unexpected any value');
    expect(res.text).toContain('12:5  error  Unexpected any value');
    expect(res.text).not.toContain('Unused variable x10');
    expect(res.text).toContain('src/auth.ts');
    expect(res.text).toContain('src/routes.ts');
    expect(res.text).toContain('@typescript-eslint/no-explicit-any');
    expect(res.text).toContain('✖ 30 problems (15 errors, 15 warnings)');
    expect(res.text).toContain('history-full.md#call-eslint-1');
  });

  it('compacts docker build logs by stripping layer transfer noise and keeping failing step and summary', async () => {
    const layerNoise = Array.from(
      { length: 25 },
      (_, i) => `#${i + 2} [internal] load metadata / transferring context ${i + 1}MB`,
    );
    const output = [
      '#1 [internal] load build definition from Dockerfile',
      '#1 DONE 0.1s',
      ...layerNoise,
      '#28 [stage-1 4/5] RUN pnpm build',
      '#28 ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 1',
      'ERROR: failed to solve: executor failed running [/bin/sh -c pnpm build]: exit code: 1',
    ].join('\n');

    const res = await compressor.compress({
      tool: 'shell',
      shell: 'docker build -t my-app .',
      status: 'error',
      output,
      anchorId: 'call-docker-1',
    });

    expect(res.compressed).toBe(true);
    expect(res.text).not.toContain('transferring context 10MB');
    expect(res.text).toContain('#28 ERROR:');
    expect(res.text).toContain('ERROR: failed to solve');
    expect(res.text).toContain('history-full.md#call-docker-1');
  });
});

describe('createExternalCompressor', () => {
  const sampleInput: CompressInput = {
    tool: 'shell',
    shell: 'npm test',
    status: 'ok',
    output: Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n'),
    anchorId: 'call-ext-1',
  };

  it('uses external command stdout when exit code is 0 and output is non-empty', async () => {
    const script = `
      let data = '';
      process.stdin.on('data', (c) => data += c);
      process.stdin.on('end', () => {
        const payload = JSON.parse(data);
        process.stdout.write('[ext] ' + payload.anchorId + ' (' + payload.tool + ')\\n');
      });
    `;
    const ext = createExternalCompressor([process.execPath, '-e', script]);
    const res = await ext.compress(sampleInput);

    expect(res.compressed).toBe(true);
    expect(res.engine).toBe('external');
    expect(res.text).toBe('[ext] call-ext-1 (shell)');
    expect(res.originalLines).toBe(40);
    expect(res.keptLines).toBe(1);
  });

  it('falls back cleanly to default compressor when command does not exist', async () => {
    const ext = createExternalCompressor(['definitely-nonexistent-binary-agent-handoff-xyz']);
    const res = await ext.compress(sampleInput);
    const fallbackRes = await createDefaultCompressor().compress(sampleInput);

    expect(res).toEqual(fallbackRes);
    expect(res.engine).toBe('builtin');
  });

  it('falls back cleanly when command exits non-zero', async () => {
    const ext = createExternalCompressor([process.execPath, '-e', 'process.exit(2)']);
    const res = await ext.compress(sampleInput);
    const fallbackRes = await createDefaultCompressor().compress(sampleInput);

    expect(res).toEqual(fallbackRes);
  });

  it('falls back cleanly when command times out', async () => {
    const ext = createExternalCompressor(
      [process.execPath, '-e', 'setTimeout(() => {}, 5000)'],
      { timeoutMs: 50 },
    );
    const res = await ext.compress(sampleInput);
    const fallbackRes = await createDefaultCompressor().compress(sampleInput);

    expect(res).toEqual(fallbackRes);
  });

  it('uses custom fallback compressor when provided', async () => {
    const customFallback = {
      name: 'custom-fallback',
      compress: (input: CompressInput) => ({
        text: `custom:${input.anchorId}`,
        compressed: true,
        originalLines: 40,
        keptLines: 1,
      }),
    };
    const ext = createExternalCompressor(['definitely-missing-bin'], {
      fallback: customFallback,
    });
    const res = await ext.compress(sampleInput);

    expect(res.text).toBe('custom:call-ext-1');
  });

  it('falls back cleanly when spawn throws synchronously (empty or NUL-byte command)', async () => {
    const fallbackRes = await createDefaultCompressor().compress(sampleInput);

    for (const badCommand of [[''], ['bad\0cmd']]) {
      const ext = createExternalCompressor(badCommand);
      const res = await ext.compress(sampleInput);
      expect(res).toEqual(fallbackRes);
    }
  });
});
