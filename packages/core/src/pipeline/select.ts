import type { BranchRecord, Item, LossEntry } from '../types.js';

export interface SelectResult {
  mainChain: Item[];
  abandonedBranches: BranchRecord[];
  leaves: string[];
  chosenLeafId: string;
  losses: LossEntry[];
}

function parseTimestamp(time?: string): number {
  if (!time || time.trim() === '') return -Infinity;
  const ms = Date.parse(time);
  return Number.isNaN(ms) ? -Infinity : ms;
}

function pickLatestNodeId(candidateIds: string[], idMap: ReadonlyMap<string, Item>): string {
  let bestId = candidateIds[0];
  let bestTime = -Infinity;

  for (const id of candidateIds) {
    const ts = parseTimestamp(idMap.get(id)?.time);
    if (ts >= bestTime) {
      bestTime = ts;
      bestId = id;
    }
  }

  return bestId;
}

/**
 * Builds the session tree from normalized items, selects the active leaf,
 * backtracks the main chain, and collects discarded branches.
 */
export function selectMainChain(nodes: Item[], preferredLeafId?: string): SelectResult {
  if (nodes.length === 0) {
    return {
      mainChain: [],
      abandonedBranches: [],
      leaves: [],
      chosenLeafId: '',
      losses: [],
    };
  }

  const working = nodes.map((node) => ({ ...node }));
  if (working.every((node) => !node.parentId) && working.length > 1) {
    for (let i = 1; i < working.length; i++) {
      working[i].parentId = working[i - 1].id;
    }
  }

  const idMap = new Map<string, Item>();
  for (const node of working) {
    idMap.set(node.id, node);
  }

  const hasChild = new Set<string>();
  for (const node of working) {
    if (node.parentId && idMap.has(node.parentId) && node.parentId !== node.id) {
      hasChild.add(node.parentId);
    }
  }

  let leaves = working.filter((node) => !hasChild.has(node.id)).map((node) => node.id);
  if (leaves.length === 0) {
    // Pure cycle with no external leaves: fall back to latest node in input/time order
    leaves = [pickLatestNodeId(working.map((node) => node.id), idMap)];
  }

  const chosenLeafId =
    preferredLeafId !== undefined && idMap.has(preferredLeafId)
      ? preferredLeafId
      : pickLatestNodeId(leaves, idMap);

  let cycleCount = 0;
  const mainReversed: Item[] = [];
  const visitedMain = new Set<string>();
  let currId: string | undefined = chosenLeafId;

  while (currId !== undefined) {
    if (visitedMain.has(currId)) {
      cycleCount++;
      break;
    }
    const item = idMap.get(currId);
    if (!item) break;
    visitedMain.add(currId);
    mainReversed.push(item);
    currId = item.parentId;
  }

  const mainChain = mainReversed.reverse();
  const mainIds = new Set(mainChain.map((item) => item.id));
  const abandonedBranches: BranchRecord[] = [];

  for (const leafId of leaves) {
    if (leafId === chosenLeafId || mainIds.has(leafId)) continue;

    const branchReversed: Item[] = [];
    const visitedBranch = new Set<string>();
    let forkPointId: string | undefined;
    let branchCurrId: string | undefined = leafId;

    while (branchCurrId !== undefined) {
      if (mainIds.has(branchCurrId)) {
        forkPointId = branchCurrId;
        break;
      }
      if (visitedBranch.has(branchCurrId)) {
        cycleCount++;
        break;
      }
      const item = idMap.get(branchCurrId);
      if (!item) break;
      visitedBranch.add(branchCurrId);
      branchReversed.push(item);
      branchCurrId = item.parentId;
    }

    abandonedBranches.push({
      id: `branch-${abandonedBranches.length + 1}`,
      leafId,
      ...(forkPointId !== undefined ? { forkPointId } : {}),
      messageCount: branchReversed.length,
      items: branchReversed.reverse(),
    });
  }

  const losses: LossEntry[] = [];
  if (cycleCount > 0) {
    losses.push({
      stage: 'select',
      code: 'CYCLE_DETECTED',
      message: 'Detected cycle in node parent pointers and terminated traversal',
      count: cycleCount,
    });
  }

  return {
    mainChain,
    abandonedBranches,
    leaves,
    chosenLeafId,
    losses,
  };
}
