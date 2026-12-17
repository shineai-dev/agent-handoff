import { codeFence } from '../compressor/markdown.js';
import { classifyTool } from '../pipeline/normalize.js';
import type { Item, NormalizedSession } from '../types.js';
import { formatImageLinks, normalizeAnchor, resolveChainAnchors } from './verify.js';

export interface HistoryFullRefPreview {
  ref: string;
  startLine: number;
  endLine: number;
  preview: string;
}

export interface HistoryFullTouchedFile {
  path: string;
  refs: string[];
}

export interface HistoryFullSegmentRange {
  refRange: string;
  startLine: number;
  endLine: number;
  userRefs: HistoryFullRefPreview[];
  touchedFiles: HistoryFullTouchedFile[];
  tailAssistantRefs: HistoryFullRefPreview[];
}

export interface HistoryFullItemRange {
  ref: string;
  startLine: number;
  endLine: number;
}

export interface HistoryFullIndex {
  segmentRanges: Map<string, HistoryFullSegmentRange>;
  itemRanges: Map<string, HistoryFullItemRange>;
}

const PATCH_FILE_RE = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/gm;
const PATCH_MOVE_RE = /^\*\*\* Move to:\s*(.+)$/gm;
const PATH_KEYS = [
  'file_path',
  'filePath',
  'TargetFile',
  'target_file',
  'targetFile',
  'Path',
  'path',
  'file',
  'filename',
  'absolute_path',
  'AbsolutePath',
] as const;

function formatRefId(seq: number): string {
  return `R${String(seq).padStart(3, '0')}`;
}

