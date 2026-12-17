import type {
  CompactionSegment,
  Item,
  NormalizedSession,
  SubagentSession,
} from '@agent-handoff/core';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { CompressedOutputEntry } from '../api';
import { ToolCard } from './ToolCard';

export interface ChatViewProps {
  session: NormalizedSession;
  compressedOutputs?: Record<string, CompressedOutputEntry>;
  subagentPath?: string[];
  onSubagentPathChange?: (path: string[]) => void;
  expandedCompacts?: Record<number, boolean>;
  onToggleCompact?: (segmentIndex: number) => void;
  onExpandCompacts?: (segmentIndices: number[]) => void;
  branchesSectionOpen?: boolean;
  onBranchesSectionToggle?: (open: boolean) => void;
  expandedBranches?: Record<number, boolean>;
  onToggleBranch?: (branchIndex: number, open: boolean) => void;
}

interface CrumbEntry {
  id: string;
  label: string;
  session: NormalizedSession;
  subagent?: SubagentSession;
}

function cleanAnchorId(anchorId?: string): string {
  return (anchorId ?? '').trim().replace(/^#/, '');
}

function resolveSessionPath(root: NormalizedSession, pathIds: string[]): CrumbEntry[] {
  const crumbs: CrumbEntry[] = [{ id: '', label: '主会话', session: root }];
  let current = root;

  for (let i = 0; i < pathIds.length; i++) {
    const id = pathIds[i];
    const match: SubagentSession | undefined = current.subagents.find((s) => s.id === id);
    if (!match) break;
    const prefix = i === 0 ? '子代理' : '子子代理';
    const label = match.role ? `${prefix} ${match.id} (${match.role})` : `${prefix} ${match.id}`;
    crumbs.push({ id: match.id, label, session: match.session, subagent: match });
    current = match.session;
  }

  return crumbs;
}

function resolveSpawnAnchorId(
  parentSession: NormalizedSession,
  subagent?: SubagentSession,
): string | undefined {
  if (!subagent) return undefined;
  const direct = cleanAnchorId(subagent.spawnAnchorId);
  if (direct) return direct;

  const candidates = [
    ...parentSession.preCompactionHistory.flatMap((seg) => seg.items),
    ...parentSession.mainChain,
  ];
  for (const item of candidates) {
    if (item.kind !== 'call') continue;
    if (
      (subagent.spawnCallId && item.callId === subagent.spawnCallId) ||
      item.subagentId === subagent.id ||
      item.subagentIds?.includes(subagent.id)
    ) {
      return cleanAnchorId(item.anchorId) || item.id;
    }
  }
  return undefined;
}

function findCompactionSegmentIndexForAnchor(
  segments: CompactionSegment[],
  targetAnchorId: string,
): number | undefined {
  for (let pos = 0; pos < segments.length; pos++) {
    const seg = segments[pos];
    const segIndex = seg.index ?? pos + 1;
    if (
      seg.items.some(
        (item) =>
          item.kind === 'call' &&
          (cleanAnchorId(item.anchorId) || item.id) === targetAnchorId,
      )
    ) {
      return segIndex;
    }
  }
  return undefined;
}

const MAX_COMPACTION_DEPTH = 32;

/**
 * Collects a target compaction segment index together with all outer ancestor segment indices
 * that transitively contain it, with cycle protection.
 */
export function collectCompactionAncestors(
  segments: CompactionSegment[],
  targetIndex: number,
): number[] {
  const indexOfSegment = (seg: CompactionSegment, pos: number): number =>
    seg.index ?? pos + 1;

  const byAnchor = new Map<string, number>();
  segments.forEach((seg, pos) => {
    if (seg.anchorId) {
      byAnchor.set(seg.anchorId, indexOfSegment(seg, pos));
    }
  });

  const parentsOf = new Map<number, number[]>();
  segments.forEach((seg, pos) => {
    const parentIdx = indexOfSegment(seg, pos);
    for (const item of seg.items) {
      if (item.kind !== 'compact' || !item.anchorId) continue;
      const childIdx = byAnchor.get(item.anchorId);
      if (childIdx === undefined || childIdx === parentIdx) continue;
      const parents = parentsOf.get(childIdx) ?? [];
      parents.push(parentIdx);
      parentsOf.set(childIdx, parents);
    }
  });

  const expanded = new Set<number>([targetIndex]);
  const queue: number[] = [targetIndex];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const parentIdx of parentsOf.get(current) ?? []) {
      if (!expanded.has(parentIdx)) {
        expanded.add(parentIdx);
        queue.push(parentIdx);
      }
    }
  }

  return Array.from(expanded);
}

