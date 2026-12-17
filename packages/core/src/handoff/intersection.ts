import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { IntersectionTier, ManifestHandoffLineageEntry, NormalizedSession } from '../types.js';
import type { HandoffStateStore } from './state-db.js';
import { extractSessionTurns, type TurnFingerprint } from './turns.js';

export type { IntersectionTier };

export interface IntermediateHop {
  handoffId: string;
  sourceAgent: string;
  sourceSessionId: string;
  startTurn: number;
  endTurn: number;
  exportDir?: string;
}

export interface IntersectionResult {
  tier: IntersectionTier;
  found: boolean;
  cutTurnIndex: number;
  sinceTurn: number;
  totalSourceTurns: number;
  matchedHandoffId?: string;
  parentHandoffId?: string;
  intermediateHops: IntermediateHop[];
  reason: string;
  sourceTurns: TurnFingerprint[];
}

interface ParsedManifestHandoff {
  sourceAgent: string;
  sourceSessionId: string;
  handoffId: string;
  parentHandoffId?: string;
  cutTurnIndex: number;
  endTurnIndex: number;
  lineage: ManifestHandoffLineageEntry[];
}

function isSameEndpoint(
  agentA: string,
  sessionA: string,
  agentB: string,
  sessionB: string,
): boolean {
  return agentA === agentB && sessionA === sessionB;
}

async function readManifestHandoff(exportDir: string): Promise<ParsedManifestHandoff | null> {
  try {
    const raw = await readFile(path.join(exportDir, 'manifest.json'), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const obj = parsed as Record<string, unknown>;
    const source = obj.source as Record<string, unknown> | undefined;
    const handoff = obj.handoff as Record<string, unknown> | undefined;
    if (!source || !handoff) return null;

    const sourceAgent = typeof source.agent === 'string' ? source.agent : '';
    const sourceSessionId = typeof source.sessionId === 'string' ? source.sessionId : '';
    const handoffId = typeof handoff.handoffId === 'string' ? handoff.handoffId : '';
    if (!sourceAgent || !sourceSessionId || !handoffId) return null;

    const cutTurnIndex = typeof handoff.cutTurnIndex === 'number' ? handoff.cutTurnIndex : 0;
    const endTurnIndex = typeof handoff.endTurnIndex === 'number' ? handoff.endTurnIndex : 0;
    const parentHandoffId =
      typeof handoff.parentHandoffId === 'string' ? handoff.parentHandoffId : undefined;

    const rawLineage = Array.isArray(handoff.lineage) ? handoff.lineage : [];
    const lineage: ManifestHandoffLineageEntry[] = [];
    for (const item of rawLineage) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (
        typeof entry.handoffId === 'string' &&
        typeof entry.sourceAgent === 'string' &&
        typeof entry.sourceSessionId === 'string' &&
        typeof entry.startTurn === 'number' &&
        typeof entry.endTurn === 'number'
      ) {
        lineage.push({
          handoffId: entry.handoffId,
          sourceAgent: entry.sourceAgent,
          sourceSessionId: entry.sourceSessionId,
          startTurn: entry.startTurn,
          endTurn: entry.endTurn,
          ...(typeof entry.exportDir === 'string' ? { exportDir: entry.exportDir } : {}),
        });
      }
    }

    if (!lineage.some((entry) => entry.handoffId === handoffId)) {
      lineage.push({
        handoffId,
        sourceAgent,
        sourceSessionId,
        startTurn: cutTurnIndex + 1,
        endTurn: endTurnIndex,
        exportDir,
      });
    }

    return {
      sourceAgent,
      sourceSessionId,
      handoffId,
      ...(parentHandoffId !== undefined ? { parentHandoffId } : {}),
      cutTurnIndex,
      endTurnIndex,
      lineage,
    };
  } catch {
    return null;
  }
}

