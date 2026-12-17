import { codeFence, truncateUtf8 } from '../compressor/markdown.js';
import {
  resolveExportProfile,
  type ExportDetailPreset,
  type ExportProfile,
} from '../config.js';
import type { IncrementalExportMeta } from '../handoff/incremental.js';
import type {
  Item,
  LossEntry,
  NormalizedSession,
  OutputCompressor,
  SubagentStatus,
  VerifyReport,
} from '../types.js';
import { formatImageLinks, resolveChainAnchors } from './verify.js';
import type { HistoryFullIndex, HistoryFullSegmentRange } from './render-full.js';

export interface RenderedSubagentIndexEntry {
  dirName: string;
  id: string;
  role?: string;
  task?: string;
  status: SubagentStatus;
}

export interface RenderMainOptions {
  compressor: OutputCompressor;
  detail?: ExportDetailPreset;
  exportProfile?: ExportProfile;
  rawOutputs?: boolean;
  exportedAt: string;
  historyFullLines: number;
  historyFullIndex?: HistoryFullIndex;
  subagents: RenderedSubagentIndexEntry[];
  losses: LossEntry[];
  assetFilenames: Map<string, string>;
  role?: string;
  status?: SubagentStatus;
  incremental?: IncrementalExportMeta;
}

const RAW_OUTPUT_MAX_BYTES = 64 * 1024;

function formatRawOutput(raw: string, anchorId: string): string {
  if (Buffer.byteLength(raw, 'utf8') <= RAW_OUTPUT_MAX_BYTES) {
    return raw;
  }
  const notice = `\n... (truncated to ${RAW_OUTPUT_MAX_BYTES} bytes, see history-full.md#${anchorId})`;
  const noticeBytes = Buffer.byteLength(notice, 'utf8');
  const { text: prefix } = truncateUtf8(raw, RAW_OUTPUT_MAX_BYTES - noticeBytes);
  return `${prefix}${notice}`;
}

async function renderToolOutputLines(
  opts: RenderMainOptions,
  profile: ExportProfile,
  anchor: string,
  params: {
    tool: Item['tool'];
    toolRaw?: string;
    shell?: string;
    input?: string;
    status: Item['status'];
    output: string;
  },
): Promise<string[]> {
  if (profile.toolOutputs === 'omitted') {
    return ['', `完整输出见 ${formatFullHistoryLink(anchor, opts.historyFullIndex)}`];
  }

  let renderedText: string;
  if (profile.toolOutputs === 'raw') {
    renderedText = formatRawOutput(params.output, anchor);
  } else {
    const compressed = await opts.compressor.compress({
      tool: params.tool ?? 'other',
      ...(params.toolRaw !== undefined ? { toolRaw: params.toolRaw } : {}),
      ...(params.shell !== undefined ? { shell: params.shell } : {}),
      ...(params.input !== undefined ? { input: params.input } : {}),
      ...(params.status !== undefined ? { status: params.status } : {}),
      output: params.output,
      anchorId: anchor,
    });
    renderedText = compressed.text;
  }

  const out: string[] = [];
  if (renderedText.length > 0) {
    out.push('', codeFence(renderedText));
  } else {
    out.push('', '_(empty output)_');
  }
  out.push('', `完整输出见 ${formatFullHistoryLink(anchor, opts.historyFullIndex)}`);
  return out;
}

function resolveTimeRange(session: NormalizedSession): string {
  const times = session.mainChain
    .map((item) => item.time)
    .filter((t): t is string => typeof t === 'string' && t.length > 0);
  const start = session.meta.startedAt ?? times[0];
  const end = session.meta.updatedAt ?? times[times.length - 1];
  if (start && end) return `${start} ~ ${end}`;
  return start ?? end ?? 'unknown';
}

function summarizeInput(raw: string): string {
  const singleLine = raw.replace(/\r?\n/g, ' ').trim();
  const { text, truncated } = truncateUtf8(singleLine, 200);
  return truncated ? `${text}…` : text;
}

function escapeTableCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function formatCommandSummary(item: Item): string | undefined {
  if (item.shell && item.shell.trim().length > 0) {
    const cmd = summarizeInput(item.shell);
    return `- **Command:** \`${cmd.replace(/`/g, "'")}\``;
  }
  if (item.input && item.input.trim().length > 0) {
    const summary = summarizeInput(item.input);
    return `- **Input:** \`${summary.replace(/`/g, "'")}\``;
  }
  return undefined;
}

function formatRefTag(anchor: string, historyFullIndex: HistoryFullIndex | undefined): string {
  const range = historyFullIndex?.itemRanges.get(anchor);
  return range ? ` [${range.ref}]` : '';
}

function formatFullHistoryLink(
  anchor: string,
  historyFullIndex: HistoryFullIndex | undefined,
): string {
  const range = historyFullIndex?.itemRanges.get(anchor);
  if (range) {
    return `[${range.ref} | history-full.md L${range.startLine}-L${range.endLine} #${anchor}](history-full.md#${anchor})`;
  }
  return `[history-full.md#${anchor}](history-full.md#${anchor})`;
}

function formatCompactionPrecisionIndex(segIndex: HistoryFullSegmentRange): string[] {
  const out: string[] = [
    '>',
    '> **精准定位索引（无需通读全文）**：',
    `> - **历史区间**: \`${segIndex.refRange}\`（\`history-full.md\` \`L${segIndex.startLine}-L${segIndex.endLine}\`）`,
    '> - **按需回溯说明**: 如需恢复更早细节，请按 Ref 或行号读取同目录 `history-full.md`；若区间首条为更早压缩点，可沿其嵌套引用继续追溯。',
  ];

  if (segIndex.userRefs.length > 0) {
    out.push('> - **关键用户指令**:');
    for (const u of segIndex.userRefs.slice(0, 8)) {
      out.push(`>   - [${u.ref} | L${u.startLine}-L${u.endLine}] ${u.preview}`);
    }
  } else {
    out.push('> - **关键用户指令**: _(无)_');
  }

  if (segIndex.touchedFiles.length > 0) {
    out.push('> - **涉及改动文件**:');
    for (const f of segIndex.touchedFiles.slice(0, 12)) {
      out.push(`>   - ${f.path} [${f.refs.join(', ')}]`);
    }
  } else {
    out.push('> - **涉及改动文件**: _(无)_');
  }

  if (segIndex.tailAssistantRefs.length > 0) {
    out.push('> - **压缩前最后结论**:');
    for (const a of segIndex.tailAssistantRefs) {
      out.push(`>   - [${a.ref} | L${a.startLine}-L${a.endLine}] ${a.preview}`);
    }
  } else {
    out.push('> - **压缩前最后结论**: _(无)_');
  }

  return out;
}

/**
 * Prepends a visible verification failure banner at the top of `main.md`.
 */
export function prependVerifyWarning(mainMd: string, verify: VerifyReport): string {
  if (verify.ok) return mainMd;
  const failed = verify.checks
    .filter((c) => !c.passed)
    .map((c) => `> - **${c.name}**: ${c.message ?? `expected ${c.expected}, actual ${c.actual}`}`);
  const banner = [
    '> ⚠️ **自检警告（Verify Failed）**：导出一致性检查未通过，继续前请核对以下异常：',
    ...failed,
    '',
    '---',
    '',
  ].join('\n');
  return `${banner}${mainMd}`;
}

type OmittedCategory = 'call' | 'assistant' | 'notice';

interface OmittedRunEntry {
  item: Item;
  anchor: string;
  category: OmittedCategory;
}

function analyzeTurns(mainChain: Item[]): {
  insideUserTurn: Set<number>;
  finalReplyIndices: Set<number>;
} {
  const insideUserTurn = new Set<number>();
  const finalReplyIndices = new Set<number>();
  let i = 0;

  while (i < mainChain.length) {
    if (mainChain[i].kind !== 'user') {
      i++;
      continue;
    }

    i++;
    const turnStart = i;
    while (i < mainChain.length && mainChain[i].kind !== 'user' && mainChain[i].kind !== 'compact') {
      insideUserTurn.add(i);
      i++;
    }
    const turnEnd = i;

    let candidateIndex = turnEnd - 1;
    while (candidateIndex >= turnStart && mainChain[candidateIndex].kind === 'notice') {
      candidateIndex--;
    }
    if (
      candidateIndex >= turnStart &&
      mainChain[candidateIndex].kind === 'assistant' &&
      mainChain[candidateIndex].text.trim().length > 0
    ) {
      finalReplyIndices.add(candidateIndex);
    }
  }

  return { insideUserTurn, finalReplyIndices };
}