function findCompactionSegment(
  segments: CompactionSegment[],
  item: Item,
  compactOrdinal: number,
  depth: number,
): CompactionSegment | undefined {
  if (item.anchorId) {
    const matched = segments.find((seg) => seg.anchorId === item.anchorId);
    if (matched) return matched;
  }
  return depth === 0 ? segments[compactOrdinal] : undefined;
}

type NoticeCategory = 'system' | 'context' | 'skill' | 'default';

interface ParsedNotice {
  label: string;
  body: string;
  category: NoticeCategory;
}

function classifyNoticeLabel(label: string): NoticeCategory {
  if (label.startsWith('系统提示词')) return 'system';
  if (label.startsWith('上下文注入')) return 'context';
  if (label.startsWith('技能调用')) return 'skill';
  return 'default';
}

function parseNoticeItem(rawText: string): ParsedNotice {
  const normalized = rawText.replace(/^\uFEFF/, '');
  const bracketMatch = normalized.match(/^\[([^\]\r\n]+)\](?:\r?\n([\s\S]*))?$/);
  if (bracketMatch) {
    const label = bracketMatch[1].trim();
    const body = (bracketMatch[2] ?? '').trim();
    return {
      label,
      body,
      category: classifyNoticeLabel(label),
    };
  }

  const trimmed = normalized.trim();
  let label = '系统记录';
  if (trimmed.includes('<environment_context>')) {
    label = '上下文注入 · environment-context';
  } else if (trimmed.includes('<system-reminder>')) {
    label = '上下文注入 · system-reminder';
  } else if (/(?:^|\n)\s*#\s*AGENTS\.md\b/.test(trimmed)) {
    label = '上下文注入 · AGENTS.md';
  }

  return {
    label,
    body: trimmed,
    category: classifyNoticeLabel(label),
  };
}

type DisplayBlock =
  | { type: 'item'; item: Item }
  | {
      type: 'turn-steps';
      key: string;
      summaryText: string;
      pendingCount: number;
      errorCount: number;
      items: Item[];
    };

