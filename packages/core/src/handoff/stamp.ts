import { randomBytes } from 'node:crypto';

export interface ParsedHandoffStamp {
  handoffId: string;
  sourceAgent?: string;
  sourceSessionId?: string;
  turns?: { start: number; end: number };
  parentHandoffId?: string;
  raw: string;
}

const STAMP_RE = /\[agent-handoff:(hf_[a-zA-Z0-9_-]+)(?:\|([^\]]*))?\]/g;
const TURNS_RE = /^(\d+)\.\.(\d+)$/;

/**
 * Generates a unique handoff identifier formatted as `hf_YYYYMMDD_<8-char-hex>`.
 */
export function generateHandoffId(now: Date = new Date()): string {
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, '');
  const hex = randomBytes(4).toString('hex');
  return `hf_${ymd}_${hex}`;
}

/**
 * Formats a self-describing single-line handoff stamp for prompt embedding.
 */
export function formatHandoffStamp(params: {
  handoffId: string;
  sourceAgent: string;
  sourceSessionId: string;
  startTurn: number;
  endTurn: number;
  parentHandoffId?: string;
}): string {
  const parentPart = params.parentHandoffId ? `|parent=${params.parentHandoffId}` : '';
  return `[agent-handoff:${params.handoffId}|src=${params.sourceAgent}:${params.sourceSessionId}|turns=${params.startTurn}..${params.endTurn}${parentPart}]`;
}

/**
 * Extracts all `[agent-handoff:hf_...]` stamps (both full self-describing and minimal).
 */
export function parseHandoffStamps(text: string): ParsedHandoffStamp[] {
  if (!text) return [];
  const stamps: ParsedHandoffStamp[] = [];
  STAMP_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = STAMP_RE.exec(text)) !== null) {
    const raw = match[0];
    const handoffId = match[1];
    const metaRaw = match[2];

    const stamp: ParsedHandoffStamp = {
      handoffId,
      raw,
    };

    if (metaRaw) {
      for (const field of metaRaw.split('|')) {
        const eqIdx = field.indexOf('=');
        if (eqIdx === -1) continue;
        const key = field.slice(0, eqIdx).trim();
        const value = field.slice(eqIdx + 1).trim();
        if (!value) continue;

        if (key === 'src') {
          const colonIdx = value.indexOf(':');
          if (colonIdx > 0 && colonIdx < value.length - 1) {
            stamp.sourceAgent = value.slice(0, colonIdx);
            stamp.sourceSessionId = value.slice(colonIdx + 1);
          }
        } else if (key === 'turns') {
          const tMatch = TURNS_RE.exec(value);
          if (tMatch) {
            stamp.turns = {
              start: Number(tMatch[1]),
              end: Number(tMatch[2]),
            };
          }
        } else if (key === 'parent') {
          stamp.parentHandoffId = value;
        }
      }
    }

    stamps.push(stamp);
  }

  return stamps;
}

/**
 * Strips `[agent-handoff:...]` tags cleanly before text normalization or hashing.
 */
export function stripHandoffStamps(text: string): string {
  if (!text) return '';
  STAMP_RE.lastIndex = 0;
  return text
    .replace(STAMP_RE, '')
    .replace(/[^\S\r\n]{2,}/g, ' ')
    .replace(/[ \t]+(\r?\n)/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const WIN_DRIVE_PATH_RE = /[a-zA-Z]:[\\/][^\s"'`<>|*?\]\)]+?[\\/]main\.md/gi;
const WIN_QUOTED_PATH_RE = /(?:["'`(])([a-zA-Z]:[\\/][^"'`\r\n<>|*?\]\)]+?[\\/]main\.md)(?=[)"'`])/gi;
const UNC_PATH_RE = /(?:^|[\s"'`(\[：])(\\\\[^\s"'`<>|*?\]\)]+?[\\/]main\.md)/gi;
const POSIX_PATH_RE = /(?:^|[\s"'`(\[：])(\/[^\s"'`<>|*?\]\)]+?\/main\.md)/gi;
const POSIX_QUOTED_PATH_RE = /(?:["'`(])(\/[^"'`\r\n<>|*?\]\)]+?\/main\.md)(?=[)"'`])/gi;

/**
 * Extracts candidate local export directory paths pointing to `main.md`,
 * stripping the trailing `main.md` filename for stateless Tier-2 recovery.
 */
export function extractExportDirHints(text: string): string[] {
  if (!text) return [];
  const matches: Array<{ index: number; dir: string }> = [];

  const scan = (re: RegExp, groupIdx: number): void => {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const candidate = match[groupIdx];
      if (!candidate) continue;
      const dir = candidate.replace(/[\\/]main\.md$/i, '').trim();
      if (dir.length > 0) {
        matches.push({ index: match.index, dir });
      }
    }
  };

  scan(WIN_QUOTED_PATH_RE, 1);
  scan(WIN_DRIVE_PATH_RE, 0);
  scan(UNC_PATH_RE, 1);
  scan(POSIX_QUOTED_PATH_RE, 1);
  scan(POSIX_PATH_RE, 1);

  matches.sort((a, b) => a.index - b.index);

  const seen = new Set<string>();
  const result: string[] = [];
  for (const m of matches) {
    if (!seen.has(m.dir)) {
      seen.add(m.dir);
      result.push(m.dir);
    }
  }
  return result;
}
