import { spawn, type ChildProcess, type StdioOptions } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import stripAnsi from 'strip-ansi';
import type { CompressInput, CompressResult, OutputCompressor } from '../types.js';
import {
  countLines,
  createDefaultCompressor,
  isStructuredShellCommand,
} from './default.js';

export interface RtkDetectionResult {
  available: boolean;
  path: string;
  version?: string;
}

export interface RtkCompressorOptions {
  mode: 'rtk-log' | 'rtk-summary';
  rtkPath?: string;
  minLinesForRtk?: number;
  timeoutMs?: number;
  concurrency?: number;
  fallback?: OutputCompressor;
}

const DEFAULT_RTK_PATH = 'rtk';
const DEFAULT_DETECT_TIMEOUT_MS = 2000;
const DEFAULT_MIN_LINES_FOR_RTK = 20;
const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_CONCURRENCY = 6;

const NODE_READ_FILE_EXPR = "process.stdout.write(require('fs').readFileSync(process.argv[1]))";

function quoteCmdArg(arg: string): string {
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function spawnRtkProcess(
  bin: string,
  args: string[],
  stdio: StdioOptions,
): ChildProcess {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
    const commandLine = [bin, ...args].map(quoteCmdArg).join(' ');
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${commandLine}"`], {
      stdio,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(bin, args, { stdio, windowsHide: true });
}

function runProcessCollectStdout(
  bin: string,
  args: string[],
  timeoutMs: number,
  stdinText?: string,
): Promise<{ code: number | null; stdout: string } | null> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (value: { code: number | null; stdout: string } | null) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve(value);
    };

    let child: ChildProcess;
    try {
      child = spawnRtkProcess(
        bin,
        args,
        stdinText !== undefined ? ['pipe', 'pipe', 'ignore'] : ['ignore', 'pipe', 'ignore'],
      );
    } catch {
      finish(null);
      return;
    }

    const chunks: Buffer[] = [];
    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill errors if process already exited
      }
      try {
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.unref();
      } catch {
        // Ignore cleanup errors on already-closed handles
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });

    child.on('error', () => {
      finish(null);
    });

    child.on('close', (code) => {
      finish({
        code,
        stdout: Buffer.concat(chunks).toString('utf8'),
      });
    });

    if (stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE if child closes stdin early
      });
      child.stdin.end(stdinText);
    }
  });
}

function createSemaphore(limit: number): <T>(fn: () => Promise<T>) => Promise<T> {
  const max = Math.max(1, Math.floor(limit));
  let active = 0;
  const queue: (() => void)[] = [];

  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      const next = queue.shift();
      if (next) {
        next();
      }
    }
  };
}

/**
 * Probes whether an `rtk` binary is available by running `<rtkPath> --version`
 * with a short timeout. Never throws.
 */
export async function detectRtk(rtkPath?: string): Promise<RtkDetectionResult> {
  const resolvedPath = rtkPath?.trim() || DEFAULT_RTK_PATH;
  const res = await runProcessCollectStdout(
    resolvedPath,
    ['--version'],
    DEFAULT_DETECT_TIMEOUT_MS,
  );

  if (!res || res.code !== 0) {
    return { available: false, path: resolvedPath };
  }

  const versionLine = res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);

  return versionLine
    ? { available: true, path: resolvedPath, version: versionLine }
    : { available: true, path: resolvedPath };
}

async function runRtkLog(
  rtkPath: string,
  strippedOutput: string,
  timeoutMs: number,
): Promise<string | null> {
  const res = await runProcessCollectStdout(rtkPath, ['log'], timeoutMs, strippedOutput);
  if (!res || res.code !== 0) {
    return null;
  }
  const trimmed = res.stdout.trimEnd();
  return trimmed.trim().length > 0 ? trimmed : null;
}

async function runRtkSummary(
  rtkPath: string,
  strippedOutput: string,
  timeoutMs: number,
): Promise<string | null> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ah-rtk-'));
  const tmpFile = path.join(tmpDir, 'output.txt');

  try {
    await writeFile(tmpFile, strippedOutput, { encoding: 'utf8', mode: 0o600 });
    const res = await runProcessCollectStdout(
      rtkPath,
      ['summary', process.execPath, '-e', NODE_READ_FILE_EXPR, tmpFile],
      timeoutMs,
    );
    if (!res || res.code !== 0) {
      return null;
    }
    const trimmed = res.stdout.trimEnd();
    return trimmed.trim().length > 0 ? trimmed : null;
  } catch {
    return null;
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Creates an `rtk` binary-backed OutputCompressor (`rtk-log` or `rtk-summary`)
 * with concurrency limiting, structured-tool delegation, and automatic fallback.
 */
export function createRtkCompressor(opts: RtkCompressorOptions): OutputCompressor {
  const rtkPath = opts.rtkPath?.trim() || DEFAULT_RTK_PATH;
  const minLinesForRtk = Math.max(1, opts.minLinesForRtk ?? DEFAULT_MIN_LINES_FOR_RTK);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fallback = opts.fallback ?? createDefaultCompressor();
  const withLimit = createSemaphore(opts.concurrency ?? DEFAULT_CONCURRENCY);

  return {
    name: opts.mode,
    async compress(input: CompressInput): Promise<CompressResult> {
      const originalLines = countLines(input.output);

      if (input.tool !== 'shell' || originalLines < minLinesForRtk) {
        return fallback.compress(input);
      }

      const cmd = (input.shell ?? input.input ?? '').trim();
      if (isStructuredShellCommand(cmd)) {
        return fallback.compress(input);
      }

      const stripped = stripAnsi(input.output);
      const rtkText = await withLimit(() =>
        opts.mode === 'rtk-log'
          ? runRtkLog(rtkPath, stripped, timeoutMs)
          : runRtkSummary(rtkPath, stripped, timeoutMs),
      );

      if (rtkText === null || rtkText.length >= stripped.length) {
        return fallback.compress(input);
      }

      const anchorMarker = `history-full.md#${input.anchorId}`;
      const candidateText = rtkText.includes(anchorMarker)
        ? rtkText
        : `${rtkText}\n... (see ${anchorMarker})`;

      if (candidateText.length >= input.output.length) {
        return fallback.compress(input);
      }

      const fallbackResult = await fallback.compress(input);
      if (fallbackResult.compressed && candidateText.length > fallbackResult.text.length) {
        return fallbackResult;
      }

      return {
        text: candidateText,
        compressed: true,
        originalLines,
        keptLines: countLines(candidateText),
        engine: opts.mode,
      };
    },
  };
}