function classifyOmittedItem(
  item: Item,
  index: number,
  profile: ExportProfile,
  insideUserTurn: ReadonlySet<number>,
  finalReplyIndices: ReadonlySet<number>,
): OmittedCategory | null {
  if (item.kind === 'user' || item.kind === 'compact') {
    return null;
  }

  if (item.kind === 'assistant') {
    if (
      profile.onlyFinalAssistant &&
      insideUserTurn.has(index) &&
      !finalReplyIndices.has(index)
    ) {
      return 'assistant';
    }
    return null;
  }

  if (item.kind === 'call') {
    const status = item.status ?? 'pending';
    if (status === 'pending') {
      return null;
    }
    if (profile.toolCalls === 'none') {
      return 'call';
    }
    if (!profile.includeFailedCalls && (status === 'error' || status === 'interrupted')) {
      return 'call';
    }
    if (profile.toolCalls === 'effective' && (status === 'error' || status === 'interrupted')) {
      return 'call';
    }
    const toolNorm = item.tool ?? 'other';
    if (
      profile.toolCalls === 'mutations' &&
      toolNorm !== 'write' &&
      toolNorm !== 'edit' &&
      toolNorm !== 'shell'
    ) {
      return 'call';
    }
    return null;
  }

  if (item.kind === 'result') {
    const status = item.status ?? 'ok';
    if (profile.toolCalls === 'none') {
      return 'call';
    }
    if (!profile.includeFailedCalls && (status === 'error' || status === 'interrupted')) {
      return 'call';
    }
    if (profile.toolCalls === 'effective' && (status === 'error' || status === 'interrupted')) {
      return 'call';
    }
    const toolNorm = item.tool ?? 'other';
    if (
      profile.toolCalls === 'mutations' &&
      toolNorm !== 'write' &&
      toolNorm !== 'edit' &&
      toolNorm !== 'shell'
    ) {
      return 'call';
    }
    return null;
  }

  // notice
  return profile.includeNotices ? null : 'notice';
}

function flushOmittedRun(
  run: OmittedRunEntry[],
  profile: ExportProfile,
  historyFullIndex: HistoryFullIndex | undefined,
  lines: string[],
): void {
  if (run.length === 0) return;

  let callCount = 0;
  let failedCallCount = 0;
  let assistantCount = 0;
  let noticeCount = 0;

  for (const entry of run) {
    if (entry.category === 'call') {
      callCount++;
      if (entry.item.status === 'error' || entry.item.status === 'interrupted') {
        failedCallCount++;
      }
    } else if (entry.category === 'assistant') {
      assistantCount++;
    } else {
      noticeCount++;
    }
  }

  const parts: string[] = [];
  if (callCount > 0) {
    parts.push(
      failedCallCount === callCount
        ? `${callCount} 次失败/中断工具调用`
        : `${callCount} 次工具调用`,
    );
  }
  if (assistantCount > 0) {
    parts.push(`${assistantCount} 条中间回复`);
  }
  if (noticeCount > 0) {
    parts.push(`${noticeCount} 条系统记录`);
  }

  const ranges = run
    .map((entry) => historyFullIndex?.itemRanges.get(entry.anchor))
    .filter((r): r is NonNullable<typeof r> => r !== undefined);

  const location =
    ranges.length > 0
      ? `详见 \`history-full.md\` L${Math.min(...ranges.map((r) => r.startLine))}-L${Math.max(...ranges.map((r) => r.endLine))}`
      : '详见 `history-full.md`';

  lines.push('', `_(已按 \`${profile.preset}\` 级别省略 ${parts.join('、')}，${location})_`);
  run.length = 0;
}

