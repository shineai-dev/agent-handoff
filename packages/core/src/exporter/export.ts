import { createHash, randomBytes } from 'node:crypto';
import { copyFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { countLines, createDefaultCompressor } from '../compressor/default.js';
import {
  resolveExportProfile,
  type ExportDetailPreset,
  type ExportProfile,
} from '../config.js';
import type { IncrementalExportMeta } from '../handoff/incremental.js';
import { generateHandoffId } from '../handoff/stamp.js';
import { extractSessionTurns, type TurnFingerprint } from '../handoff/turns.js';
import { ManifestSchema } from '../schemas.js';
import type {
  LossEntry,
  Manifest,
  NormalizedSession,
  OutputCompressor,
  SubagentStatus,
  VerifyReport,
} from '../types.js';
import { buildHandoffPrompt } from './prompt.js';
import { renderHistoryFullWithIndex } from './render-full.js';
import { prependVerifyWarning, renderMainMd } from './render-main.js';
import {
  assetKey,
  collectSessionAssets,
  resolveAssetFilenames,
  verifyBundle,
  type RenderedBundle,
  type RenderedSubagentBundle,
} from './verify.js';

export interface RenderBundleOptions {
  compressor?: OutputCompressor;
  detail?: ExportDetailPreset;
  exportProfile?: ExportProfile;
  rawOutputs?: boolean;
  exportedAt?: string;
  role?: string;
  status?: SubagentStatus;
  incremental?: IncrementalExportMeta;
  turnFingerprints?: TurnFingerprint[];
}

export interface ExportBundleOptions {
  outRoot?: string;
  compressor?: OutputCompressor;
  detail?: ExportDetailPreset;
  exportProfile?: ExportProfile;
  rawOutputs?: boolean;
  exportedAt?: string;
  incremental?: IncrementalExportMeta;
  turnFingerprints?: TurnFingerprint[];
}

export interface ExportResult {
  handoffId: string;
  exportDir: string;
  mainMdPath: string;
  historyFullMdPath: string;
  manifestPath: string;
  prompt: string;
  manifest: Manifest;
  verify: VerifyReport;
}

export type ExportBundleResult = ExportResult;

function sanitizeSlugSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return cleaned || fallback;
}

function extractProjectName(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter((part) => part.length > 0 && !/^[a-zA-Z]:$/.test(part));
  const last = parts[parts.length - 1] ?? '';
  return sanitizeSlugSegment(last, 'project').slice(0, 32);
}

function formatShortId(sessionId: string): string {
  const sanitized = sanitizeSlugSegment(sessionId, 'session');
  if (sanitized.length <= 16) {
    return sanitized;
  }
  const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 4);
  return `${sanitized.slice(0, 8)}-${hash}`;
}

/**
 * Resolves the shared export root directory from `AGENT_HANDOFF_EXPORT_DIR`
 * or `~/.agent-handoff/exports`.
 */
export function defaultExportRoot(): string {
  const override = process.env.AGENT_HANDOFF_EXPORT_DIR?.trim();
  return override && override.length > 0
    ? override
    : path.join(os.homedir(), '.agent-handoff', 'exports');
}

/**
 * Produces a deterministic, filesystem-safe `<agent>-<project>-<shortId>` directory slug.
 */
export function sessionExportSlug(meta: NormalizedSession['meta']): string {
  const agent = sanitizeSlugSegment(meta.agent.toLowerCase(), 'agent').slice(0, 24);
  const project = extractProjectName(meta.cwd);
  const shortId = formatShortId(meta.sessionId);
  return `${agent}-${project}-${shortId}`;
}

const STRUCTURAL_COMMENT_RE = / <!-- ah:(?:user|pending|interrupted):[^\s>]+ -->/g;
const FENCE_RE = /^(`{3,})/;

/**
 * Extracts the body under `## Main Chain` from a rendered `main.md` file,
 * stripping structural verification markers so it can be embedded safely
 * inside a multi-hop merge section.
 */
export function extractMainChainBody(mainMd: string): string {
  const lines = mainMd.split(/\r?\n/);
  const bodyLines: string[] = [];
  let activeFenceLen = 0;
  let capturing = false;

  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = FENCE_RE.exec(trimmed);
    if (fenceMatch) {
      const len = fenceMatch[1].length;
      if (activeFenceLen === 0) {
        activeFenceLen = len;
      } else if (len >= activeFenceLen && trimmed.slice(len).trim() === '') {
        activeFenceLen = 0;
      }
      if (capturing) {
        bodyLines.push(line);
      }
      continue;
    }

    if (activeFenceLen === 0) {
      if (!capturing) {
        if (/^## Main Chain\s*$/.test(line)) {
          capturing = true;
        }
        continue;
      }
      if (/^##\s+/.test(line)) {
        break;
      }
    }

    if (capturing) {
      bodyLines.push(line.replace(STRUCTURAL_COMMENT_RE, ''));
    }
  }

  return bodyLines.join('\n').trim();
}

