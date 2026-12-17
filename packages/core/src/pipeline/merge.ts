import type {
  CompactionSegment,
  Item,
  LossEntry,
  NormalizedSession,
  RawSessionGraph,
  RawSubagentRef,
  SubagentSession,
  SubagentStatus,
} from '../types.js';

export const DEFAULT_PENDING_WINDOW_MS = 5 * 60 * 1000;

export interface MergeOptions {
  nowMs?: number;
  preferredLeafId?: string;
  pendingWindowMs?: number;
}

function isLeadingSystemPrompt(item: Item): boolean {
  return item.kind === 'notice' && item.text.trimStart().startsWith('[系统提示词');
}

/**
 * Splits mainChain recursively (Russian-doll nesting) at compaction markers,
 * moving compacted prefixes into preCompactionHistory segments while retaining
 * leading session system prompts, the latest compact marker, and any unshadowed
 * tail items in mainChain.
 */
export function splitCompactionHistory(items: Item[]): {
  mainChain: Item[];
  preCompactionHistory: CompactionSegment[];
} {
  let leadingCount = 0;
  while (leadingCount < items.length && isLeadingSystemPrompt(items[leadingCount])) {
    leadingCount++;
  }

  const leadingPinned = items.slice(0, leadingCount);
  const rest = items.slice(leadingCount);

  const preCompactionHistory: CompactionSegment[] = [];
  let buffer: Item[] = [];

  for (const item of rest) {
    if (item.kind === 'compact') {
      let compactedItems: Item[];
      let retainedItems: Item[];

      if (item.compactShadowUntilId !== undefined) {
        const idx = buffer.findIndex((entry) => entry.id === item.compactShadowUntilId);
        if (idx !== -1) {
          compactedItems = buffer.slice(0, idx + 1);
          retainedItems = buffer.slice(idx + 1);
        } else {
          compactedItems = buffer;
          retainedItems = [];
        }
      } else {
        compactedItems = buffer;
        retainedItems = [];
      }

      preCompactionHistory.push({
        index: preCompactionHistory.length + 1,
        anchorId: item.anchorId,
        ...(item.time !== undefined ? { time: item.time } : {}),
        summary: item.compactSummary ?? item.text ?? '',
        items: compactedItems,
      });
      buffer = [item, ...retainedItems];
    } else {
      buffer.push(item);
    }
  }

  return { mainChain: [...leadingPinned, ...buffer], preCompactionHistory };
}

/**
 * Determines whether a subagent completed cleanly, is still pending, or aborted.
 */
export function classifySubagentStatus(
  sub: RawSubagentRef,
  normalizedSub: NormalizedSession,
  opts?: MergeOptions,
): SubagentStatus {
  const hasPendingCall = normalizedSub.mainChain.some(
    (item) => item.kind === 'call' && item.status === 'pending',
  );
  const lastMeaningful = [...normalizedSub.mainChain]
    .reverse()
    .find((item) => item.kind !== 'notice');
  const endsWithAssistantText =
    lastMeaningful !== undefined &&
    lastMeaningful.kind === 'assistant' &&
    lastMeaningful.text.trim().length > 0;

  if (!hasPendingCall && endsWithAssistantText) {
    return 'done';
  }

  const nowMs = opts?.nowMs ?? Date.now();
  const pendingWindowMs = opts?.pendingWindowMs ?? DEFAULT_PENDING_WINDOW_MS;
  const mtimeMs = sub.mtimeMs ?? sub.graph?.meta.mtimeMs;

  if (
    typeof mtimeMs === 'number' &&
    Number.isFinite(mtimeMs) &&
    Math.abs(nowMs - mtimeMs) <= pendingWindowMs
  ) {
    return 'pending';
  }
  return 'aborted';
}

/**
 * Recursively merges raw subagent references with cycle and error protection.
 */
