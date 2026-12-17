import path from 'node:path';
import type {
  AssetRef,
  Item,
  Manifest,
  NormalizedSession,
  SubagentStatus,
  VerifyCheck,
  VerifyReport,
} from '../types.js';

export interface RenderedSubagentBundle {
  dirName: string;
  id: string;
  role?: string;
  status: SubagentStatus;
  bundle: RenderedBundle;
}

export interface RenderedBundle {
  mainMd: string;
  historyFullMd: string;
  manifest: Manifest;
  assets: AssetRef[];
  subagents: RenderedSubagentBundle[];
}

const USER_MARKER_RE = /^### 👤 User(?: \[R\d+\])?(?: · [^\r\n]*)? <!-- ah:user:([^\s>]+) -->\r?$/;
const PENDING_MARKER_RE = /^> ⚠️ \*\*未完成\*\*[^\r\n]*<!-- ah:pending:([^\s>]+) -->\r?$/;
const FENCE_RE = /^(`{3,})/;

/**
 * Strips any leading `#` from an anchor ID, falling back when empty.
 */
export function normalizeAnchor(anchorId: string | undefined, fallback: string): string {
  const cleaned = (anchorId ?? '').trim().replace(/^#/, '');
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * Computes deterministic, collision-free anchor IDs (without leading `#`)
 * for every item in a chain, falling back consistently when `item.anchorId` is empty.
 */
export function resolveChainAnchors(items: Item[]): string[] {
  let compactCounter = 0;
  let callCounter = 0;
  let itemCounter = 0;
  const used = new Set<string>();

  return items.map((item) => {
    const fallback =
      item.kind === 'compact'
        ? `compact-${++compactCounter}`
        : item.kind === 'call'
          ? `call-${++callCounter}`
          : `item-${++itemCounter}`;
    const base = normalizeAnchor(item.anchorId, fallback);
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix++;
    }
    used.add(candidate);
    return candidate;
  });
}

/**
 * Computes a stable deduplication key for an AssetRef.
 */
export function assetKey(asset: AssetRef): string {
  return asset.id || `${asset.filename}:${asset.mimeType}`;
}

/**
 * Collects unique AssetRefs across a session's mainChain, preCompactionHistory,
 * and abandonedBranches (excluding subagent sessions, which are isomorphic).
 */
export function collectSessionAssets(session: NormalizedSession): AssetRef[] {
  const seen = new Map<string, AssetRef>();
  const addImages = (images?: AssetRef[]) => {
    if (!images) return;
    for (const img of images) {
      const key = assetKey(img);
      if (!seen.has(key)) {
        seen.set(key, img);
      }
    }
  };

  for (const item of session.mainChain) {
    addImages(item.images);
  }
  for (const seg of session.preCompactionHistory) {
    for (const item of seg.items) {
      addImages(item.images);
    }
  }
  for (const branch of session.abandonedBranches) {
    for (const item of branch.items) {
      addImages(item.images);
    }
  }

  return [...seen.values()];
}

function sanitizeAssetBasename(rawFilename: string | undefined): string {
  const normalized = (rawFilename ?? '').replace(/\\/g, '/');
  const rawBase = path.posix.basename(normalized).trim();
  if (rawBase === '' || rawBase === '.' || rawBase === '..') {
    return 'asset';
  }
  const safeBase = rawBase.replace(/[^a-zA-Z0-9._-]/g, '_');
  if (safeBase === '' || /^\.+$/.test(safeBase)) {
    return 'asset';
  }
  return safeBase;
}

/**
 * Maps each AssetRef key to a collision-free, traversal-safe filename under `assets/`.
 */
export function resolveAssetFilenames(assets: AssetRef[]): Map<string, string> {
  const result = new Map<string, string>();
  const used = new Set<string>();

  for (const asset of assets) {
    const key = assetKey(asset);
    if (result.has(key)) continue;

    const safeBase = sanitizeAssetBasename(asset.filename || asset.id);
    let candidate = safeBase;

    if (used.has(candidate)) {
      const safeId = (asset.id || 'img').replace(/[^a-zA-Z0-9_-]/g, '_') || 'img';
      candidate = `${safeId}-${safeBase}`;
    }

    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${suffix}-${safeBase}`;
      suffix++;
    }

    used.add(candidate);
    result.set(key, candidate);
  }

  return result;
}

/**
 * Formats Markdown image links pointing into the bundle's `assets/` directory.
 */
export function formatImageLinks(
  images: AssetRef[] | undefined,
  assetFilenames: Map<string, string>,
): string[] {
  if (!images || images.length === 0) return [];
  return images.map((img) => {
    const file = assetFilenames.get(assetKey(img)) ?? sanitizeAssetBasename(img.filename || img.id);
    return `![${img.filename}](assets/${file})`;
  });
}

function extractStructuralMarkers(mainMd: string): {
  userMarkers: string[];
  pendingMarkers: string[];
} {
  const userMarkers: string[] = [];
  const pendingMarkers: string[] = [];
  let activeFenceLen = 0;
  let inIntermediateSection = false;

  for (const line of mainMd.split('\n')) {
    const trimmed = line.trimStart();
    const fenceMatch = FENCE_RE.exec(trimmed);
    if (fenceMatch) {
      const len = fenceMatch[1].length;
      if (activeFenceLen === 0) {
        activeFenceLen = len;
        continue;
      }
      if (len >= activeFenceLen && trimmed.slice(len).trim() === '') {
        activeFenceLen = 0;
        continue;
      }
    }
    if (activeFenceLen > 0) continue;

    if (/^## 中间跳新增进展（自动合并）\r?$/.test(line)) {
      inIntermediateSection = true;
      continue;
    }
    if (inIntermediateSection) {
      if (/^## Main Chain\r?$/.test(line)) {
        inIntermediateSection = false;
      }
      continue;
    }

    const userMatch = USER_MARKER_RE.exec(line);
    if (userMatch) {
      userMarkers.push(userMatch[1]);
      continue;
    }

    const pendingMatch = PENDING_MARKER_RE.exec(line);
    if (pendingMatch) {
      pendingMarkers.push(pendingMatch[1]);
    }
  }

  return { userMarkers, pendingMarkers };
}

/**
 * Verifies consistency between a NormalizedSession and its rendered bundle.
 */
export function verifyBundle(
  session: NormalizedSession,
  bundle: Pick<RenderedBundle, 'mainMd' | 'historyFullMd' | 'assets' | 'subagents'>,
): VerifyReport {
  const anchors = resolveChainAnchors(session.mainChain);
  const expectedUserIds = session.mainChain
    .filter((item) => item.kind === 'user')
    .map((item) => encodeURIComponent(item.id));

  const expectedPendingAnchors: string[] = [];
  for (let i = 0; i < session.mainChain.length; i++) {
    const item = session.mainChain[i];
    if (item.kind === 'call' && item.status === 'pending') {
      expectedPendingAnchors.push(encodeURIComponent(anchors[i]));
    }
  }

  const { userMarkers, pendingMarkers } = extractStructuralMarkers(bundle.mainMd);
  const actualUserSet = new Set(userMarkers);
  const actualPendingSet = new Set(pendingMarkers);

  const usersPassed =
    expectedUserIds.length === userMarkers.length &&
    expectedUserIds.every((id) => actualUserSet.has(id));

  const pendingPassed =
    expectedPendingAnchors.length === pendingMarkers.length &&
    expectedPendingAnchors.every((anchor) => actualPendingSet.has(anchor));

  const expectedSubagents = session.subagents.length;
  const actualSubagents = bundle.subagents.length;

  const expectedAssets = collectSessionAssets(session).length;
  const actualAssets = bundle.assets.length;

  const checks: VerifyCheck[] = [
    {
      name: 'user_count',
      passed: usersPassed,
      expected: expectedUserIds.length,
      actual: userMarkers.length,
      ...(!usersPassed
        ? {
            message: `Expected ${expectedUserIds.length} rendered user marker(s) in main.md, found ${userMarkers.length}`,
          }
        : {}),
    },
    {
      name: 'pending_calls',
      passed: pendingPassed,
      expected: expectedPendingAnchors.length,
      actual: pendingMarkers.length,
      ...(!pendingPassed
        ? {
            message: `Expected ${expectedPendingAnchors.length} pending call marker(s) in main.md, found ${pendingMarkers.length}`,
          }
        : {}),
    },
    {
      name: 'subagent_count',
      passed: expectedSubagents === actualSubagents,
      expected: expectedSubagents,
      actual: actualSubagents,
      ...(expectedSubagents !== actualSubagents
        ? { message: `Expected ${expectedSubagents} subagent(s), found ${actualSubagents}` }
        : {}),
    },
    {
      name: 'asset_count',
      passed: expectedAssets === actualAssets,
      expected: expectedAssets,
      actual: actualAssets,
      ...(expectedAssets !== actualAssets
        ? { message: `Expected ${expectedAssets} unique asset(s), found ${actualAssets}` }
        : {}),
    },
  ];

  return {
    ok: checks.every((c) => c.passed),
    checks,
  };
}
