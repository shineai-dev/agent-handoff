import type {
  CallStatus,
  Item,
  ItemKind,
  LossEntry,
  NormalizedTool,
  RawNode,
  RawSessionGraph,
} from '../types.js';

const TOOL_MAP: ReadonlyMap<string, NormalizedTool> = new Map([
  ['bash', 'shell'],
  ['exec_command', 'shell'],
  ['run_command', 'shell'],
  ['shell_command', 'shell'],
  ['read', 'read'],
  ['read_file', 'read'],
  ['view_file', 'read'],
  ['write', 'write'],
  ['write_file', 'write'],
  ['write_to_file', 'write'],
  ['edit', 'edit'],
  ['edit_file', 'edit'],
  ['apply_patch', 'edit'],
  ['replace_file_content', 'edit'],
  ['grep', 'search'],
  ['glob', 'search'],
  ['find_by_name', 'search'],
  ['grep_search', 'search'],
]);

const VALID_KINDS: ReadonlySet<string> = new Set<ItemKind>([
  'user',
  'assistant',
  'call',
  'result',
  'notice',
  'compact',
]);

const HARNESS_NOISE_RE = /<(?:system-reminder|command-name|environment_context)\b/i;
const CAVEAT_PREFIX_RE = /^\s*Caveat:/i;

/**
 * Maps a raw agent-specific tool name to a normalized tool category.
 */
export function classifyTool(toolRaw?: string): NormalizedTool {
  if (!toolRaw) return 'other';
  return TOOL_MAP.get(toolRaw.trim().toLowerCase()) ?? 'other';
}

function isHarnessNoise(text: string): boolean {
  return HARNESS_NOISE_RE.test(text) || CAVEAT_PREFIX_RE.test(text);
}

function resolveKind(raw: RawNode): ItemKind {
  if (!VALID_KINDS.has(raw.kind)) {
    return 'notice';
  }
  if (
    (raw.kind === 'user' || raw.kind === 'assistant' || raw.kind === 'notice') &&
    raw.text &&
    isHarnessNoise(raw.text)
  ) {
    return 'notice';
  }
  return raw.kind;
}

function resolveParentId(
  parentId: string | undefined,
  removedParents: ReadonlyMap<string, string | undefined>,
): string | undefined {
  let curr = parentId;
  const visited = new Set<string>();
  while (curr !== undefined && removedParents.has(curr)) {
    if (visited.has(curr)) {
      return undefined;
    }
    visited.add(curr);
    curr = removedParents.get(curr);
  }
  return curr;
}

function buildItem(raw: RawNode, kind: ItemKind): Item {
  const item: Item = {
    id: raw.id,
    kind,
    anchorId: '',
    text: raw.text ?? '',
  };

  if (raw.parentId !== undefined) item.parentId = raw.parentId;
  if (raw.time !== undefined) item.time = raw.time;
  if (raw.thinking !== undefined) item.thinking = raw.thinking;
  if (raw.images !== undefined) item.images = raw.images;
  if (raw.toolRaw !== undefined) item.toolRaw = raw.toolRaw;
  if (raw.input !== undefined) item.input = raw.input;
  if (raw.shell !== undefined) item.shell = raw.shell;
  if (raw.workdir !== undefined) item.workdir = raw.workdir;
  if (raw.callId !== undefined) item.callId = raw.callId;
  if (raw.subagentId !== undefined) item.subagentId = raw.subagentId;
  if (raw.subagentIds !== undefined) item.subagentIds = [...raw.subagentIds];
  if (raw.compactSummary !== undefined) item.compactSummary = raw.compactSummary;
  if (raw.compactCoversCount !== undefined) item.compactCoversCount = raw.compactCoversCount;
  if (raw.compactShadowUntilId !== undefined) item.compactShadowUntilId = raw.compactShadowUntilId;

  if (kind === 'call') {
    item.tool = classifyTool(raw.toolRaw);
    if (raw.result !== undefined) {
      item.result = raw.result;
      item.status = raw.isError ? 'error' : 'ok';
    } else if (raw.isError) {
      item.status = 'error';
    } else if (raw.status === 'interrupted') {
      item.status = 'interrupted';
    } else {
      item.status = 'pending';
    }
  } else if (kind === 'result') {
    const output = raw.result ?? raw.text;
    if (output !== undefined) item.result = output;
    if (!raw.text && raw.result !== undefined) item.text = raw.result;
    item.status = raw.isError ? 'error' : 'ok';
  }

  return item;
}

