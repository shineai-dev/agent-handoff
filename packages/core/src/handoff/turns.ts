import { createHash } from 'node:crypto';
import stripAnsi from 'strip-ansi';
import type { Item, NormalizedSession } from '../types.js';
import {
  extractExportDirHints,
  parseHandoffStamps,
  stripHandoffStamps,
  type ParsedHandoffStamp,
} from './stamp.js';

export interface TurnFingerprint {
  turnIndex: number;
  anchorId: string;
  userPreview: string;
  userHash: string;
  dialogHash: string;
  execHash: string;
  inMainChain: boolean;
  mainChainStartIndex?: number;
  mainChainEndIndex?: number;
  stamps: ParsedHandoffStamp[];
  exportDirHints: string[];
}

interface TimelineEntry {
  item: Item;
  inMainChain: boolean;
  mainChainIndex?: number;
}

function sha16(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16);
}

function normalizeForHash(raw: string): string {
  const withoutAnsi = stripAnsi(raw);
  const withoutStamps = stripHandoffStamps(withoutAnsi);
  return withoutStamps.replace(/\s+/g, ' ').trim().toLowerCase();
}

function buildUserPreview(raw: string, maxChars = 80): string {
  const withoutAnsi = stripAnsi(raw);
  const withoutStamps = stripHandoffStamps(withoutAnsi);
  const singleLine = withoutStamps.replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  if (singleLine.length <= maxChars) return singleLine;

  const chars = Array.from(singleLine);
  let cut = Math.min(chars.length, maxChars - 1);
  let prefix = chars.slice(0, cut).join('').trimEnd();
  while (prefix.length + 1 > maxChars && cut > 0) {
    cut--;
    prefix = chars.slice(0, cut).join('').trimEnd();
  }
  return `${prefix}…`;
}

function resolveFinalAssistantText(turnItems: TimelineEntry[]): string {
  let idx = turnItems.length - 1;
  while (idx >= 1 && turnItems[idx].item.kind === 'notice') {
    idx--;
  }
  if (idx >= 1 && turnItems[idx].item.kind === 'assistant') {
    const raw = turnItems[idx].item.text;
    if (raw.trim().length > 0) {
      return normalizeForHash(raw);
    }
  }
  return '';
}

function buildToolSignature(turnItems: TimelineEntry[]): string {
  const parts: string[] = [];
  for (const entry of turnItems) {
    if (entry.item.kind !== 'call') continue;
    const tool = entry.item.tool ?? 'other';
    const detail = (entry.item.shell ?? entry.item.toolRaw ?? '').trim().slice(0, 60);
    parts.push(`${tool}:${detail}`);
  }
  return parts.join('|');
}

function collectChronologicalTimeline(session: NormalizedSession): TimelineEntry[] {
  const mainChainIds = new Set(session.mainChain.map((item) => item.id));
  const seenPreIds = new Set<string>();
  const timeline: TimelineEntry[] = [];

  for (const seg of session.preCompactionHistory) {
    for (const item of seg.items) {
      if (item.kind === 'compact') continue;
      if (mainChainIds.has(item.id) || seenPreIds.has(item.id)) continue;
      seenPreIds.add(item.id);
      timeline.push({ item, inMainChain: false });
    }
  }

  for (let i = 0; i < session.mainChain.length; i++) {
    timeline.push({
      item: session.mainChain[i],
      inMainChain: true,
      mainChainIndex: i,
    });
  }

  return timeline;
}

/**
 * Extracts chronological 1-based turn fingerprints across `preCompactionHistory`
 * and `mainChain`, following the standard turn segmentation rule.
 */
export function extractSessionTurns(session: NormalizedSession): TurnFingerprint[] {
  const timeline = collectChronologicalTimeline(session);
  const turns: TurnFingerprint[] = [];
  let i = 0;

  while (i < timeline.length) {
    const startEntry = timeline[i];
    if (startEntry.item.kind !== 'user') {
      i++;
      continue;
    }

    const turnEntries: TimelineEntry[] = [startEntry];
    i++;
    while (
      i < timeline.length &&
      timeline[i].item.kind !== 'user' &&
      timeline[i].item.kind !== 'compact'
    ) {
      turnEntries.push(timeline[i]);
      i++;
    }

    const turnIndex = turns.length + 1;
    const userItem = startEntry.item;
    const normUser = normalizeForHash(userItem.text);
    const normAssistant = resolveFinalAssistantText(turnEntries);
    const toolSig = buildToolSignature(turnEntries);

    const userHash = sha16(normUser);
    const dialogHash = sha16(`${normUser}\n---\n${normAssistant}`);
    const execHash = sha16(`${normUser}\n---\n${toolSig}\n---\n${normAssistant}`);

    const stamps: ParsedHandoffStamp[] = [];
    const seenHintDirs = new Set<string>();
    const exportDirHints: string[] = [];

    for (const entry of turnEntries) {
      const text = entry.item.text;
      if (!text) continue;
      for (const stamp of parseHandoffStamps(text)) {
        stamps.push(stamp);
      }
      for (const hint of extractExportDirHints(text)) {
        if (!seenHintDirs.has(hint)) {
          seenHintDirs.add(hint);
          exportDirHints.push(hint);
        }
      }
    }

    const lastEntry = turnEntries[turnEntries.length - 1];
    const inMainChain = startEntry.inMainChain;
    const mainChainStartIndex = inMainChain ? startEntry.mainChainIndex : undefined;
    const mainChainEndIndex =
      inMainChain && lastEntry.mainChainIndex !== undefined
        ? lastEntry.mainChainIndex + 1
        : undefined;

    turns.push({
      turnIndex,
      anchorId: userItem.anchorId || `turn-${turnIndex}`,
      userPreview: buildUserPreview(userItem.text),
      userHash,
      dialogHash,
      execHash,
      inMainChain,
      ...(mainChainStartIndex !== undefined ? { mainChainStartIndex } : {}),
      ...(mainChainEndIndex !== undefined ? { mainChainEndIndex } : {}),
      stamps,
      exportDirHints,
    });
  }

  return turns;
}