function buildDisplayBlocks(items: Item[]): DisplayBlock[] {
  const blocks: DisplayBlock[] = [];
  let i = 0;

  while (i < items.length) {
    const current = items[i];
    if (current.kind !== 'user') {
      blocks.push({ type: 'item', item: current });
      i++;
      continue;
    }

    blocks.push({ type: 'item', item: current });
    i++;

    const turnItems: Item[] = [];
    while (i < items.length && items[i].kind !== 'user' && items[i].kind !== 'compact') {
      turnItems.push(items[i]);
      i++;
    }

    if (turnItems.length === 0) {
      continue;
    }

    let candidateIndex = turnItems.length - 1;
    while (candidateIndex >= 0 && turnItems[candidateIndex].kind === 'notice') {
      candidateIndex--;
    }

    const candidate = candidateIndex >= 0 ? turnItems[candidateIndex] : undefined;
    const hasFinalReply =
      candidate !== undefined &&
      candidate.kind === 'assistant' &&
      candidate.text.trim().length > 0;
    const finalReply = hasFinalReply ? candidate : undefined;
    const steps = hasFinalReply ? turnItems.slice(0, candidateIndex) : turnItems;
    const trailingNotices = hasFinalReply ? turnItems.slice(candidateIndex + 1) : [];

    let thinkingCount = 0;
    let callCount = 0;
    let noticeCount = 0;
    let pendingCount = 0;
    let errorCount = 0;

    for (const step of steps) {
      if (step.thinking && step.thinking.trim().length > 0) {
        thinkingCount++;
      }
      if (step.kind === 'call' || step.kind === 'result') {
        callCount++;
        if (step.kind === 'call') {
          if ((step.status ?? 'pending') === 'pending') pendingCount++;
          else if (step.status === 'error') errorCount++;
        }
      } else if (step.kind === 'notice') {
        noticeCount++;
      }
    }

    const shouldFoldSteps =
      steps.length > 0 &&
      (callCount > 0 ||
        noticeCount > 0 ||
        thinkingCount >= 2 ||
        (thinkingCount >= 1 && finalReply !== undefined));

    if (shouldFoldSteps) {
      const parts: string[] = [];
      if (thinkingCount > 0) parts.push(`${thinkingCount} 次思考`);
      if (callCount > 0) parts.push(`${callCount} 次工具调用`);
      if (noticeCount > 0) parts.push(`${noticeCount} 条上下文注入`);
      blocks.push({
        type: 'turn-steps',
        key: `steps-${current.id}`,
        summaryText: `执行过程：${parts.join(' · ')}`,
        pendingCount,
        errorCount,
        items: steps,
      });
    } else {
      for (const step of steps) {
        blocks.push({ type: 'item', item: step });
      }
    }

    if (finalReply) {
      blocks.push({ type: 'item', item: finalReply });
    }
    for (const notice of trailingNotices) {
      blocks.push({ type: 'item', item: notice });
    }
  }

  return blocks;
}

