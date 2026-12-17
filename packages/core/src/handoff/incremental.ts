import type {
  CompactionSegment,
  IntersectionTier,
  Item,
  ManifestHandoffLineageEntry,
  NormalizedSession,
  SubagentSession,
} from '../types.js';
import { extractSessionTurns, type TurnFingerprint } from './turns.js';

export interface IncrementalSegment {
  handoffId: string;
  sourceAgent: string;
  sourceSessionId: string;
  startTurn: number;
  endTurn: number;
  markdownBody: string;
}

export interface IncrementalExportMeta {
  handoffId: string;
  parentHandoffId?: string;
  lineage: ManifestHandoffLineageEntry[];
  mode: 'full' | 'incremental';
  cutTurnIndex: number;
  sinceTurn: number;
  endTurnIndex: number;
  matchedTier?: IntersectionTier;
  targetAgent?: string;
  targetSessionId?: string;
  intermediateSegments?: IncrementalSegment[];
}

function filterReferencedSubagents(
  subagents: SubagentSession[],
  items: Item[],
): SubagentSession[] {
  if (subagents.length === 0) return [];

  const referencedIds = new Set<string>();
  const referencedCallIds = new Set<string>();
  const referencedAnchorIds = new Set<string>();

  for (const item of items) {
    if (item.subagentId) referencedIds.add(item.subagentId);
    if (item.subagentIds) {
      for (const id of item.subagentIds) {
        referencedIds.add(id);
      }
    }
    if (item.callId) referencedCallIds.add(item.callId);
    if (item.anchorId) referencedAnchorIds.add(item.anchorId);
  }

  return subagents.filter(
    (sub) =>
      referencedIds.has(sub.id) ||
      (sub.spawnCallId !== undefined && referencedCallIds.has(sub.spawnCallId)) ||
      (sub.spawnAnchorId !== undefined && referencedAnchorIds.has(sub.spawnAnchorId)),
  );
}

/**
 * Slices a NormalizedSession to include only turns from `sinceTurn` onward
 * and filters subagents to only those referenced by the retained slice.
 */
export function sliceSessionSinceTurn(
  session: NormalizedSession,
  sinceTurn: number,
  turns?: TurnFingerprint[],
): NormalizedSession {
  if (sinceTurn <= 1) {
    return session;
  }

  const resolvedTurns = turns ?? extractSessionTurns(session);
  const startTurn = resolvedTurns.find((t) => t.turnIndex >= sinceTurn);

  if (!startTurn) {
    return {
      ...session,
      mainChain: [],
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: [],
    };
  }

  if (startTurn.inMainChain && startTurn.mainChainStartIndex !== undefined) {
    const slicedMainChain = session.mainChain.slice(startTurn.mainChainStartIndex);
    return {
      ...session,
      mainChain: slicedMainChain,
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: filterReferencedSubagents(session.subagents, slicedMainChain),
    };
  }

  // Target turn lives in preCompactionHistory: keep segments from that turn onward + mainChain
  const keptSegments: CompactionSegment[] = [];
  let foundAnchor = false;
  for (const seg of session.preCompactionHistory) {
    if (foundAnchor) {
      keptSegments.push(seg);
      continue;
    }
    const idx = seg.items.findIndex(
      (item) => item.kind === 'user' && (item.anchorId || '') === startTurn.anchorId,
    );
    if (idx !== -1) {
      foundAnchor = true;
      keptSegments.push({
        ...seg,
        items: seg.items.slice(idx),
      });
    }
  }

  const allRetainedItems = [
    ...keptSegments.flatMap((seg) => seg.items),
    ...session.mainChain,
  ];

  return {
    ...session,
    preCompactionHistory: keptSegments,
    abandonedBranches: [],
    subagents: filterReferencedSubagents(session.subagents, allRetainedItems),
  };
}