function buildRefPreview(raw: string, maxChars = 80): string {
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return '_(empty)_';
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, maxChars).join('').trimEnd()}…`;
}

function extractTouchedPaths(item: Item): string[] {
  if (item.kind !== 'call') return [];
  const tool = item.tool ?? classifyTool(item.toolRaw);
  if (tool !== 'edit' && tool !== 'write') return [];

  const rawInput = (item.input ?? '').trim();
  if (!rawInput) return [];

  if (rawInput.includes('*** ')) {
    const found: string[] = [];
    for (const re of [PATCH_FILE_RE, PATCH_MOVE_RE]) {
      re.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = re.exec(rawInput)) !== null) {
        const p = match[1]?.trim();
        if (p && !found.includes(p)) {
          found.push(p);
        }
      }
    }
    if (found.length > 0) return found;
  }

  if (rawInput.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(rawInput);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        for (const key of PATH_KEYS) {
          const val = obj[key];
          if (typeof val === 'string' && val.trim().length > 0) {
            return [val.trim()];
          }
        }
      }
    } catch {
      // Not JSON; fall through to plain path check
    }
  }

  if (
    !rawInput.includes('\n') &&
    !rawInput.startsWith('{') &&
    !rawInput.startsWith('[') &&
    rawInput.length <= 300
  ) {
    return [rawInput];
  }

  return [];
}

function formatItemLabel(item: Item): string {
  switch (item.kind) {
    case 'user':
      return '👤 User';
    case 'assistant':
      return '🤖 Assistant';
    case 'call': {
      const toolNorm = item.tool ?? 'other';
      return item.toolRaw ? `🔧 [${toolNorm}] ${item.toolRaw}` : `🔧 [${toolNorm}]`;
    }
    case 'result':
      return '📤 Result';
    case 'notice':
      return 'ℹ️ Notice';
    case 'compact':
      return '[compact]';
  }
}

function appendLines(allLines: string[], chunks: string[]): { startLine: number; endLine: number } {
  const startLine = allLines.length + 1;
  for (const chunk of chunks) {
    for (const line of chunk.split('\n')) {
      allLines.push(line);
    }
  }
  const endLine = Math.max(startLine, allLines.length);
  return { startLine, endLine };
}

function renderFullItemBody(item: Item, assetFilenames: Map<string, string>): string[] {
  const lines: string[] = [];
  const metaParts = [`kind: ${item.kind}`];
  if (item.time) metaParts.push(`time: ${item.time}`);
  if (item.toolRaw) metaParts.push(`tool: ${item.toolRaw} (${item.tool ?? 'other'})`);
  else if (item.tool) metaParts.push(`tool: ${item.tool}`);
  if (item.status) metaParts.push(`status: ${item.status}`);
  if (item.workdir) metaParts.push(`workdir: ${item.workdir}`);
  lines.push(`- ${metaParts.join(' | ')}`);

  if (item.thinking && item.thinking.trim().length > 0) {
    lines.push('', '**Thinking:**', '', codeFence(item.thinking, 'text'));
  }

  if (item.text.length > 0 && item.kind !== 'call') {
    lines.push('', item.text);
  } else if (item.text.length > 0 && item.kind === 'call' && item.text !== item.input && item.text !== item.shell) {
    lines.push('', item.text);
  }

  const imageLines = formatImageLinks(item.images, assetFilenames);
  if (imageLines.length > 0) {
    lines.push('', ...imageLines);
  }

  if (item.shell !== undefined && item.shell.length > 0) {
    lines.push('', '**Command:**', '', codeFence(item.shell, 'sh'));
  }

  if (item.input !== undefined && item.input.length > 0) {
    lines.push('', '**Input:**', '', codeFence(item.input));
  }

  if (item.kind === 'call' && item.status === 'pending') {
    lines.push('', '> ⚠️ **未完成**：这个调用没有记录到结果（会话在此中断，或仍在运行）。不要假设它成功或失败。');
  } else if (item.kind === 'call' && item.status === 'interrupted') {
    lines.push('', '> ⏹ **已中断（未返回结果）**：该调用当时未记录返回结果，但后续对话已继续推进。');
  } else if (item.result !== undefined) {
    lines.push(
      '',
      '**Output:**',
      '',
      item.result.length > 0 ? codeFence(item.result) : '_(empty output)_',
    );
  }

  if (item.kind === 'compact' && item.compactSummary) {
    lines.push('', `**Compact Summary:** ${item.compactSummary}`);
  }

  return lines;
}

/**
 * Renders `history-full.md` with sequential Ref IDs (`R001`, `R002`, ...) and
 * returns the exact 1-based line-range index for segments and main-chain items.
 */
export function renderHistoryFullWithIndex(
  session: NormalizedSession,
  assetFilenames: Map<string, string> = new Map(),
): { markdown: string; index: HistoryFullIndex } {
  const allLines: string[] = [];
  const segmentRanges = new Map<string, HistoryFullSegmentRange>();
  const segmentIndexByAnchor = new Map<string, number>();
  const segmentSummaryByAnchor = new Map<string, string>();
  const itemRanges = new Map<string, HistoryFullItemRange>();
  let refSeq = 0;

  appendLines(allLines, [
    `# Full Session History — ${session.meta.agent} (${session.meta.sessionId})`,
    '',
    `- **Source Agent:** ${session.meta.agent}`,
    `- **Session ID:** ${session.meta.sessionId}`,
    `- **Working Directory (\`cwd\`):** \`${session.meta.cwd}\``,
  ]);

  appendLines(allLines, ['', '## Pre-Compaction History']);
  if (session.preCompactionHistory.length === 0) {
    appendLines(allLines, ['', '_No pre-compaction history segments._']);
  } else {
    for (const seg of session.preCompactionHistory) {
      const anchor = normalizeAnchor(seg.anchorId, `compact-${seg.index}`);
      segmentIndexByAnchor.set(anchor, seg.index);
      segmentSummaryByAnchor.set(anchor, seg.summary);
      appendLines(allLines, ['', `<a id="${anchor}"></a>`]);
      const segHeaderRange = appendLines(allLines, [
        `## #${anchor}`,
        '',
        `- **Segment:** ${seg.index}${seg.time ? ` | **Time:** ${seg.time}` : ''}`,
        `- **Summary:** ${seg.summary || '_(none)_'}`,
      ]);

      let firstRef: string | undefined;
      let lastRef: string | undefined;
      const userRefs: HistoryFullRefPreview[] = [];
      const assistantRefs: HistoryFullRefPreview[] = [];
      const touchedMap = new Map<string, string[]>();

      for (let i = 0; i < seg.items.length; i++) {
        const item = seg.items[i];
        const ref = formatRefId(++refSeq);
        if (!firstRef) firstRef = ref;
        lastRef = ref;

        allLines.push('');
        if (item.kind === 'compact') {
          const innerAnchor = normalizeAnchor(item.anchorId, `compact-${seg.index - 1}`);
          const timeSuffix = item.time ? ` (${item.time})` : '';
          const innerRange = segmentRanges.get(innerAnchor);
          const innerIndex = segmentIndexByAnchor.get(innerAnchor) ?? Math.max(1, seg.index - 1);
          const innerSummary = (
            item.compactSummary ??
            item.text ??
            segmentSummaryByAnchor.get(innerAnchor) ??
            ''
          ).trim();

          const heading = innerRange
            ? `### [${ref}] ⊘ 【压缩点 #${innerIndex}】 → 嵌套引用历史区间 \`${innerRange.refRange}\`（本文件 \`L${innerRange.startLine}-L${innerRange.endLine}\`）`
            : `### [${ref}] ⊘ 【压缩点 #${innerIndex}】 #${innerAnchor}`;

          const pointerLines = [
            heading,
            `- Prior compaction segment${timeSuffix}: see [#${innerAnchor}](#${innerAnchor})`,
          ];
          if (innerSummary) {
            pointerLines.push(`- **Summary:** ${innerSummary.replace(/\r?\n/g, '\n  ')}`);
          }
          appendLines(allLines, pointerLines);
          continue;
        }

        const itemAnchor = normalizeAnchor(item.anchorId, `pre-${seg.index}-item-${i + 1}`);
        const { startLine, endLine } = appendLines(allLines, [
          `### [${ref}] ${formatItemLabel(item)} #${itemAnchor}`,
          ...renderFullItemBody(item, assetFilenames),
        ]);

        if (item.kind === 'user') {
          userRefs.push({
            ref,
            startLine,
            endLine,
            preview: buildRefPreview(item.text, 80),
          });
        } else if (item.kind === 'assistant' && item.text.trim().length > 0) {
          assistantRefs.push({
            ref,
            startLine,
            endLine,
            preview: buildRefPreview(item.text, 120),
          });
        } else {
          for (const filePath of extractTouchedPaths(item)) {
            const refs = touchedMap.get(filePath) ?? [];
            if (!refs.includes(ref)) {
              refs.push(ref);
            }
            touchedMap.set(filePath, refs);
          }
        }
      }

      const refRange =
        firstRef && lastRef
          ? firstRef === lastRef
            ? firstRef
            : `${firstRef}..${lastRef}`
          : '_(empty)_';

      segmentRanges.set(anchor, {
        refRange,
        startLine: segHeaderRange.startLine,
        endLine: allLines.length,
        userRefs,
        touchedFiles: [...touchedMap.entries()].map(([filePath, refs]) => ({
          path: filePath,
          refs,
        })),
        tailAssistantRefs: assistantRefs.slice(-2),
      });
    }
  }

  appendLines(allLines, ['', '## Main Chain Full Details']);
  const mainChainAnchors = resolveChainAnchors(session.mainChain);
  let mainDetailsCount = 0;
  for (let i = 0; i < session.mainChain.length; i++) {
    const item = session.mainChain[i];
    if (item.kind === 'compact') {
      continue;
    }
    mainDetailsCount++;
    const anchor = mainChainAnchors[i];
    const ref = formatRefId(++refSeq);
    appendLines(allLines, ['', `<a id="${anchor}"></a>`]);
    const { startLine, endLine } = appendLines(allLines, [
      `## #${anchor} [${ref}] ${formatItemLabel(item)}`,
      '',
      ...renderFullItemBody(item, assetFilenames),
    ]);
    itemRanges.set(anchor, { ref, startLine, endLine });
  }
  if (mainDetailsCount === 0) {
    appendLines(allLines, ['', '_No main-chain items._']);
  }

  if (session.abandonedBranches.length > 0) {
    appendLines(allLines, ['', '## Abandoned Branches']);
    for (const branch of session.abandonedBranches) {
      const forkInfo = branch.forkPointId ? ` | **Fork Point:** ${branch.forkPointId}` : '';
      appendLines(allLines, [
        '',
        `### Branch ${branch.id}`,
        '',
        `- **Leaf ID:** ${branch.leafId}${forkInfo} | **Messages:** ${branch.messageCount}`,
      ]);
      for (let i = 0; i < branch.items.length; i++) {
        const item = branch.items[i];
        const ref = formatRefId(++refSeq);
        const itemAnchor = normalizeAnchor(item.anchorId, `branch-${branch.id}-item-${i + 1}`);
        appendLines(allLines, [
          '',
          `#### [${ref}] ${formatItemLabel(item)} #${itemAnchor}`,
          ...renderFullItemBody(item, assetFilenames),
        ]);
      }
    }
  }

  return {
    markdown: `${allLines.join('\n')}\n`,
    index: { segmentRanges, itemRanges },
  };
}

/**
 * Renders the lossless `history-full.md` document containing pre-compaction segments,
 * full main-chain tool outputs/inputs/thinking blocks, and abandoned branches.
 */
export function renderHistoryFullMd(
  session: NormalizedSession,
  assetFilenames: Map<string, string> = new Map(),
): string {
  return renderHistoryFullWithIndex(session, assetFilenames).markdown;
}