function ConversationItem({
  item,
  segment,
  segmentIndex,
  preCompactionHistory = [],
  expandedCompacts,
  onToggleCompact,
  subagentsById,
  onOpenSubagent,
  highlightedAnchorId,
  lookupCompressedOutput,
  depth = 0,
  visitedAnchors = new Set<string>(),
}: {
  item: Item;
  segment?: CompactionSegment;
  segmentIndex?: number;
  preCompactionHistory?: CompactionSegment[];
  expandedCompacts?: Record<number, boolean>;
  onToggleCompact?: (segmentIndex: number) => void;
  subagentsById?: ReadonlyMap<string, SubagentSession>;
  onOpenSubagent?: (subagentId: string) => void;
  highlightedAnchorId?: string | null;
  lookupCompressedOutput?: (item: Item) => CompressedOutputEntry | undefined;
  depth?: number;
  visitedAnchors?: ReadonlySet<string>;
}) {
  if (item.kind === 'user' || item.kind === 'assistant') {
    const isUser = item.kind === 'user';
    const hasText = item.text.trim().length > 0;
    const hasThinking = Boolean(item.thinking && item.thinking.trim().length > 0);

    if (!isUser && !hasText && hasThinking) {
      return (
        <details class="thinking-box">
          <summary>💭 思考过程{item.time ? ` · ${item.time}` : ''}</summary>
          <div class="thinking-body">{item.thinking}</div>
        </details>
      );
    }

    return (
      <article class={`msg-card ${isUser ? 'msg-user' : 'msg-assistant'}`}>
        <div class="msg-header">
          <span class="msg-role">{isUser ? '👤 User' : '🤖 Assistant'}</span>
          {item.time ? <span>{item.time}</span> : null}
        </div>
        {hasThinking ? (
          <details class="thinking-box">
            <summary>💭 思考过程</summary>
            <div class="thinking-body">{item.thinking}</div>
          </details>
        ) : null}
        {hasText ? <div class="msg-text">{item.text}</div> : null}
      </article>
    );
  }

  if (item.kind === 'call' || item.kind === 'result') {
    const linkedSubagentIds = [
      ...new Set([
        ...(item.subagentId ? [item.subagentId] : []),
        ...(item.subagentIds ?? []),
      ]),
    ];
    const linkedSubagents = linkedSubagentIds
      .map((id) => subagentsById?.get(id))
      .filter((s): s is SubagentSession => s !== undefined)
      .map((s) => ({
        id: s.id,
        label: s.role || s.id,
        status: s.status,
      }));
    const anchorSlug = cleanAnchorId(item.anchorId) || item.id;
    const highlighted = Boolean(highlightedAnchorId && anchorSlug === highlightedAnchorId);
    return (
      <ToolCard
        item={item}
        linkedSubagents={linkedSubagents}
        onOpenSubagent={onOpenSubagent}
        highlighted={highlighted}
        compressedOutput={lookupCompressedOutput?.(item)}
      />
    );
  }

  if (item.kind === 'compact') {
    const idx = segmentIndex ?? 1;
    const preItems = segment?.items ?? [];
    const anchorKey = item.anchorId || segment?.anchorId;
    const isCycle = Boolean(anchorKey && visitedAnchors.has(anchorKey));
    const canExpand = !isCycle && preItems.length > 0 && depth < MAX_COMPACTION_DEPTH;
    const isExpanded = canExpand && Boolean(expandedCompacts?.[idx]);
    const hasInnerCompaction = preItems.some((entry) => entry.kind === 'compact');
    const historyCount = preItems.length > 0 ? preItems.length : (item.compactCoversCount ?? 0);
    const summary =
      (item.compactSummary ?? item.text ?? segment?.summary ?? '').trim() ||
      '此前对话历史已压缩。';
    const depthTier = depth === 0 ? 0 : ((depth - 1) % 3) + 1;
    const nextVisited = new Set(visitedAnchors);
    if (item.anchorId) nextVisited.add(item.anchorId);
    if (segment?.anchorId) nextVisited.add(segment.anchorId);

    return (
      <div id={`compact-fence-${idx}`} class="compaction-block">
        {isExpanded ? (
          <div
            class={`compaction-fence compaction-fence--depth-${depthTier}`}
            data-depth={String(depth)}
          >
            <div class="compaction-fence-edge compaction-fence-start">
              <span>
                ─── ⊘ 压缩点 #{idx} 开始（共 {preItems.length} 条压缩前历史
                {hasInnerCompaction ? ' · 含更早压缩点' : ''}）───
              </span>
              {onToggleCompact ? (
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => onToggleCompact(idx)}
                >
                  收起
                </button>
              ) : null}
            </div>
            <div class="compaction-fence-body">
              <ConversationStream
                items={preItems}
                preCompactionHistory={preCompactionHistory}
                expandedCompacts={expandedCompacts}
                onToggleCompact={onToggleCompact}
                subagentsById={subagentsById}
                onOpenSubagent={onOpenSubagent}
                highlightedAnchorId={highlightedAnchorId}
                lookupCompressedOutput={lookupCompressedOutput}
                depth={depth + 1}
                visitedAnchors={nextVisited}
              />
            </div>
            <div class="compaction-fence-edge compaction-fence-end">
              <span>─── ⊘ 压缩点 #{idx} 结束 · 以下为压缩摘要与后续对话 ───</span>
              {onToggleCompact ? (
                <button
                  type="button"
                  class="btn btn-sm"
                  onClick={() => onToggleCompact(idx)}
                >
                  收起
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <div class="compaction-divider">
            <span>
              ─── ⊘ 压缩点 #{idx}（已压缩 {historyCount} 条历史
              {hasInnerCompaction ? ' · 含更早压缩点' : ''}
              {isCycle ? ' · 检测到循环引用' : ''}）───
            </span>
            {canExpand && onToggleCompact ? (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => onToggleCompact(idx)}
              >
                展开压缩前内容
              </button>
            ) : null}
          </div>
        )}

        <div class="compact-banner">
          <div class="compact-header">
            <div>
              <strong>⊘ 【压缩点】</strong>
              {item.time ? <span class="pill">{item.time}</span> : null}
            </div>
          </div>
          <div class="msg-text">{summary}</div>
        </div>
      </div>
    );
  }

  const parsed = parseNoticeItem(item.text);
  return (
    <details class={`context-row context-row--${parsed.category}`}>
      <summary class="context-row-summary">
        <span class={`context-pill context-pill--${parsed.category}`}>
          {parsed.label}
        </span>
        {item.time ? <span class="context-time">{item.time}</span> : null}
      </summary>
      {parsed.body ? <div class="context-row-body">{parsed.body}</div> : null}
    </details>
  );
}

