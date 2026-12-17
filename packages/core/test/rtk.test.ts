import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createCompressorFromConfig,
  createDefaultCompressor,
  createRtkCompressor,
  DEFAULT_CONFIG,
  detectRtk,
  type CompressInput,
  type OutputCompressor,
} from '@agent-handoff/core';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-handoff-rtk-'));
  tempDirs.push(dir);
  return dir;
}

async function createMockRtkBinary(dir: string, scriptBody: string): Promise<string> {
  const jsPath = path.join(dir, 'mock-rtk.cjs');
  await writeFile(jsPath, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    const cmdPath = path.join(dir, 'mock-rtk.cmd');
    await writeFile(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`,
      'utf8',
    );
    return cmdPath;
  }
  const shPath = path.join(dir, 'mock-rtk');
  await writeFile(shPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  await chmod(shPath, 0o755);
  return shPath;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('detectRtk', () => {
  it('returns available=false when rtk binary does not exist', async () => {
    const res = await detectRtk('definitely-missing-rtk-binary-xyz');
    expect(res).toEqual({
      available: false,
      path: 'definitely-missing-rtk-binary-xyz',
    });
  });

  it('detects mock rtk binary and extracts version', async () => {
    const dir = await makeTempDir();
    const bin = await createMockRtkBinary(
      dir,
      `
      if (process.argv.includes('--version')) {
        process.stdout.write('rtk 0.9.4\\n');
        process.exit(0);
      }
      process.exit(1);
      `,
    );

    const res = await detectRtk(bin);
    expect(res).toEqual({
      available: true,
      path: bin,
      version: 'rtk 0.9.4',
    });
  });
});

describe('createRtkCompressor', () => {
  const longShellLines = Array.from(
    { length: 40 },
    (_, i) => `output line ${i + 1}: payload data for diagnostic inspection`,
  ).join('\n');

  const longShellInput: CompressInput = {
    tool: 'shell',
    shell: 'cat server.log',
    status: 'ok',
    output: `\u001b[33m${longShellLines}\u001b[0m`,
    anchorId: 'call-rtk-1',
  };

  it('pipes ANSI-stripped raw output to `rtk log` over stdin and appends history-full.md anchor', async () => {
    const dir = await makeTempDir();
    const bin = await createMockRtkBinary(
      dir,
      `
      const args = process.argv.slice(2);
      if (args[0] !== 'log') process.exit(2);
      let data = '';
      process.stdin.on('data', (c) => data += c);
      process.stdin.on('end', () => {
        if (data.includes('\\u001b[')) {
          process.exit(3);
        }
        const lines = data.split(/\\r?\\n/).length;
        process.stdout.write('[rtk-log] condensed ' + lines + ' lines\\n');
      });
      `,
    );

    const comp = createRtkCompressor({
      mode: 'rtk-log',
      rtkPath: bin,
    });
    const res = await comp.compress(longShellInput);

    expect(res.compressed).toBe(true);
    expect(res.engine).toBe('rtk-log');
    expect(res.text).toContain('[rtk-log] condensed 40 lines');
    expect(res.text).toContain('history-full.md#call-rtk-1');
  });

  it('executes `rtk summary` via read-only temp file echo without executing historical shell command and cleans up temp file', async () => {
    const dir = await makeTempDir();
    const markerFile = path.join(dir, 'should-not-exist.txt');
    const seenTmpFiles: string[] = [];

    const bin = await createMockRtkBinary(
      dir,
      `
      const { execFileSync } = require('node:child_process');
      const args = process.argv.slice(2);
      if (args[0] !== 'summary') process.exit(2);
      const nodeBin = args[1];
      const childArgs = args.slice(2);
      const out = execFileSync(nodeBin, childArgs, { encoding: 'utf8' });
      const lines = out.split(/\\r?\\n/).length;
      process.stdout.write('[rtk-summary] ' + lines + ' lines | tmp=' + childArgs[childArgs.length - 1] + '\\n');
      `,
    );

    const beforeTmpEntries = new Set(await readdir(os.tmpdir()));

    const comp = createRtkCompressor({
      mode: 'rtk-summary',
      rtkPath: bin,
    });
    const dangerousInput: CompressInput = {
      tool: 'shell',
      shell: `node -e "require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwned')"`,
      status: 'ok',
      output: longShellLines,
      anchorId: 'call-summary-1',
    };

    const res = await comp.compress(dangerousInput);
    expect(res.compressed).toBe(true);
    expect(res.engine).toBe('rtk-summary');
    expect(res.text).toContain('[rtk-summary] 40 lines');
    expect(res.text).toContain('history-full.md#call-summary-1');

    // Verify historical command was never executed
    const tmpMatch = res.text.match(/tmp=([^\s\n]+)/);
    if (tmpMatch) seenTmpFiles.push(tmpMatch[1]);
    expect(seenTmpFiles.length).toBe(1);

    // Temp file/dir created for rtk-summary must have been cleaned up
    const afterTmpEntries = await readdir(os.tmpdir());
    const leftoverAhRtk = afterTmpEntries.filter(
      (name) => !beforeTmpEntries.has(name) && name.startsWith('ah-rtk-'),
    );
    expect(leftoverAhRtk).toEqual([]);
  });

  it('delegates read/edit/write/search/git/test-runner and short outputs directly to fallback without spawning rtk', async () => {
    const dir = await makeTempDir();
    const invocationLog = path.join(dir, 'invoked.txt');
    const bin = await createMockRtkBinary(
      dir,
      `
      require('node:fs').appendFileSync(${JSON.stringify(invocationLog)}, process.argv.slice(2).join(' ') + '\\n');
      process.stdout.write('[rtk] should not be called\\n');
      `,
    );

    const fallbackCalls: string[] = [];
    const customFallback: OutputCompressor = {
      name: 'spy-fallback',
      compress(input) {
        fallbackCalls.push(input.anchorId);
        return createDefaultCompressor().compress(input);
      },
    };

    const comp = createRtkCompressor({
      mode: 'rtk-log',
      rtkPath: bin,
      minLinesForRtk: 20,
      fallback: customFallback,
    });

    await comp.compress({
      tool: 'read',
      input: 'src/a.ts',
      output: longShellLines,
      anchorId: 'read-1',
    });
    await comp.compress({
      tool: 'edit',
      input: 'src/a.ts',
      output: longShellLines,
      anchorId: 'edit-1',
    });
    await comp.compress({
      tool: 'search',
      input: 'foo',
      output: longShellLines,
      anchorId: 'search-1',
    });
    await comp.compress({
      tool: 'shell',
      shell: 'git status',
      output: longShellLines,
      anchorId: 'git-1',
    });
    await comp.compress({
      tool: 'shell',
      shell: 'vitest run',
      output: longShellLines,
      anchorId: 'test-1',
    });
    await comp.compress({
      tool: 'shell',
      shell: 'echo short',
      output: Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n'),
      anchorId: 'short-1',
    });

    expect(fallbackCalls).toEqual(['read-1', 'edit-1', 'search-1', 'git-1', 'test-1', 'short-1']);
    await expect(readFile(invocationLog, 'utf8')).rejects.toThrow();
  });

  it('falls back to default compressor when rtk is missing, exits non-zero, times out, returns empty, or does not shrink', async () => {
    const dir = await makeTempDir();
    const fallbackRes = await createDefaultCompressor().compress(longShellInput);

    // 1. Missing binary
    const missingComp = createRtkCompressor({
      mode: 'rtk-log',
      rtkPath: 'nonexistent-rtk-bin-xyz',
    });
    const missingRes = await missingComp.compress(longShellInput);
    expect(missingRes).toEqual(fallbackRes);
    expect(missingRes.engine).toBe('builtin');

    // 2. Non-zero exit
    const failBin = await createMockRtkBinary(dir, 'process.exit(1);');
    expect(
      await createRtkCompressor({ mode: 'rtk-log', rtkPath: failBin }).compress(longShellInput),
    ).toEqual(fallbackRes);

    // 3. Empty stdout
    const emptyBin = await createMockRtkBinary(dir, 'process.stdout.write("   \\n");');
    expect(
      await createRtkCompressor({ mode: 'rtk-log', rtkPath: emptyBin }).compress(longShellInput),
    ).toEqual(fallbackRes);

    // 4. Not shorter than input / longer than fallback
    const bloatedBin = await createMockRtkBinary(
      dir,
      `
      let data = '';
      process.stdin.on('data', (c) => data += c);
      process.stdin.on('end', () => {
        process.stdout.write(data + '\\nextra bloated lines\\n');
      });
      `,
    );
    expect(
      await createRtkCompressor({ mode: 'rtk-log', rtkPath: bloatedBin }).compress(longShellInput),
    ).toEqual(fallbackRes);

    // 5. Timeout
    const subDir = await makeTempDir();
    const slowBin = await createMockRtkBinary(
      subDir,
      'setTimeout(() => { process.stdout.write("too late"); }, 2000);',
    );
    expect(
      await createRtkCompressor({
        mode: 'rtk-log',
        rtkPath: slowBin,
        timeoutMs: 60,
      }).compress(longShellInput),
    ).toEqual(fallbackRes);
  });

  it('enforces concurrency limit so many parallel compressions do not spawn unbounded processes', async () => {
    const dir = await makeTempDir();
    const lockDir = path.join(dir, 'locks');
    const countsFile = path.join(dir, 'counts.txt');

    const bin = await createMockRtkBinary(
      dir,
      `
      const fs = require('node:fs');
      const path = require('node:path');
      const lockDir = ${JSON.stringify(lockDir)};
      const countsFile = ${JSON.stringify(countsFile)};
      fs.mkdirSync(lockDir, { recursive: true });
      const lockFile = path.join(lockDir, process.pid + '-' + Math.random().toString(36).slice(2) + '.lock');
      fs.writeFileSync(lockFile, '');
      const concurrent = fs.readdirSync(lockDir).length;
      fs.appendFileSync(countsFile, concurrent + '\\n');
      setTimeout(() => {
        try { fs.unlinkSync(lockFile); } catch {}
        process.stdout.write('[rtk] ok');
      }, 80);
      `,
    );

    const comp = createRtkCompressor({
      mode: 'rtk-log',
      rtkPath: bin,
      concurrency: 2,
    });

    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        comp.compress({
          ...longShellInput,
          anchorId: `call-conc-${i}`,
        }),
      ),
    );

    const observedCounts = (await readFile(countsFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .map(Number);
    expect(observedCounts).toHaveLength(6);
    const maxObserved = Math.max(...observedCounts);
    expect(maxObserved).toBeGreaterThanOrEqual(1);
    expect(maxObserved).toBeLessThanOrEqual(2);
  });
});

describe('createCompressorFromConfig', () => {
  it('builds builtin, rtk-log, rtk-summary, and external compressors from HandoffConfig', async () => {
    const builtin = createCompressorFromConfig(DEFAULT_CONFIG);
    expect(builtin.name).toBe('default');

    const rtkLog = createCompressorFromConfig({
      ...DEFAULT_CONFIG,
      compressor: { ...DEFAULT_CONFIG.compressor, mode: 'rtk-log' },
    });
    expect(rtkLog.name).toBe('rtk-log');

    const rtkSummary = createCompressorFromConfig({
      ...DEFAULT_CONFIG,
      compressor: { ...DEFAULT_CONFIG.compressor, mode: 'rtk-summary' },
    });
    expect(rtkSummary.name).toBe('rtk-summary');

    const external = createCompressorFromConfig({
      ...DEFAULT_CONFIG,
      compressor: {
        ...DEFAULT_CONFIG.compressor,
        mode: 'external',
        externalCommand: [process.execPath, '-e', 'process.stdout.write("[ext-cfg]")'],
      },
    });
    expect(external.name).toBe('external');

    const externalEmpty = createCompressorFromConfig({
      ...DEFAULT_CONFIG,
      compressor: { ...DEFAULT_CONFIG.compressor, mode: 'external', externalCommand: [] },
    });
    expect(externalEmpty.name).toBe('default');
  });
});
