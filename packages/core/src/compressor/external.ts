import { spawn } from 'node:child_process';
import type { CompressInput, CompressResult, OutputCompressor } from '../types.js';
import { countLines, createDefaultCompressor } from './default.js';

export interface ExternalCompressorOptions {
  fallback?: OutputCompressor;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 3000;

/**
 * Creates an external process-backed OutputCompressor that passes JSON input
 * over stdin and falls back cleanly on spawn error, timeout, or non-zero exit.
 */
export function createExternalCompressor(
  command: string[],
  opts: ExternalCompressorOptions = {},
): OutputCompressor {
  const fallback = opts.fallback ?? createDefaultCompressor();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    name: 'external',
    async compress(input: CompressInput): Promise<CompressResult> {
      if (command.length === 0) {
        return fallback.compress(input);
      }

      const [bin, ...args] = command;
      const originalLines = countLines(input.output);

      const externalText = await new Promise<string | null>((resolve) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (value: string | null) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          resolve(value);
        };

        let child;
        try {
          child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'] });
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
            child.stdin.destroy();
            child.stdout.destroy();
            child.unref();
          } catch {
            // Ignore cleanup errors on already-closed child handles
          }
          finish(null);
        }, timeoutMs);

        child.stdout.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });

        child.on('error', () => {
          finish(null);
        });

        child.on('close', (code) => {
          if (code === 0) {
            const stdout = Buffer.concat(chunks).toString('utf8').trimEnd();
            finish(stdout.length > 0 ? stdout : null);
          } else {
            finish(null);
          }
        });

        child.stdin.on('error', () => {
          // Ignore EPIPE if child closes stdin early
        });

        const payload = JSON.stringify({
          tool: input.tool,
          toolRaw: input.toolRaw,
          shell: input.shell,
          input: input.input,
          status: input.status,
          output: input.output,
          anchorId: input.anchorId,
        });
        child.stdin.end(payload);
      });

      if (externalText !== null) {
        return {
          text: externalText,
          compressed: true,
          originalLines,
          keptLines: countLines(externalText),
          engine: 'external',
        };
      }

      return fallback.compress(input);
    },
  };
}