/**
 * Normalizes a plugin-produced RawSessionGraph into unified Item nodes with
 * deterministic anchors, call/result pairing, and noise classification.
 */
export function normalizeGraph(graph: RawSessionGraph): { nodes: Item[]; losses: LossEntry[] } {
  const losses: LossEntry[] = [];
  const entries = graph.nodes.map((raw) => {
    const kind = resolveKind(raw);
    return { raw, kind, item: buildItem(raw, kind) };
  });

  // Index call items by callId for O(1) pairing (supports multiple calls sharing an ID)
  const callsByCallId = new Map<string, { item: Item; paired: boolean }[]>();
  for (const entry of entries) {
    if (entry.kind === 'call' && entry.item.callId) {
      const list = callsByCallId.get(entry.item.callId) ?? [];
      list.push({ item: entry.item, paired: entry.item.result !== undefined });
      callsByCallId.set(entry.item.callId, list);
    }
  }

  const removedIds = new Set<string>();
  const removedParents = new Map<string, string | undefined>();
  const absorbedCallIdByResultId = new Map<string, string>();

  for (const entry of entries) {
    if (entry.kind !== 'result' || !entry.raw.callId) continue;
    const candidates = callsByCallId.get(entry.raw.callId);
    if (!candidates || candidates.length === 0) continue;

    const target = candidates.find((c) => !c.paired) ?? candidates[0];
    target.paired = true;
    const resultText = entry.raw.result ?? entry.raw.text ?? '';
    const status: CallStatus = entry.raw.isError ? 'error' : 'ok';
    target.item.result = resultText;
    target.item.status = status;

    removedIds.add(entry.raw.id);
    removedParents.set(entry.raw.id, entry.raw.parentId);
    absorbedCallIdByResultId.set(entry.raw.id, target.item.id);
  }

  let compactCount = 0;
  let callCount = 0;
  let itemCount = 0;
  const kept: Item[] = [];

  for (const entry of entries) {
    if (removedIds.has(entry.raw.id)) continue;

    const { item } = entry;
    if (item.compactShadowUntilId !== undefined) {
      item.compactShadowUntilId =
        absorbedCallIdByResultId.get(item.compactShadowUntilId) ?? item.compactShadowUntilId;
    }
    if (item.parentId !== undefined && removedParents.size > 0) {
      const rewired = resolveParentId(item.parentId, removedParents);
      if (rewired !== undefined) {
        item.parentId = rewired;
      } else {
        delete item.parentId;
      }
    }

    if (item.kind === 'compact') {
      item.anchorId = `#compact-${++compactCount}`;
    } else if (item.kind === 'call') {
      item.anchorId = `#call-${++callCount}`;
    } else {
      item.anchorId = `#item-${++itemCount}`;
    }

    kept.push(item);
  }

  return { nodes: kept, losses };
}

function isInterruptedProgressItem(item: Item): boolean {
  if (item.kind === 'user' || item.kind === 'compact') {
    return true;
  }
  if (item.kind === 'assistant') {
    return item.text.trim().length > 0;
  }
  if (item.kind === 'call') {
    return item.status === 'ok' || item.status === 'error';
  }
  return false;
}

/**
 * Reclassifies unpaired mid-session pending calls that are followed later by any
 * user turn, compaction marker, non-empty assistant reply, or paired call to
 * `status: 'interrupted'`, preserving `'pending'` only at the active tail.
 */
export function reconcileInterruptedCalls(items: Item[]): Item[] {
  let hasSubsequentProgress = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.kind === 'call' && item.status === 'pending' && hasSubsequentProgress) {
      item.status = 'interrupted';
    }
    if (isInterruptedProgressItem(item)) {
      hasSubsequentProgress = true;
    }
  }
  return items;
}
