import type { NormalizedSession, RawSessionGraph } from '../types.js';
import {
  linkSubagentCalls,
  mergeSubagents,
  splitCompactionHistory,
  type MergeOptions,
} from './merge.js';
import { normalizeGraph, reconcileInterruptedCalls } from './normalize.js';
import { selectMainChain } from './select.js';

function mergeSessionRecursive(
  graph: RawSessionGraph,
  opts: MergeOptions | undefined,
  seenSessionIds: ReadonlySet<string>,
): NormalizedSession {
  const { nodes, losses: normalizeLosses } = normalizeGraph(graph);
  const {
    mainChain: rawMainChain,
    abandonedBranches,
    leaves,
    chosenLeafId,
    losses: selectLosses,
  } = selectMainChain(nodes, opts?.preferredLeafId);

  reconcileInterruptedCalls(rawMainChain);
  const { mainChain, preCompactionHistory } = splitCompactionHistory(rawMainChain);
  reconcileInterruptedCalls(mainChain);
  for (const seg of preCompactionHistory) {
    reconcileInterruptedCalls(seg.items);
  }
  for (const branch of abandonedBranches) {
    reconcileInterruptedCalls(branch.items);
  }
  const { subagents, losses: mergeLosses } = mergeSubagents(
    graph.subagents ?? [],
    opts,
    seenSessionIds,
    mergeSessionRecursive,
  );
  linkSubagentCalls(mainChain, preCompactionHistory, subagents);

  return {
    meta: graph.meta,
    mainChain,
    preCompactionHistory,
    abandonedBranches,
    subagents,
    tree: {
      leaves,
      chosenLeafId,
      nodeCount: nodes.length,
    },
    ...(graph.usage !== undefined ? { usage: graph.usage } : {}),
    losses: [
      ...(graph.losses ?? []),
      ...normalizeLosses,
      ...selectLosses,
      ...mergeLosses,
    ],
  };
}

/**
 * Runs pipeline Steps 3-5 (Normalize, Select, Merge) recursively to produce
 * a complete NormalizedSession from a RawSessionGraph.
 */
export function mergeSession(graph: RawSessionGraph, opts?: MergeOptions): NormalizedSession {
  const seen = new Set<string>();
  if (graph.meta.sessionId) {
    seen.add(graph.meta.sessionId);
  }
  return mergeSessionRecursive(graph, opts, seen);
}