function ConversationStream({
  items,
  preCompactionHistory = [],
  expandedCompacts,
  onToggleCompact,
  subagentsById,
  onOpenSubagent,
  highlightedAnchorId,
  lookupCompressedOutput,
  depth = 0,
  visitedAnchors = new Set<string>(),
}: {
  items: Item[];
  preCompactionHistory?: CompactionSegment[];
  expandedCompacts?: Record<number, boolean>;
  onToggleCompact?: (segmentIndex: number) => void;
  subagentsById?: ReadonlyMap<string, SubagentSession>;
  onOpenSubagent?: (subagentId: string) => void;
  highlightedAnchorId?: string | null;
  lookupCompressedOutput?: (item: Item) => CompressedOutputEntry | undefined;
  depth?: number;
  visitedAnchors?: ReadonlySet<string>;
}) {
  let compactOrdinal = 0;
  const blocks = buildDisplayBlocks(items);

  return (
    <>
      {blocks.map((block) => {
        if (block.type === 'turn-steps') {
          return (
            <details key={block.key} class="turn-steps">
              <summary class="turn-steps-summary">
                <span class="turn-steps-label">⚙ {block.summaryText}</span>
                <span class="turn-steps-badges">
                  {block.pendingCount > 0 ? (
                    <span class="pill pill-warn">⚠ {block.pendingCount} 未完成</span>
                  ) : null}
                  {block.errorCount > 0 ? (
                    <span class="pill pill-err">✗ {block.errorCount} 失败</span>
                  ) : null}
                </span>
              </summary>
              <div class="turn-steps-body">
                {block.items.map((step) => (
                  <ConversationItem
                    key={step.id}
                    item={step}
                    subagentsById={subagentsById}
                    onOpenSubagent={onOpenSubagent}
                    highlightedAnchorId={highlightedAnchorId}
                    lookupCompressedOutput={lookupCompressedOutput}
                  />
                ))}
              </div>
            </details>
          );
        }

        const item = block.item;
        let segment: CompactionSegment | undefined;
        let segmentIndex: number | undefined;
        if (item.kind === 'compact') {
          const ordinal = compactOrdinal++;
          segment = findCompactionSegment(preCompactionHistory, item, ordinal, depth);
          segmentIndex = segment?.index ?? ordinal + 1;
        }

        return (
          <ConversationItem
            key={item.id}
            item={item}
            segment={segment}
            segmentIndex={segmentIndex}
            preCompactionHistory={preCompactionHistory}
            expandedCompacts={expandedCompacts}
            onToggleCompact={onToggleCompact}
            subagentsById={subagentsById}
            onOpenSubagent={onOpenSubagent}
            highlightedAnchorId={highlightedAnchorId}
            lookupCompressedOutput={lookupCompressedOutput}
            depth={depth}
            visitedAnchors={visitedAnchors}
          />
        );
      })}
    </>
  );
}

/**
 * Standard Agent conversation window supporting thinking blocks, tool cards,
 * inline compaction recovery, abandoned branches, and recursive subagent drill-down.
 */