function detectTier1Db(
  sourceSession: NormalizedSession,
  targetSession: NormalizedSession,
  sourceTurns: TurnFingerprint[],
  targetTurns: TurnFingerprint[],
  store: HandoffStateStore,
): IntersectionResult | null {
  let bestCandidate: IntersectionResult | null = null;

  // 1A: Scan sourceTurns (newest -> oldest) for stamps/hints tracing back to targetSession
  for (let i = sourceTurns.length - 1; i >= 0; i--) {
    const turn = sourceTurns[i];
    const candidateIds: string[] = [];
    const seenIds = new Set<string>();

    for (const stamp of turn.stamps) {
      if (!seenIds.has(stamp.handoffId)) {
        seenIds.add(stamp.handoffId);
        candidateIds.push(stamp.handoffId);
      }
    }
    for (const hintDir of turn.exportDirHints) {
      const byDir = store.findHandoffByExportDir(hintDir);
      if (byDir && !seenIds.has(byDir.handoffId)) {
        seenIds.add(byDir.handoffId);
        candidateIds.push(byDir.handoffId);
      }
    }

    for (const handoffId of candidateIds) {
      const lineage = store.getLineage(handoffId);
      if (lineage.length === 0) continue;

      let ancIdx = -1;
      for (let k = lineage.length - 1; k >= 0; k--) {
        if (
          isSameEndpoint(
            lineage[k].sourceAgent,
            lineage[k].sourceSessionId,
            targetSession.meta.agent,
            targetSession.meta.sessionId,
          )
        ) {
          ancIdx = k;
          break;
        }
      }
      if (ancIdx === -1) continue;

      const intermediateHops: IntermediateHop[] = [];
      for (let k = ancIdx + 1; k < lineage.length; k++) {
        const hop = lineage[k];
        intermediateHops.push({
          handoffId: hop.handoffId,
          sourceAgent: hop.sourceAgent,
          sourceSessionId: hop.sourceSessionId,
          startTurn: hop.cutTurnIndex + 1,
          endTurn: hop.endTurnIndex,
          exportDir: hop.exportDir,
        });
      }

      bestCandidate = {
        tier: 'stamp-db',
        found: true,
        cutTurnIndex: turn.turnIndex,
        sinceTurn: turn.turnIndex + 1,
        totalSourceTurns: sourceTurns.length,
        matchedHandoffId: handoffId,
        parentHandoffId: handoffId,
        intermediateHops,
        reason:
          intermediateHops.length > 0
            ? `Matched multi-hop lineage (${intermediateHops.length} intermediate hop(s)) via state DB stamp ${handoffId} at source turn ${turn.turnIndex}.`
            : `Matched direct handoff stamp ${handoffId} in source turn ${turn.turnIndex} via state DB.`,
        sourceTurns,
      };
      break;
    }

    if (bestCandidate) break;
  }

  // 1B: Symmetric repeated forward export (targetTurns already received an export from sourceSession)
  for (let i = targetTurns.length - 1; i >= 0; i--) {
    const tTurn = targetTurns[i];
    const candidateIds: string[] = [];
    const seenIds = new Set<string>();

    for (const stamp of tTurn.stamps) {
      if (!seenIds.has(stamp.handoffId)) {
        seenIds.add(stamp.handoffId);
        candidateIds.push(stamp.handoffId);
      }
    }
    for (const hintDir of tTurn.exportDirHints) {
      const byDir = store.findHandoffByExportDir(hintDir);
      if (byDir && !seenIds.has(byDir.handoffId)) {
        seenIds.add(byDir.handoffId);
        candidateIds.push(byDir.handoffId);
      }
    }

    for (const handoffId of candidateIds) {
      const rec = store.getHandoff(handoffId);
      if (!rec) continue;
      if (
        !isSameEndpoint(
          rec.sourceAgent,
          rec.sourceSessionId,
          sourceSession.meta.agent,
          sourceSession.meta.sessionId,
        )
      ) {
        continue;
      }

      const cutTurnIndex = Math.min(rec.endTurnIndex, sourceTurns.length);
      if (!bestCandidate || cutTurnIndex > bestCandidate.cutTurnIndex) {
        bestCandidate = {
          tier: 'stamp-db',
          found: cutTurnIndex > 0,
          cutTurnIndex,
          sinceTurn: cutTurnIndex + 1,
          totalSourceTurns: sourceTurns.length,
          matchedHandoffId: rec.handoffId,
          parentHandoffId: rec.handoffId,
          intermediateHops: [],
          reason: `Target session already received source turns 1..${cutTurnIndex} via handoff ${rec.handoffId} (state DB).`,
          sourceTurns,
        };
      }
      break;
    }
  }

  return bestCandidate;
}