async function renderSessionBundleInternal(
  session: NormalizedSession,
  compressor: OutputCompressor,
  exportProfile: ExportProfile,
  exportedAt: string,
  role?: string,
  status?: SubagentStatus,
  incremental?: IncrementalExportMeta,
  turnFingerprints?: TurnFingerprint[],
): Promise<RenderedBundle> {
  const assets = collectSessionAssets(session);
  const assetFilenames = resolveAssetFilenames(assets);

  const subagents: RenderedSubagentBundle[] = [];
  for (let i = 0; i < session.subagents.length; i++) {
    const sub = session.subagents[i];
    const nn = String(i + 1).padStart(2, '0');
    const dirName = `${nn}-${sanitizeSlugSegment(sub.id, 'subagent')}`;
    const childBundle = await renderSessionBundleInternal(
      sub.session,
      compressor,
      exportProfile,
      exportedAt,
      sub.role,
      sub.status,
    );
    subagents.push({
      dirName,
      id: sub.id,
      ...(sub.role !== undefined ? { role: sub.role } : {}),
      status: sub.status,
      bundle: childBundle,
    });
  }

  const losses: LossEntry[] = [...session.losses];
  if (!exportProfile.includeThinking) {
    const thinkingCount = session.mainChain.filter(
      (item) => typeof item.thinking === 'string' && item.thinking.trim().length > 0,
    ).length;
    if (thinkingCount > 0) {
      losses.push({
        stage: 'render',
        code: 'THINKING_OMITTED_FROM_MAIN',
        message: `${thinkingCount} thinking block(s) omitted from main.md (preserved in history-full.md)`,
        count: thinkingCount,
      });
    }
  }

  const { markdown: historyFullMd, index: historyFullIndex } = renderHistoryFullWithIndex(
    session,
    assetFilenames,
  );
  const historyFullLines = countLines(historyFullMd);

  let mainMd = await renderMainMd(session, {
    compressor,
    exportProfile,
    exportedAt,
    historyFullLines,
    historyFullIndex,
    subagents: subagents.map((s, idx) => ({
      dirName: s.dirName,
      id: s.id,
      ...(s.role !== undefined ? { role: s.role } : {}),
      ...(session.subagents[idx]?.task !== undefined ? { task: session.subagents[idx].task } : {}),
      status: s.status,
    })),
    losses,
    assetFilenames,
    ...(role !== undefined ? { role } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(incremental !== undefined ? { incremental } : {}),
  });

  const verify = verifyBundle(session, {
    mainMd,
    historyFullMd,
    assets,
    subagents,
  });

  if (!verify.ok) {
    mainMd = prependVerifyWarning(mainMd, verify);
  }

  const manifestHandoff = incremental
    ? {
        handoffId: incremental.handoffId,
        ...(incremental.parentHandoffId !== undefined
          ? { parentHandoffId: incremental.parentHandoffId }
          : {}),
        mode: incremental.mode,
        cutTurnIndex: incremental.cutTurnIndex,
        endTurnIndex: incremental.endTurnIndex,
        ...(incremental.targetAgent !== undefined ? { targetAgent: incremental.targetAgent } : {}),
        ...(incremental.targetSessionId !== undefined
          ? { targetSessionId: incremental.targetSessionId }
          : {}),
        ...(incremental.matchedTier !== undefined ? { matchedTier: incremental.matchedTier } : {}),
        lineage: incremental.lineage,
        ...(turnFingerprints !== undefined
          ? {
              turnFingerprints: turnFingerprints.map((t) => ({
                turnIndex: t.turnIndex,
                userHash: t.userHash,
                dialogHash: t.dialogHash,
                execHash: t.execHash,
                anchorId: t.anchorId,
              })),
            }
          : {}),
      }
    : undefined;

  const manifest: Manifest = ManifestSchema.parse({
    format: 'agent-handoff/1',
    exportedAt,
    source: {
      agent: session.meta.agent,
      sessionId: session.meta.sessionId,
      path: session.meta.sourcePath,
      cwd: session.meta.cwd,
      ...(session.meta.gitBranch !== undefined ? { gitBranch: session.meta.gitBranch } : {}),
      parserVersion: session.meta.parserVersion,
    },
    tree: {
      leaves: session.tree.leaves,
      chosenLeafId: session.tree.chosenLeafId,
      branchCount: session.abandonedBranches.length,
      compactionCount: session.preCompactionHistory.length,
    },
    subagents: subagents.map((s) => ({
      id: s.id,
      ...(s.role !== undefined ? { role: s.role } : {}),
      status: s.status,
      dir: `subagents/${s.dirName}`,
    })),
    ...(session.usage !== undefined ? { usage: session.usage } : {}),
    losses,
    verify,
    ...(manifestHandoff !== undefined ? { handoff: manifestHandoff } : {}),
  });

  return {
    mainMd,
    historyFullMd,
    manifest,
    assets,
    subagents,
  };
}

/**
 * Pure in-memory recursive renderer producing `main.md`, `history-full.md`,
 * `manifest.json`, assets, and nested subagent bundles.
 */
export async function renderSessionBundle(
  session: NormalizedSession,
  opts: RenderBundleOptions = {},
): Promise<RenderedBundle> {
  const compressor = opts.compressor ?? createDefaultCompressor();
  const exportProfile = resolveExportProfile({
    ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
    ...(opts.exportProfile !== undefined ? { exportProfile: opts.exportProfile } : {}),
    ...(opts.rawOutputs !== undefined ? { rawOutputs: opts.rawOutputs } : {}),
  });
  const exportedAt = opts.exportedAt ?? new Date().toISOString();
  const turnFingerprints =
    opts.turnFingerprints ?? (opts.incremental ? extractSessionTurns(session) : undefined);
  return renderSessionBundleInternal(
    session,
    compressor,
    exportProfile,
    exportedAt,
    opts.role,
    opts.status,
    opts.incremental,
    turnFingerprints,
  );
}

async function writeBundleRecursive(targetDir: string, bundle: RenderedBundle): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  const validatedManifest = ManifestSchema.parse(bundle.manifest);

  await Promise.all([
    writeFile(path.join(targetDir, 'main.md'), bundle.mainMd, 'utf8'),
    writeFile(path.join(targetDir, 'history-full.md'), bundle.historyFullMd, 'utf8'),
    writeFile(
      path.join(targetDir, 'manifest.json'),
      `${JSON.stringify(validatedManifest, null, 2)}\n`,
      'utf8',
    ),
  ]);

  if (bundle.assets.length > 0) {
    const assetsDir = path.resolve(targetDir, 'assets');
    await mkdir(assetsDir, { recursive: true });
    const filenameMap = resolveAssetFilenames(bundle.assets);
    for (const asset of bundle.assets) {
      const filename = filenameMap.get(assetKey(asset));
      if (!filename) continue;
      const dest = path.resolve(assetsDir, filename);
      if (!dest.startsWith(`${assetsDir}${path.sep}`)) {
        throw new Error(`Unsafe asset filename resolved outside assets directory: ${filename}`);
      }
      if (asset.data !== undefined) {
        await writeFile(dest, asset.data);
      } else if (asset.sourcePath) {
        try {
          await copyFile(asset.sourcePath, dest);
        } catch {
          // Missing source asset on disk; skip copy without aborting bundle export
        }
      }
    }
  }

  if (bundle.subagents.length > 0) {
    const subagentsDir = path.join(targetDir, 'subagents');
    await mkdir(subagentsDir, { recursive: true });
    for (const sub of bundle.subagents) {
      await writeBundleRecursive(path.join(subagentsDir, sub.dirName), sub.bundle);
    }
  }
}