export function mergeSubagents(
  rawSubagents: RawSubagentRef[],
  opts: MergeOptions | undefined,
  seenSessionIds: ReadonlySet<string>,
  mergeRecursive: (
    graph: RawSessionGraph,
    opts: MergeOptions | undefined,
    seen: ReadonlySet<string>,
  ) => NormalizedSession,
): { subagents: SubagentSession[]; losses: LossEntry[] } {
  const subagents: SubagentSession[] = [];
  const losses: LossEntry[] = [];
  const subOpts: MergeOptions | undefined = opts
    ? {
        ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
        ...(opts.pendingWindowMs !== undefined ? { pendingWindowMs: opts.pendingWindowMs } : {}),
      }
    : undefined;

  for (const sub of rawSubagents) {
    if (sub.parseError || !sub.graph) {
      losses.push({
        stage: 'merge',
        code: 'SUBAGENT_UNREADABLE',
        message: sub.parseError
          ? `Subagent ${sub.id} unreadable: ${sub.parseError}`
          : `Subagent ${sub.id} missing session graph`,
      });
      continue;
    }

    const subSessionId = sub.graph.meta.sessionId || sub.id;
    if (seenSessionIds.has(subSessionId)) {
      losses.push({
        stage: 'merge',
        code: 'SUBAGENT_CYCLE',
        message: `Cyclic subagent reference detected for session ${subSessionId}`,
      });
      continue;
    }

    const nextSeen = new Set(seenSessionIds);
    nextSeen.add(subSessionId);

    const session = mergeRecursive(sub.graph, subOpts, nextSeen);
    const status = classifySubagentStatus(sub, session, subOpts);

    subagents.push({
      id: sub.id,
      ...(sub.role !== undefined ? { role: sub.role } : {}),
      ...(sub.task !== undefined ? { task: sub.task } : {}),
      ...(sub.spawnCallId !== undefined ? { spawnCallId: sub.spawnCallId } : {}),
      status,
      session,
    });
  }

  return { subagents, losses };
}

/**
 * Cross-links parent call items (across preCompactionHistory and mainChain)
 * with child SubagentSession entries bidirectionally.
 */
export function linkSubagentCalls(
  mainChain: Item[],
  preCompactionHistory: CompactionSegment[],
  subagents: SubagentSession[],
): void {
  if (subagents.length === 0) return;

  const subagentById = new Map<string, SubagentSession>();
  for (const sub of subagents) {
    subagentById.set(sub.id, sub);
  }

  const allCalls: Item[] = [];
  const callByCallId = new Map<string, Item>();
  const collectCalls = (items: Item[]) => {
    for (const item of items) {
      if (item.kind !== 'call') continue;
      allCalls.push(item);
      if (item.callId && !callByCallId.has(item.callId)) {
        callByCallId.set(item.callId, item);
      }
    }
  };

  for (const seg of preCompactionHistory) {
    collectCalls(seg.items);
  }
  collectCalls(mainChain);

  for (const call of allCalls) {
    const linkedIds = [
      ...new Set([
        ...(call.subagentId ? [call.subagentId] : []),
        ...(call.subagentIds ?? []),
      ]),
    ];
    if (linkedIds.length === 0) continue;
    for (const subId of linkedIds) {
      const sub = subagentById.get(subId);
      if (!sub) continue;
      if (call.callId !== undefined) {
        sub.spawnCallId ??= call.callId;
      }
      if (call.anchorId) {
        sub.spawnAnchorId ??= call.anchorId;
      }
    }
  }

  for (const sub of subagents) {
    if (!sub.spawnCallId) continue;
    const call = callByCallId.get(sub.spawnCallId);
    if (!call) continue;
    const nextIds = [
      ...new Set([
        ...(call.subagentId ? [call.subagentId] : []),
        ...(call.subagentIds ?? []),
        sub.id,
      ]),
    ];
    call.subagentId ??= nextIds[0];
    call.subagentIds = nextIds;
    if (call.anchorId) {
      sub.spawnAnchorId ??= call.anchorId;
    }
  }
}
