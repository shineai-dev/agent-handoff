import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  detectIntersection,
  extractMainChainBody,
  extractSessionTurns,
  generateHandoffId,
  renderSessionBundle,
  sliceSessionSinceTurn,
  type CompactionSegment,
  type ExportProfile,
  type HandoffStateStore,
  type IncrementalExportMeta,
  type IncrementalSegment,
  type IntermediateHop,
  type IntersectionResult,
  type Item,
  type ManifestHandoffLineageEntry,
  type NormalizedSession,
  type OutputCompressor,
  type SubagentSession,
  type TurnFingerprint,
} from '@agent-handoff/core';
import type { SessionCache } from './cache.js';

export interface ResolveIncrementalPlanOptions {
  sourceSession: NormalizedSession;
  targetSession?: NormalizedSession;
  store?: HandoffStateStore;
  cache?: SessionCache;
  exportProfile?: ExportProfile;
  compressor?: OutputCompressor;
  mode?: 'full' | 'incremental';
  manualSinceTurn?: number;
  handoffId?: string;
}

export interface ResolvedIncrementalPlan {
  sourceAgent: string;
  sourceSessionId: string;
  effectiveSession: NormalizedSession;
  sourceTurns: TurnFingerprint[];
  intersection: IntersectionResult | null;
  incremental: IncrementalExportMeta;
}

/**
 * Scans `sourceTurns` newest -> oldest for the latest embedded `stamp.handoffId`
 * so even full exports preserve `parentHandoffId` and lineage for multi-hop chains.
 */
export function detectLatestParentHandoffId(sourceTurns: TurnFingerprint[]): string | undefined {
  for (let i = sourceTurns.length - 1; i >= 0; i--) {
    const stamps = sourceTurns[i].stamps;
    for (let j = stamps.length - 1; j >= 0; j--) {
      if (stamps[j].handoffId) {
        return stamps[j].handoffId;
      }
    }
  }
  return undefined;
}