/**
 * Renders the primary `main.md` handoff document for a NormalizedSession.
 */
export async function renderMainMd(
  session: NormalizedSession,
  opts: RenderMainOptions,
): Promise<string> {
  const { meta } = session;
  const profile = resolveExportProfile({
    ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
    ...(opts.exportProfile !== undefined ? { exportProfile: opts.exportProfile } : {}),
    ...(opts.rawOutputs !== undefined ? { rawOutputs: opts.rawOutputs } : {}),
  });
  const lines: string[] = [];

  lines.push(`# Session Handoff — ${meta.title ? meta.title : meta.sessionId}`, '');

  // 1. Header metadata card
  lines.push(`- **Source Agent:** ${meta.agent}`);
  lines.push(`- **Session ID:** \`${meta.sessionId}\``);
  lines.push(`- **Working Directory (\`cwd\`):** \`${meta.cwd}\``);
  lines.push(`- **Time Range:** ${resolveTimeRange(session)}`);
  lines.push(`- **Exported At:** ${opts.exportedAt}`);
  lines.push(`- **Export Detail:** \`${profile.preset}\``);
  if (meta.gitBranch) {
    lines.push(`- **Git Branch:** \`${meta.gitBranch}\``);
  }
  if (opts.role !== undefined) {
    lines.push(`- **Role:** ${opts.role}`);
  }
  if (opts.status !== undefined) {
    lines.push(`- **Status:** ${opts.status}`);
  }
  if (opts.incremental) {
    lines.push(`- **Handoff ID:** \`${opts.incremental.handoffId}\``);
    if (opts.incremental.mode === 'incremental') {
      lines.push(
        `- **Handoff Mode:** incremental (delta, skipped turns 1..${opts.incremental.cutTurnIndex})`,
      );
      if (opts.incremental.targetAgent && opts.incremental.targetSessionId) {
        lines.push(
          `- **Target Session:** \`${opts.incremental.targetAgent}:${opts.incremental.targetSessionId}\``,
        );
      }
    }
  }

  // 2. Self-describing guide section
  const isIncremental = opts.incremental?.mode === 'incremental';
  lines.push(
    '',
    '## 怎么读这份文档',
    '',
    isIncremental
      ? `- **增量交接（已跳过 Turn 1..${opts.incremental?.cutTurnIndex ?? 0}）**：你在当前目标会话中已经拥有前序上下文，本文档仅包含从 Turn ${opts.incremental?.sinceTurn ?? 1} 起的新增进展${
          opts.incremental?.intermediateSegments && opts.incremental.intermediateSegments.length > 0
            ? '（以及下方自动合并的中间跳新增进展）'
            : ''
        }。请直接承接最新状态继续推进（不要只做总结）。`
      : '- **历史交接而非新任务**：这是一份导出的历史会话记录，不是一条新的孤立指令。请先确认上述原始工作目录 (`cwd`) 和最后一条未完成诉求，在现有进度上直接继续推进（不要只做总结）。',
    '- **工具名映射**：文档中记录的工具名称（如 `Bash`、`Read`、`exec_command` 等）属于源 Agent，不一定是你的工具名，请按操作语义映射到你自己的工具。',
    '- **压缩点与完整输出回查**：文中出现 `【压缩点】` 或被压缩折叠的工具输出时，请按旁边的 `[Rxxx | Lstart-Lend]` 引用行号或锚点（如 `history-full.md#compact-1`、`history-full.md#call-1`）在同目录下的 `history-full.md` 中直接定位查阅完整原文，无需通读全文。',
    '- **未完成调用处理**：标有 `⚠️ 未完成` 的工具调用表示会话在此中断或仍在运行、没有记录到返回结果——切勿假设其成功或失败，继续前请先核实实际状态。',
    '- **递归子代理目录**：若存在 `subagents/<dir>/` 目录，每个子代理目录都是与主会话同构的交接包（包含各自的 `main.md`、`history-full.md`、`manifest.json` 及可能的嵌套 `subagents/`），可按下方补充文件索引按需查阅。',
  );

  if (opts.incremental?.intermediateSegments && opts.incremental.intermediateSegments.length > 0) {
    lines.push('', '## 中间跳新增进展（自动合并）');
    for (const seg of opts.incremental.intermediateSegments) {
      lines.push(
        '',
        `### 来自 ${seg.sourceAgent} (\`${seg.sourceSessionId}\`, Turn ${seg.startTurn}..${seg.endTurn})`,
      );
      const body = seg.markdownBody.trim();
      if (body.length > 0) {
        lines.push('', body);
      }
    }
  }

  // 3. Chronological main chain
  lines.push('', '## Main Chain');

  const mainChainAnchors = resolveChainAnchors(session.mainChain);
  const subagentById = new Map(opts.subagents.map((s) => [s.id, s]));
  const { insideUserTurn, finalReplyIndices } = analyzeTurns(session.mainChain);
  const omittedRun: OmittedRunEntry[] = [];

  if (session.mainChain.length === 0) {
    lines.push('', '_No items in main chain._');
  }

  for (let i = 0; i < session.mainChain.length; i++) {
    const item = session.mainChain[i];
    const anchor = mainChainAnchors[i];

    const omittedCategory = classifyOmittedItem(
      item,
      i,
      profile,
      insideUserTurn,
      finalReplyIndices,
    );
    if (omittedCategory !== null) {
      omittedRun.push({ item, anchor, category: omittedCategory });
      continue;
    }

    flushOmittedRun(omittedRun, profile, opts.historyFullIndex, lines);

    const refTag = formatRefTag(anchor, opts.historyFullIndex);

    if (item.kind === 'user') {
      const timeSuffix = item.time ? ` · ${item.time}` : '';
      lines.push('', `### 👤 User${refTag}${timeSuffix} <!-- ah:user:${encodeURIComponent(item.id)} -->`);
      if (item.text.length > 0) {
        lines.push('', item.text);
      }
      const imgLines = formatImageLinks(item.images, opts.assetFilenames);
      if (imgLines.length > 0) {
        lines.push('', ...imgLines);
      }
      continue;
    }

    if (item.kind === 'assistant') {
      const timeSuffix = item.time ? ` · ${item.time}` : '';
      lines.push('', `### 🤖 Assistant${refTag}${timeSuffix}`);
      if (item.text.length > 0) {
        lines.push('', item.text);
      }
      const imgLines = formatImageLinks(item.images, opts.assetFilenames);
      if (imgLines.length > 0) {
        lines.push('', ...imgLines);
      }
      if (item.thinking && item.thinking.trim().length > 0) {
        if (profile.includeThinking) {
          lines.push(
            '',
            '<details>',
            '<summary>💭 Thinking</summary>',
            '',
            codeFence(item.thinking.trim()),
            '',
            '</details>',
          );
        } else {
          lines.push(
            '',
            `_(Thinking block omitted from main.md; preserved in ${formatFullHistoryLink(anchor, opts.historyFullIndex)})_`,
          );
        }
      }
      continue;
    }

    if (item.kind === 'compact') {
      const covers = item.compactCoversCount !== undefined ? ` (${item.compactCoversCount} items compacted)` : '';
      const time = item.time ? ` · ${item.time}` : '';
      const summary = (item.compactSummary ?? item.text ?? '').trim() || 'Earlier conversation history was compacted.';
      const summaryLines = summary.split(/\r?\n/).map((line) => `> ${line}`);
      const segIndex = opts.historyFullIndex?.segmentRanges.get(anchor);

      lines.push(
        '',
        `> **【压缩点】**${covers}${time}`,
        '>',
        ...summaryLines,
        '>',
        `> 压缩前完整历史见 [history-full.md#${anchor}](history-full.md#${anchor})`,
        ...(segIndex ? formatCompactionPrecisionIndex(segIndex) : []),
      );
      continue;
    }

    if (item.kind === 'call') {
      const status = item.status ?? 'pending';
      const toolNorm = item.tool ?? 'other';
      const toolLabel = item.toolRaw ? `[${toolNorm}] ${item.toolRaw}` : `[${toolNorm}]`;
      const timeSuffix = item.time ? ` · ${item.time}` : '';

      lines.push('', `#### 🔧 ${toolLabel}${refTag} (${status})${timeSuffix} — #${anchor}`);
      const cmdSummary = formatCommandSummary(item);
      if (cmdSummary) {
        lines.push('', cmdSummary);
      }

      if (status === 'pending') {
        lines.push(
          '',
          `> ⚠️ **未完成**：这个调用没有记录到结果（会话在此中断，或仍在运行）。不要假设它成功或失败。 <!-- ah:pending:${encodeURIComponent(anchor)} -->`,
        );
      } else if (status === 'interrupted') {
        lines.push(
          '',
          `> ⏹ **已中断（未返回结果）**：该调用当时未记录返回结果，但后续对话已继续推进。 <!-- ah:interrupted:${encodeURIComponent(anchor)} -->`,
        );
      } else {
        const outputLines = await renderToolOutputLines(opts, profile, anchor, {
          tool: toolNorm,
          ...(item.toolRaw !== undefined ? { toolRaw: item.toolRaw } : {}),
          ...(item.shell !== undefined ? { shell: item.shell } : {}),
          ...(item.input !== undefined ? { input: item.input } : {}),
          status,
          output: item.result ?? '',
        });
        lines.push(...outputLines);
      }

      const linkedSubIds = [
        ...new Set([
          ...(item.subagentId ? [item.subagentId] : []),
          ...(item.subagentIds ?? []),
        ]),
      ];
      const linkedSubs = linkedSubIds
        .map((id) => subagentById.get(id))
        .filter((s): s is RenderedSubagentIndexEntry => s !== undefined);
      if (linkedSubs.length > 0) {
        lines.push('');
        for (const linkedSub of linkedSubs) {
          lines.push(`> ◌ 关联子代理：\`subagents/${linkedSub.dirName}/main.md\``);
        }
      }
      continue;
    }

    if (item.kind === 'result') {
      const status = item.status ?? 'ok';
      const timeSuffix = item.time ? ` · ${item.time}` : '';
      lines.push('', `#### 📤 Result${refTag} (${status})${timeSuffix} — #${anchor}`);
      const outputLines = await renderToolOutputLines(opts, profile, anchor, {
        tool: 'other',
        status,
        output: item.result ?? item.text ?? '',
      });
      lines.push(...outputLines);
      continue;
    }

    // notice
    const summaryLabel = item.time ? `Notice (${item.time})` : 'Notice';
    lines.push(
      '',
      '<details>',
      `<summary>${summaryLabel}${refTag}</summary>`,
      '',
      item.text || '_(empty notice)_',
      '',
      '</details>',
    );
  }

  flushOmittedRun(omittedRun, profile, opts.historyFullIndex, lines);

  // 4. Supplementary file index table
  lines.push(
    '',
    '## Supplementary Files',
    '',
    '| File / Directory | Type | Details | Status |',
    '| --- | --- | --- | --- |',
    `| [history-full.md](history-full.md) | Full History | ${session.preCompactionHistory.length} compaction segment(s), ${opts.historyFullLines} line(s) | complete |`,
  );

  for (const sub of opts.subagents) {
    const mainLink = `[subagents/${sub.dirName}/main.md](subagents/${sub.dirName}/main.md)`;
    const fullLink = `[subagents/${sub.dirName}/history-full.md](subagents/${sub.dirName}/history-full.md)`;
    const roleLabel = escapeTableCell(sub.role ?? 'subagent');
    const detail = escapeTableCell(sub.task ?? sub.id);
    lines.push(`| ${mainLink} · ${fullLink} | Subagent (${roleLabel}) | ${detail} | ${sub.status} |`);
  }

  // 5. Losses
  lines.push('', '## Losses', '');
  if (opts.losses.length === 0) {
    lines.push('_No known information loss._');
  } else {
    for (const loss of opts.losses) {
      const countSuffix = loss.count !== undefined ? ` (count: ${loss.count})` : '';
      lines.push(`- **[${loss.stage}] \`${loss.code}\`**: ${loss.message}${countSuffix}`);
    }
  }

  return `${lines.join('\n')}\n`;
}
