import { readFile } from 'node:fs/promises';
import zlib from 'node:zlib';

export interface JsonlRecord {
  lineNo: number;
  value: Record<string, unknown>;
}

export interface SafeJsonlResult {
  lines: JsonlRecord[];
  malformedCount: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses UTF-8 JSONL text line by line, skipping blank lines and counting
 * malformed JSON or non-object lines without throwing.
 */
export function parseJsonlText(raw: string): SafeJsonlResult {
  const rawLines = raw.split(/\r?\n/);
  const lines: JsonlRecord[] = [];
  let malformedCount = 0;

  for (let i = 0; i < rawLines.length; i++) {
    let text = rawLines[i];
    if (i === 0 && text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      continue;
    }

    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) {
        malformedCount++;
        continue;
      }
      lines.push({ lineNo: i + 1, value: parsed });
    } catch {
      malformedCount++;
    }
  }

  return { lines, malformedCount };
}

/**
 * Reads a UTF-8 JSONL file line by line, skipping blank lines and counting
 * malformed JSON or non-object lines without throwing.
 */
export async function readJsonlSafe(filePath: string): Promise<SafeJsonlResult> {
  const raw = await readFile(filePath, 'utf8');
  return parseJsonlText(raw);
}

/**
 * Reads either a plain UTF-8 `.jsonl` file or a zstd-compressed `.jsonl.zst` / `.jsonl.zstd` file.
 * Returns `malformedCount: 1` gracefully if zstd decompression fails or is unavailable.
 */
export async function readJsonlOrZstSafe(filePath: string): Promise<SafeJsonlResult> {
  const lower = filePath.toLowerCase();
  if (!lower.endsWith('.zst') && !lower.endsWith('.zstd')) {
    return readJsonlSafe(filePath);
  }

  try {
    const compressed = await readFile(filePath);
    const decompress = (zlib as unknown as { zstdDecompressSync?: (buf: Buffer) => Buffer })
      .zstdDecompressSync;
    if (typeof decompress !== 'function') {
      return { lines: [], malformedCount: 1 };
    }
    const raw = decompress(compressed).toString('utf8');
    return parseJsonlText(raw);
  } catch {
    return { lines: [], malformedCount: 1 };
  }
}