function buildLineageEntries(
  store: HandoffStateStore | undefined,
  parentHandoffId: string | undefined,
  intermediateHops: IntermediateHop[],
  current: ManifestHandoffLineageEntry,
): ManifestHandoffLineageEntry[] {
  let prior: ManifestHandoffLineageEntry[] = [];
  if (parentHandoffId && store) {
    prior = store.getLineage(parentHandoffId).map((rec) => ({
      handoffId: rec.handoffId,
      sourceAgent: rec.sourceAgent,
      sourceSessionId: rec.sourceSessionId,
      startTurn: rec.cutTurnIndex + 1,
      endTurn: rec.endTurnIndex,
      ...(rec.exportDir ? { exportDir: rec.exportDir } : {}),
    }));
  } else if (intermediateHops.length > 0) {
    prior = intermediateHops.map((hop) => ({
      handoffId: hop.handoffId,
      sourceAgent: hop.sourceAgent,
      sourceSessionId: hop.sourceSessionId,
      startTurn: hop.startTurn,
      endTurn: hop.endTurn,
      ...(hop.exportDir ? { exportDir: hop.exportDir } : {}),
    }));
  }

  if (prior.some((entry) => entry.handoffId === current.handoffId)) {
    return prior;
  }
  return [...prior, current];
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
      for (const id of item.subagentIds) referencedIds.add(id);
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

function capSessionAtEndTurn(session: NormalizedSession, endTurn: number): NormalizedSession {
  const turns = extractSessionTurns(session);
  if (endTurn <= 0 || turns.length === 0) {
    return {
      ...session,
      mainChain: [],
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: [],
    };
  }

  const nextTurn = turns.find((t) => t.turnIndex > endTurn);
  if (!nextTurn) {
    return session;
  }

  if (nextTurn.inMainChain && nextTurn.mainChainStartIndex !== undefined) {
    const slicedMain = session.mainChain.slice(0, nextTurn.mainChainStartIndex);
    const allItems = [
      ...session.preCompactionHistory.flatMap((seg) => seg.items),
      ...slicedMain,
    ];
    return {
      ...session,
      mainChain: slicedMain,
      abandonedBranches: [],
      subagents: filterReferencedSubagents(session.subagents, allItems),
    };
  }

  const keptSegments: CompactionSegment[] = [];
  for (const seg of session.preCompactionHistory) {
    const idx = seg.items.findIndex(
      (item) => item.kind === 'user' && (item.anchorId || '') === nextTurn.anchorId,
    );
    if (idx !== -1) {
      if (idx > 0) {
        keptSegments.push({ ...seg, items: seg.items.slice(0, idx) });
      }
      break;
    }
    keptSegments.push(seg);
  }

  const allItems = keptSegments.flatMap((seg) => seg.items);
  return {
    ...session,
    mainChain: [],
    preCompactionHistory: keptSegments,
    abandonedBranches: [],
    subagents: filterReferencedSubagents(session.subagents, allItems),
  };
}

async function resolveIntermediateSegments(
  hops: IntermediateHop[],
  opts: ResolveIncrementalPlanOptions,
): Promise<IncrementalSegment[]> {
  const segments: IncrementalSegment[] = [];

  for (const hop of hops) {
    let markdownBody: string | undefined;

    // Try 1: read existing exportDir/main.md from disk
    if (hop.exportDir) {
      try {
        const rawMainMd = await readFile(path.join(hop.exportDir, 'main.md'), 'utf8');
        const extracted = extractMainChainBody(rawMainMd);
        if (extracted.length > 0) {
          markdownBody = extracted;
        }
      } catch {
        // Fall through to cache or placeholder
      }
    }

    // Try 2: re-render slice from SessionCache
    if (markdownBody === undefined && opts.cache) {
      try {
        const hopSession = await opts.cache.getSession(hop.sourceAgent, hop.sourceSessionId);
        const capped = capSessionAtEndTurn(hopSession, hop.endTurn);
        const sliced = sliceSessionSinceTurn(capped, hop.startTurn);
        const bundle = await renderSessionBundle(sliced, {
          ...(opts.exportProfile !== undefined ? { exportProfile: opts.exportProfile } : {}),
          ...(opts.compressor !== undefined ? { compressor: opts.compressor } : {}),
        });
        const extracted = extractMainChainBody(bundle.mainMd);
        if (extracted.length > 0) {
          markdownBody = extracted;
        }
      } catch {
        // Fall through to placeholder
      }
    }

    // Try 3: fallback placeholder
    if (markdownBody === undefined) {
      markdownBody = `_(中间跳 ${hop.sourceAgent}:${hop.sourceSessionId} Turn ${hop.startTurn}..${hop.endTurn} 的原始记录已不可读)_`;
    }

    segments.push({
      handoffId: hop.handoffId,
      sourceAgent: hop.sourceAgent,
      sourceSessionId: hop.sourceSessionId,
      startTurn: hop.startTurn,
      endTurn: hop.endTurn,
      markdownBody,
    });
  }

  return segments;
}

/**
 * Resolves the effective session slice, intersection metadata, and multi-hop
 * merged segments for a full or incremental handoff preview/export.
 */
export async function resolveIncrementalPlan(
  opts: ResolveIncrementalPlanOptions,
): Promise<ResolvedIncrementalPlan> {
  const { sourceSession } = opts;
  const sourceTurns = extractSessionTurns(sourceSession);
  const handoffId = opts.handoffId ?? generateHandoffId();
  const detectedParentId = detectLatestParentHandoffId(sourceTurns);
  const sourceAgent = sourceSession.meta.agent;
  const sourceSessionId = sourceSession.meta.sessionId;

  if (opts.mode === 'full' || (!opts.targetSession && opts.manualSinceTurn === undefined)) {
    const lineage = buildLineageEntries(opts.store, detectedParentId, [], {
      handoffId,
      sourceAgent,
      sourceSessionId,
      startTurn: 1,
      endTurn: sourceTurns.length,
    });

    return {
      sourceAgent,
      sourceSessionId,
      effectiveSession: sourceSession,
      sourceTurns,
      intersection: null,
      incremental: {
        handoffId,
        ...(detectedParentId ? { parentHandoffId: detectedParentId } : {}),
        lineage,
        mode: 'full',
        cutTurnIndex: 0,
        sinceTurn: 1,
        endTurnIndex: sourceTurns.length,
        ...(opts.targetSession
          ? {
              targetAgent: opts.targetSession.meta.agent,
              targetSessionId: opts.targetSession.meta.sessionId,
            }
          : {}),
      },
    };
  }

  const intersection = await detectIntersection({
    sourceSession,
    targetSession: opts.targetSession ?? sourceSession,
    store: opts.store,
    manualSinceTurn: opts.manualSinceTurn,
  });

  if (!intersection.found && (opts.manualSinceTurn === undefined || opts.manualSinceTurn <= 1)) {
    const lineage = buildLineageEntries(opts.store, detectedParentId, [], {
      handoffId,
      sourceAgent,
      sourceSessionId,
      startTurn: 1,
      endTurn: sourceTurns.length,
    });

    return {
      sourceAgent,
      sourceSessionId,
      effectiveSession: sourceSession,
      sourceTurns,
      intersection,
      incremental: {
        handoffId,
        ...(detectedParentId ? { parentHandoffId: detectedParentId } : {}),
        lineage,
        mode: 'full',
        cutTurnIndex: 0,
        sinceTurn: 1,
        endTurnIndex: sourceTurns.length,
        matchedTier: intersection.tier,
        ...(opts.targetSession
          ? {
              targetAgent: opts.targetSession.meta.agent,
              targetSessionId: opts.targetSession.meta.sessionId,
            }
          : {}),
      },
    };
  }

  const effectiveSession = sliceSessionSinceTurn(
    sourceSession,
    intersection.sinceTurn,
    intersection.sourceTurns,
  );
  const intermediateSegments = await resolveIntermediateSegments(intersection.intermediateHops, opts);
  const parentHandoffId = intersection.parentHandoffId ?? detectedParentId;
  const lineage = buildLineageEntries(opts.store, parentHandoffId, intersection.intermediateHops, {
    handoffId,
    sourceAgent,
    sourceSessionId,
    startTurn: intersection.sinceTurn,
    endTurn: intersection.totalSourceTurns,
  });

  return {
    sourceAgent,
    sourceSessionId,
    effectiveSession,
    sourceTurns,
    intersection,
    incremental: {
      handoffId,
      ...(parentHandoffId ? { parentHandoffId } : {}),
      lineage,
      mode: 'incremental',
      cutTurnIndex: intersection.cutTurnIndex,
      sinceTurn: intersection.sinceTurn,
      endTurnIndex: intersection.totalSourceTurns,
      matchedTier: intersection.tier,
      ...(opts.targetSession
        ? {
            targetAgent: opts.targetSession.meta.agent,
            targetSessionId: opts.targetSession.meta.sessionId,
          }
        : {}),
      ...(intermediateSegments.length > 0 ? { intermediateSegments } : {}),
    },
  };
}

/**
 * Persists an exported handoff record and its source turn fingerprints to `store`
 * when a state store is configured.
 */
export function recordExportedHandoff(
  store: HandoffStateStore | undefined,
  plan: ResolvedIncrementalPlan,
  exportDir: string,
): void {
  if (!store) return;

  store.recordHandoff(
    {
      handoffId: plan.incremental.handoffId,
      sourceAgent: plan.sourceAgent,
      sourceSessionId: plan.sourceSessionId,
      ...(plan.incremental.targetAgent !== undefined
        ? { targetAgent: plan.incremental.targetAgent }
        : {}),
      ...(plan.incremental.targetSessionId !== undefined
        ? { targetSessionId: plan.incremental.targetSessionId }
        : {}),
      ...(plan.incremental.parentHandoffId !== undefined
        ? { parentHandoffId: plan.incremental.parentHandoffId }
        : {}),
      mode: plan.incremental.mode,
      cutTurnIndex: plan.incremental.cutTurnIndex,
      endTurnIndex: plan.incremental.endTurnIndex,
      exportDir,
      createdAt: new Date().toISOString(),
    },
    plan.sourceTurns,
  );
}