async function detectTier2Stateless(
  sourceSession: NormalizedSession,
  targetSession: NormalizedSession,
  sourceTurns: TurnFingerprint[],
  targetTurns: TurnFingerprint[],
): Promise<IntersectionResult | null> {
  let bestCandidate: IntersectionResult | null = null;

  // 2A: Scan sourceTurns (newest -> oldest) using self-describing stamps + manifest.json hints
  for (let i = sourceTurns.length - 1; i >= 0; i--) {
    const turn = sourceTurns[i];

    // Check manifest.json hints first because they contain multi-hop lineage
    for (const hintDir of turn.exportDirHints) {
      const manifestHandoff = await readManifestHandoff(hintDir);
      if (!manifestHandoff) continue;

      const lineage = manifestHandoff.lineage;
      let ancIdx = -1;
      for (let k = lineage.length - 1; k >= 0; k--) {
        if (
          isSameEndpoint(
            lineage[k].sourceAgent,
            lineage[k].sourceSessionId,
            targetSession.meta.agent,
            targetSession.meta.sessionId,
          )
        ) {
          ancIdx = k;
          break;
        }
      }
      if (ancIdx === -1) continue;

      const intermediateHops: IntermediateHop[] = lineage.slice(ancIdx + 1).map((entry) => ({
        handoffId: entry.handoffId,
        sourceAgent: entry.sourceAgent,
        sourceSessionId: entry.sourceSessionId,
        startTurn: entry.startTurn,
        endTurn: entry.endTurn,
        ...(entry.exportDir !== undefined ? { exportDir: entry.exportDir } : {}),
      }));

      bestCandidate = {
        tier: 'stamp-stateless',
        found: true,
        cutTurnIndex: turn.turnIndex,
        sinceTurn: turn.turnIndex + 1,
        totalSourceTurns: sourceTurns.length,
        matchedHandoffId: manifestHandoff.handoffId,
        parentHandoffId: manifestHandoff.handoffId,
        intermediateHops,
        reason:
          intermediateHops.length > 0
            ? `Recovered multi-hop lineage (${intermediateHops.length} intermediate hop(s)) statelessly from manifest.json at source turn ${turn.turnIndex}.`
            : `Recovered direct handoff ${manifestHandoff.handoffId} statelessly from manifest.json at source turn ${turn.turnIndex}.`,
        sourceTurns,
      };
      break;
    }

    if (!bestCandidate) {
      for (const stamp of turn.stamps) {
        if (
          stamp.sourceAgent &&
          stamp.sourceSessionId &&
          isSameEndpoint(
            stamp.sourceAgent,
            stamp.sourceSessionId,
            targetSession.meta.agent,
            targetSession.meta.sessionId,
          )
        ) {
          bestCandidate = {
            tier: 'stamp-stateless',
            found: true,
            cutTurnIndex: turn.turnIndex,
            sinceTurn: turn.turnIndex + 1,
            totalSourceTurns: sourceTurns.length,
            matchedHandoffId: stamp.handoffId,
            parentHandoffId: stamp.handoffId,
            intermediateHops: [],
            reason: `Recovered direct handoff from self-describing stamp ${stamp.handoffId} at source turn ${turn.turnIndex}.`,
            sourceTurns,
          };
          break;
        }
      }
    }

    if (bestCandidate) break;
  }

  // 2B: Symmetric check on targetTurns (self-describing stamps or manifest.json)
  for (let i = targetTurns.length - 1; i >= 0; i--) {
    const tTurn = targetTurns[i];
    let matchedEndTurn: number | undefined;
    let matchedId: string | undefined;

    for (const stamp of tTurn.stamps) {
      if (
        stamp.sourceAgent &&
        stamp.sourceSessionId &&
        stamp.turns &&
        isSameEndpoint(
          stamp.sourceAgent,
          stamp.sourceSessionId,
          sourceSession.meta.agent,
          sourceSession.meta.sessionId,
        )
      ) {
        matchedEndTurn = stamp.turns.end;
        matchedId = stamp.handoffId;
        break;
      }
    }

    if (matchedEndTurn === undefined) {
      for (const hintDir of tTurn.exportDirHints) {
        const manifestHandoff = await readManifestHandoff(hintDir);
        if (
          manifestHandoff &&
          isSameEndpoint(
            manifestHandoff.sourceAgent,
            manifestHandoff.sourceSessionId,
            sourceSession.meta.agent,
            sourceSession.meta.sessionId,
          )
        ) {
          matchedEndTurn = manifestHandoff.endTurnIndex;
          matchedId = manifestHandoff.handoffId;
          break;
        }
      }
    }

    if (matchedEndTurn !== undefined && matchedId !== undefined) {
      const cutTurnIndex = Math.min(matchedEndTurn, sourceTurns.length);
      if (!bestCandidate || cutTurnIndex > bestCandidate.cutTurnIndex) {
        bestCandidate = {
          tier: 'stamp-stateless',
          found: cutTurnIndex > 0,
          cutTurnIndex,
          sinceTurn: cutTurnIndex + 1,
          totalSourceTurns: sourceTurns.length,
          matchedHandoffId: matchedId,
          parentHandoffId: matchedId,
          intermediateHops: [],
          reason: `Target session already received source turns 1..${cutTurnIndex} via stateless stamp/manifest ${matchedId}.`,
          sourceTurns,
        };
      }
      break;
    }
  }

  return bestCandidate;
}