export function ChatView({
  session,
  compressedOutputs,
  subagentPath,
  onSubagentPathChange,
  expandedCompacts,
  onToggleCompact,
  onExpandCompacts,
  branchesSectionOpen,
  onBranchesSectionToggle,
  expandedBranches,
  onToggleBranch,
}: ChatViewProps) {
  const [internalPath, setInternalPath] = useState<string[]>([]);
  const [internalCompacts, setInternalCompacts] = useState<Record<number, boolean>>({});
  const [internalBranchesOpen, setInternalBranchesOpen] = useState(false);
  const [internalBranches, setInternalBranches] = useState<Record<number, boolean>>({});
  const [pendingJumpAnchor, setPendingJumpAnchor] = useState<string | null>(null);
  const [highlightedAnchorId, setHighlightedAnchorId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | undefined>(undefined);

  const activePath = subagentPath ?? internalPath;
  const setPath = (next: string[]) => {
    if (subagentPath === undefined) {
      setInternalPath(next);
    }
    onSubagentPathChange?.(next);
  };

  const activeCompacts = expandedCompacts ?? internalCompacts;
  const activeBranchesOpen = branchesSectionOpen ?? internalBranchesOpen;
  const activeBranches = expandedBranches ?? internalBranches;

  const crumbs = resolveSessionPath(session, activePath);
  const currentSession = crumbs[crumbs.length - 1].session;
  const parentCrumb = crumbs.length > 1 ? crumbs[crumbs.length - 2] : undefined;
  const currentSubagent = crumbs.length > 1 ? crumbs[crumbs.length - 1].subagent : undefined;
  const spawnAnchorId = parentCrumb
    ? resolveSpawnAnchorId(parentCrumb.session, currentSubagent)
    : undefined;

  const subagentsById = new Map(currentSession.subagents.map((s) => [s.id, s]));
  const resolvedSubPath = crumbs.slice(1).map((c) => c.id);
  const lookupCompressedOutput = (item: Item): CompressedOutputEntry | undefined => {
    const anchor = cleanAnchorId(item.anchorId) || item.id;
    const key = resolvedSubPath.length === 0 ? anchor : `${resolvedSubPath.join('/')}::${anchor}`;
    return compressedOutputs?.[key];
  };

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== undefined) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!pendingJumpAnchor) return;
    const el = document.getElementById(`call-anchor-${pendingJumpAnchor}`);
    if (!el) return;

    let parent = el.parentElement;
    while (parent) {
      if (parent.tagName === 'DETAILS') {
        (parent as HTMLDetailsElement).open = true;
      }
      parent = parent.parentElement;
    }
    el.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
    setPendingJumpAnchor(null);
  }, [pendingJumpAnchor, activePath, activeCompacts]);

  const toggleCompact = (segmentIndex: number) => {
    if (expandedCompacts === undefined) {
      setInternalCompacts((prev) => ({ ...prev, [segmentIndex]: !prev[segmentIndex] }));
    }
    onToggleCompact?.(segmentIndex);
  };

  const expandCompactIndices = (indices: number[]) => {
    if (indices.length === 0) return;
    if (expandedCompacts === undefined) {
      setInternalCompacts((prev) => {
        const next = { ...prev };
        for (const idx of indices) {
          next[idx] = true;
        }
        return next;
      });
      return;
    }
    if (onExpandCompacts) {
      onExpandCompacts(indices);
      return;
    }
    for (const idx of indices) {
      if (!activeCompacts[idx]) {
        onToggleCompact?.(idx);
      }
    }
  };

  const handleOpenSubagent = (subId: string) => {
    setPath([...activePath, subId]);
  };

  const handleJumpBackToCall = () => {
    if (!parentCrumb || !spawnAnchorId) return;
    const containingSegIdx = findCompactionSegmentIndexForAnchor(
      parentCrumb.session.preCompactionHistory,
      spawnAnchorId,
    );
    if (containingSegIdx !== undefined) {
      const toExpand = collectCompactionAncestors(
        parentCrumb.session.preCompactionHistory,
        containingSegIdx,
      );
      expandCompactIndices(toExpand);
    }

    setPath(activePath.slice(0, -1));
    setPendingJumpAnchor(spawnAnchorId);
    setHighlightedAnchorId(spawnAnchorId);
    if (highlightTimerRef.current !== undefined) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedAnchorId((prev) => (prev === spawnAnchorId ? null : prev));
    }, 2600);
  };

  const handleBranchesSectionToggle = (open: boolean) => {
    if (branchesSectionOpen === undefined) {
      setInternalBranchesOpen(open);
    }
    onBranchesSectionToggle?.(open);
  };

  const handleBranchToggle = (branchIndex: number, open: boolean) => {
    if (expandedBranches === undefined) {
      setInternalBranches((prev) => ({ ...prev, [branchIndex]: open }));
    }
    onToggleBranch?.(branchIndex, open);
  };

  return (
    <div class="chat-view">
      <nav class="breadcrumb-bar" aria-label="会话层级面包屑">
        {crumbs.map((crumb, idx) => {
          const isLast = idx === crumbs.length - 1;
          return (
            <span key={`${idx}-${crumb.id}`} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              {idx > 0 ? <span>&gt;</span> : null}
              {isLast ? (
                <span class="crumb-current">{crumb.label}</span>
              ) : (
                <button
                  type="button"
                  class="crumb-btn"
                  onClick={() => setPath(activePath.slice(0, idx))}
                >
                  {crumb.label}
                </button>
              )}
            </span>
          );
        })}
        {crumbs.length > 1 && spawnAnchorId ? (
          <button
            type="button"
            class="btn btn-sm breadcrumb-jump-btn"
            onClick={handleJumpBackToCall}
          >
            ↩ 返回调用位置
          </button>
        ) : null}
      </nav>

      {currentSession.mainChain.length === 0 ? (
        <div class="empty-state">当前会话主链暂无消息</div>
      ) : (
        <ConversationStream
          items={currentSession.mainChain}
          preCompactionHistory={currentSession.preCompactionHistory}
          expandedCompacts={activeCompacts}
          onToggleCompact={toggleCompact}
          subagentsById={subagentsById}
          onOpenSubagent={handleOpenSubagent}
          highlightedAnchorId={highlightedAnchorId}
          lookupCompressedOutput={lookupCompressedOutput}
        />
      )}

      {currentSession.subagents.length > 0 ? (
        <section class="subagent-section" aria-label="子代理列表">
          <strong>◌ 子代理 ({currentSession.subagents.length})</strong>
          {currentSession.subagents.map((sub) => (
            <div key={sub.id} class="subagent-card">
              <div>
                <div>
                  <strong>{sub.role ? `${sub.role} (${sub.id})` : sub.id}</strong>{' '}
                  <span
                    class={`pill ${
                      sub.status === 'done'
                        ? 'pill-ok'
                        : sub.status === 'aborted'
                          ? 'pill-err'
                          : 'pill-warn'
                    }`}
                  >
                    {sub.status}
                  </span>
                </div>
                {sub.task ? <div class="session-card-meta">{sub.task}</div> : null}
              </div>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                onClick={() => setPath([...activePath, sub.id])}
              >
                查看子代理对话 →
              </button>
            </div>
          ))}
        </section>
      ) : null}

      {currentSession.abandonedBranches.length > 0 ? (
        <details
          class="branches-section"
          open={activeBranchesOpen}
          onToggle={(e) => {
            const isOpen = e.currentTarget.open;
            if (isOpen !== activeBranchesOpen) {
              handleBranchesSectionToggle(isOpen);
            }
          }}
        >
          <summary>
            ⑂ 放弃的分支 ({currentSession.abandonedBranches.length})
          </summary>
          {currentSession.abandonedBranches.map((branch, idx) => {
            const branchIndex = idx + 1;
            const isBranchOpen = Boolean(activeBranches[branchIndex]);
            return (
              <details
                key={branch.id}
                id={`branch-section-${branchIndex}`}
                class="thinking-box"
                open={isBranchOpen}
                onToggle={(e) => {
                  const isOpen = e.currentTarget.open;
                  if (isOpen !== isBranchOpen) {
                    handleBranchToggle(branchIndex, isOpen);
                  }
                }}
              >
                <summary>
                  分支 #{branchIndex} <span class="mono">{branch.leafId}</span> ({branch.messageCount} 条)
                </summary>
                <div class="compact-history">
                  <ConversationStream
                    items={branch.items}
                    lookupCompressedOutput={lookupCompressedOutput}
                  />
                </div>
              </details>
            );
          })}
        </details>
      ) : null}
    </div>
  );
}