async function swapDirectoryAtomic(tmpDir: string, targetDir: string): Promise<void> {
  const backupDir = `${targetDir}.old-${randomBytes(6).toString('hex')}`;
  let movedExisting = false;

  try {
    try {
      await rename(targetDir, backupDir);
      movedExisting = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        await rm(targetDir, { recursive: true, force: true });
      }
    }

    await rename(tmpDir, targetDir);
  } catch (err) {
    if (movedExisting) {
      await rename(backupDir, targetDir).catch(() => {});
    }
    throw err;
  } finally {
    if (movedExisting) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/**
 * Renders and atomically writes a recursive session bundle to disk under `outRoot`,
 * replacing any prior export for the same session cleanly.
 */
export async function exportSessionBundle(
  session: NormalizedSession,
  opts: ExportBundleOptions = {},
): Promise<ExportResult> {
  const outRoot = opts.outRoot ?? defaultExportRoot();
  const slug = sessionExportSlug(session.meta);
  const exportDir = path.join(outRoot, slug);
  const turnFingerprints = opts.turnFingerprints ?? extractSessionTurns(session);
  const handoffId = opts.incremental?.handoffId ?? generateHandoffId();
  const incrementalMeta: IncrementalExportMeta = opts.incremental
    ? {
        ...opts.incremental,
        handoffId,
        lineage:
          opts.incremental.lineage.length > 0
            ? opts.incremental.lineage
            : [
                {
                  handoffId,
                  sourceAgent: session.meta.agent,
                  sourceSessionId: session.meta.sessionId,
                  startTurn: opts.incremental.sinceTurn,
                  endTurn: opts.incremental.endTurnIndex,
                  exportDir,
                },
              ],
      }
    : {
        handoffId,
        mode: 'full',
        cutTurnIndex: 0,
        sinceTurn: 1,
        endTurnIndex: turnFingerprints.length,
        lineage: [
          {
            handoffId,
            sourceAgent: session.meta.agent,
            sourceSessionId: session.meta.sessionId,
            startTurn: 1,
            endTurn: turnFingerprints.length,
            exportDir,
          },
        ],
      };

  const bundle = await renderSessionBundle(session, {
    ...(opts.compressor !== undefined ? { compressor: opts.compressor } : {}),
    ...(opts.detail !== undefined ? { detail: opts.detail } : {}),
    ...(opts.exportProfile !== undefined ? { exportProfile: opts.exportProfile } : {}),
    ...(opts.rawOutputs !== undefined ? { rawOutputs: opts.rawOutputs } : {}),
    ...(opts.exportedAt !== undefined ? { exportedAt: opts.exportedAt } : {}),
    incremental: incrementalMeta,
    turnFingerprints,
  });

  await mkdir(outRoot, { recursive: true });
  const tmpDir = `${exportDir}.tmp-${randomBytes(6).toString('hex')}`;

  try {
    await writeBundleRecursive(tmpDir, bundle);
    await swapDirectoryAtomic(tmpDir, exportDir);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }

  const prompt = buildHandoffPrompt({
    agent: session.meta.agent,
    cwd: session.meta.cwd,
    exportDir,
    subagentCount: bundle.subagents.length,
    hasCompaction: session.preCompactionHistory.length > 0,
    handoffId: incrementalMeta.handoffId,
    sourceSessionId: session.meta.sessionId,
    startTurn: incrementalMeta.sinceTurn,
    endTurn: incrementalMeta.endTurnIndex,
    mode: incrementalMeta.mode,
    cutTurnIndex: incrementalMeta.cutTurnIndex,
    ...(incrementalMeta.parentHandoffId !== undefined
      ? { parentHandoffId: incrementalMeta.parentHandoffId }
      : {}),
    ...(incrementalMeta.targetAgent !== undefined
      ? { targetAgent: incrementalMeta.targetAgent }
      : {}),
    ...(incrementalMeta.intermediateSegments && incrementalMeta.intermediateSegments.length > 0
      ? {
          intermediateAgents: [
            ...new Set(incrementalMeta.intermediateSegments.map((s) => s.sourceAgent)),
          ],
        }
      : {}),
  });

  return {
    handoffId: incrementalMeta.handoffId,
    exportDir,
    mainMdPath: path.join(exportDir, 'main.md'),
    historyFullMdPath: path.join(exportDir, 'history-full.md'),
    manifestPath: path.join(exportDir, 'manifest.json'),
    prompt,
    manifest: bundle.manifest,
    verify: bundle.manifest.verify,
  };
}