function detectTier3TurnHash(
  sourceTurns: TurnFingerprint[],
  targetTurns: TurnFingerprint[],
): IntersectionResult | null {
  if (sourceTurns.length === 0 || targetTurns.length === 0) {
    return null;
  }

  const targetByDialog = new Map<string, TurnFingerprint[]>();
  const targetByUser = new Map<string, TurnFingerprint[]>();

  for (const t of targetTurns) {
    const dList = targetByDialog.get(t.dialogHash);
    if (dList) dList.push(t);
    else targetByDialog.set(t.dialogHash, [t]);

    const uList = targetByUser.get(t.userHash);
    if (uList) uList.push(t);
    else targetByUser.set(t.userHash, [t]);
  }

  // 1. Prefer dialogHash match (with execHash tie-breaker)
  for (let i = sourceTurns.length - 1; i >= 0; i--) {
    const srcTurn = sourceTurns[i];
    if (!srcTurn.userPreview) continue;
    const matches = targetByDialog.get(srcTurn.dialogHash);
    if (!matches || matches.length === 0) continue;

    const exactExec = matches.some((t) => t.execHash === srcTurn.execHash);
    return {
      tier: 'turn-hash',
      found: true,
      cutTurnIndex: srcTurn.turnIndex,
      sinceTurn: srcTurn.turnIndex + 1,
      totalSourceTurns: sourceTurns.length,
      intermediateHops: [],
      reason: `Matched source turn ${srcTurn.turnIndex} via ${exactExec ? 'execHash + dialogHash' : 'dialogHash'} fallback.`,
      sourceTurns,
    };
  }

  // 2. Fallback to userHash only when userPreview >= 12 chars or 2+ consecutive turns match
  for (let i = sourceTurns.length - 1; i >= 0; i--) {
    const srcTurn = sourceTurns[i];
    if (!srcTurn.userPreview) continue;
    const matches = targetByUser.get(srcTurn.userHash);
    if (!matches || matches.length === 0) continue;

    const hasLongPreview = srcTurn.userPreview.length >= 12;
    const hasConsecutiveMatch =
      i > 0 &&
      sourceTurns[i - 1].userPreview.length > 0 &&
      targetByUser.has(sourceTurns[i - 1].userHash);

    if (!hasLongPreview && !hasConsecutiveMatch) {
      continue;
    }

    return {
      tier: 'turn-hash',
      found: true,
      cutTurnIndex: srcTurn.turnIndex,
      sinceTurn: srcTurn.turnIndex + 1,
      totalSourceTurns: sourceTurns.length,
      intermediateHops: [],
      reason: `Matched source turn ${srcTurn.turnIndex} via userHash fallback (${hasLongPreview ? 'length >= 12' : '2+ consecutive turns'}).`,
      sourceTurns,
    };
  }

  return null;
}

/**
 * 4-Tier cascading intersection detector between a source session and target session:
 * Tier 0 (`manual`) -> Tier 1 (`stamp-db`) -> Tier 2 (`stamp-stateless`) -> Tier 3 (`turn-hash`).
 */
export async function detectIntersection(opts: {
  sourceSession: NormalizedSession;
  targetSession: NormalizedSession;
  store?: HandoffStateStore;
  manualSinceTurn?: number;
}): Promise<IntersectionResult> {
  const sourceTurns = extractSessionTurns(opts.sourceSession);
  const targetTurns = extractSessionTurns(opts.targetSession);

  // Tier 0: Manual override
  if (opts.manualSinceTurn !== undefined) {
    const raw = Math.floor(opts.manualSinceTurn);
    const sinceTurn = Math.max(1, Math.min(raw, sourceTurns.length + 1));
    const cutTurnIndex = sinceTurn - 1;
    return {
      tier: 'manual',
      found: sinceTurn > 1,
      cutTurnIndex,
      sinceTurn,
      totalSourceTurns: sourceTurns.length,
      intermediateHops: [],
      reason: `Manual override: starting incremental export at turn ${sinceTurn}.`,
      sourceTurns,
    };
  }

  // Tier 1: State DB
  if (opts.store) {
    const dbMatch = detectTier1Db(
      opts.sourceSession,
      opts.targetSession,
      sourceTurns,
      targetTurns,
      opts.store,
    );
    if (dbMatch) return dbMatch;
  }

  // Tier 2: Stateless stamps + manifest.json
  const statelessMatch = await detectTier2Stateless(
    opts.sourceSession,
    opts.targetSession,
    sourceTurns,
    targetTurns,
  );
  if (statelessMatch) return statelessMatch;

  // Tier 3: Turn-hash fallback
  const hashMatch = detectTier3TurnHash(sourceTurns, targetTurns);
  if (hashMatch) return hashMatch;

  // None found
  return {
    tier: 'none',
    found: false,
    cutTurnIndex: 0,
    sinceTurn: 1,
    totalSourceTurns: sourceTurns.length,
    intermediateHops: [],
    reason: 'No prior handoff intersection detected between source and target sessions.',
    sourceTurns,
  };
}
