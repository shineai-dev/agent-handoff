import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  createCompressorFromConfig,
  DEFAULT_CONFIG,
  defaultExportRoot,
  detectIntersection,
  detectRtk,
  ExportDetailModeSchema,
  exportSessionBundle,
  ExportToolCallsModeSchema,
  ExportToolOutputsModeSchema,
  getExportPreset,
  HandoffConfigSchema,
  HandoffStateStore,
  renderSessionBundle,
  resolveExportProfile,
  saveConfig,
  type ExportDetailMode,
  type ExportProfile,
  type HandoffConfig,
  type OutputCompressor,
  type PluginRegistry,
} from '@agent-handoff/core';
import { isNotFoundError, SessionCache } from './cache.js';
import { recordExportedHandoff, resolveIncrementalPlan } from './incremental.js';

export interface HttpAppOptions {
  registry: PluginRegistry;
  token: string;
  staticDir?: string;
  exportRoot?: string;
  compressor?: OutputCompressor;
  config?: HandoffConfig;
  configPath?: string;
  cache?: SessionCache;
  stateStore?: HandoffStateStore;
  stateDbPath?: string;
}

function cloneConfig(config: HandoffConfig): HandoffConfig {
  return {
    ...(config.exportDir !== undefined ? { exportDir: config.exportDir } : {}),
    export: {
      detail: config.export.detail,
      profile: { ...config.export.profile },
      rawOutputs: config.export.rawOutputs,
    },
    compressor: {
      ...config.compressor,
      externalCommand: [...config.compressor.externalCommand],
    },
  };
}

export interface StartedHttpServer {
  url: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

const PartialExportProfileSchema = z.object({
  preset: ExportDetailModeSchema.optional(),
  toolCalls: ExportToolCallsModeSchema.optional(),
  toolOutputs: ExportToolOutputsModeSchema.optional(),
  includeFailedCalls: z.boolean().optional(),
  includeThinking: z.boolean().optional(),
  includeNotices: z.boolean().optional(),
  onlyFinalAssistant: z.boolean().optional(),
});

const HandoffModeSchema = z.enum(['full', 'incremental']);

const BindingPutSchema = z.object({
  agentA: z.string().trim().min(1),
  sessionA: z.string().trim().min(1),
  agentB: z.string().trim().min(1),
  sessionB: z.string().trim().min(1),
});

function parsePositiveIntParam(raw: string | undefined): number | null | undefined {
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return null;
  }
  return parsed;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function extractHostname(hostHeader: string): string | null {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith('[')) {
    const match = /^(\[[^\]]+\])(?::\d+)?$/.exec(trimmed);
    return match ? match[1] : null;
  }
  const match = /^([^:\s/@]+)(?::\d+)?$/.exec(trimmed);
  return match ? match[1] : null;
}

function constantTimeTokenMatch(expected: string, provided: string | undefined): boolean {
  if (!expected || !provided) {
    return false;
  }
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

function extractRequestToken(
  authHeader: string | undefined,
  handoffHeader: string | undefined,
  queryToken: string | undefined,
): string | undefined {
  if (authHeader) {
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (bearerMatch) {
      return bearerMatch[1].trim();
    }
  }
  if (handoffHeader !== undefined && handoffHeader.length > 0) {
    return handoffHeader;
  }
  if (queryToken !== undefined && queryToken.length > 0) {
    return queryToken;
  }
  return undefined;
}

function isContainedPath(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function resolveStaticFile(staticDir: string, reqPath: string): Promise<string | null> {
  if (reqPath.includes('\0')) {
    return null;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(reqPath);
  } catch {
    return null;
  }
  if (decodedPath.includes('\0')) {
    return null;
  }

  const normalizedSegments = decodedPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const relativeTarget = normalizedSegments.length === 0 ? 'index.html' : normalizedSegments;
  const resolvedRoot = path.resolve(staticDir);
  let candidate = path.resolve(resolvedRoot, relativeTarget);

  if (!isContainedPath(resolvedRoot, candidate)) {
    return null;
  }

  const realRoot = await realpath(resolvedRoot).catch(() => resolvedRoot);

  let st;
  try {
    st = await stat(candidate);
  } catch {
    return null;
  }

  if (st.isDirectory()) {
    candidate = path.resolve(candidate, 'index.html');
    if (!isContainedPath(resolvedRoot, candidate)) {
      return null;
    }
    try {
      st = await stat(candidate);
    } catch {
      return null;
    }
  }

  if (!st.isFile()) {
    return null;
  }

  const realCandidate = await realpath(candidate).catch(() => null);
  if (!realCandidate || !isContainedPath(realRoot, realCandidate)) {
    return null;
  }

  return realCandidate;
}

function isRefreshParam(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

/**
 * Creates a guarded Hono HTTP application exposing session APIs and optional static Web UI assets.
 */
export function createHttpApp(opts: HttpAppOptions): Hono {
  const app = new Hono();
  let activeConfig: HandoffConfig = cloneConfig(opts.config ?? DEFAULT_CONFIG);
  let activeCompressor: OutputCompressor =
    opts.compressor ?? createCompressorFromConfig(activeConfig);
  const cache =
    opts.cache ??
    new SessionCache(opts.registry, { compressor: activeCompressor });
  const stateStore =
    opts.stateStore ??
    new HandoffStateStore(opts.stateDbPath ?? ':memory:');

  // 1. Host header guard against DNS rebinding / external host access
  app.use('*', async (c, next) => {
    const rawHost = c.req.header('host');
    const hostname =
      rawHost !== undefined ? extractHostname(rawHost) : new URL(c.req.url).hostname.toLowerCase();
    if (!hostname || !ALLOWED_HOSTS.has(hostname)) {
      return c.json({ error: 'Forbidden' }, 403);
    }
    await next();
  });

  // 2. Bearer / header / query token guard on all /api/* routes
  app.use('/api/*', async (c, next) => {
    const provided = extractRequestToken(
      c.req.header('authorization'),
      c.req.header('x-handoff-token'),
      c.req.query('token'),
    );
    if (!constantTimeTokenMatch(opts.token, provided)) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    await next();
  });

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.get('/api/config', async (c) => {
    const rtk = await detectRtk(activeConfig.compressor.rtkPath);
    return c.json({ config: activeConfig, rtk });
  });

  app.put('/api/config', async (c) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await c.req.text());
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return c.json({ error: 'Request body must be a JSON object' }, 400);
    }

    const validated = HandoffConfigSchema.safeParse(parsed);
    if (!validated.success) {
      return c.json({ error: validated.error.message }, 400);
    }

    const saved = await saveConfig(validated.data, opts.configPath);
    activeConfig = saved;
    activeCompressor = createCompressorFromConfig(saved);
    cache.setCompressor(activeCompressor);

    const rtk = await detectRtk(saved.compressor.rtkPath);
    return c.json({ config: saved, rtk });
  });

  app.get('/api/plugins', async (c) => {
    const plugins = await opts.registry.listPlugins();
    return c.json({
      plugins,
      loadErrors: opts.registry.loadErrors,
    });
  });

  app.get('/api/projects', async (c) => {
    const agent = c.req.query('agent') || undefined;
    const refresh = isRefreshParam(c.req.query('refresh'));
    const projects = await cache.listProjects({ agent, refresh });
    return c.json({ projects });
  });

  app.get('/api/sessions', async (c) => {
    const agent = c.req.query('agent') || undefined;
    const cwd = c.req.query('cwd') || undefined;
    const q = c.req.query('q') || undefined;
    const limitRaw = c.req.query('limit');
    const refresh = isRefreshParam(c.req.query('refresh'));

    let limit: number | undefined;
    if (limitRaw !== undefined && limitRaw.length > 0) {
      const parsed = Number(limitRaw);
      if (!Number.isInteger(parsed) || parsed < 0) {
        return c.json({ error: 'Invalid limit parameter' }, 400);
      }
      limit = parsed;
    }

    const sessions = await cache.listSessions({
      agent,
      cwd,
      query: q,
      limit,
      refresh,
    });
    return c.json({ sessions });
  });

  app.post('/api/refresh', async (c) => {
    cache.clear();
    const [sessions, projects] = await Promise.all([
      cache.listSessions(),
      cache.listProjects(),
    ]);
    return c.json({
      ok: true,
      sessionCount: sessions.length,
      projectCount: projects.length,
    });
  });

  app.get('/api/bindings', (c) => {
    const agent = c.req.query('agent') || undefined;
    const sessionId = c.req.query('sessionId') || undefined;
    return c.json({
      bindings: stateStore.listBindings({ agent, sessionId }),
    });
  });

  app.put('/api/bindings', async (c) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await c.req.text());
    } catch {
      return c.json({ error: 'Invalid JSON request body' }, 400);
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return c.json({ error: 'Request body must be a JSON object' }, 400);
    }

    const validated = BindingPutSchema.safeParse(parsed);
    if (!validated.success) {
      return c.json({ error: validated.error.message }, 400);
    }

    const { agentA, sessionA, agentB, sessionB } = validated.data;
    if (agentA === agentB && sessionA === sessionB) {
      return c.json({ error: 'Cannot bind a session to itself' }, 400);
    }

    const binding = stateStore.upsertBinding(
      { agent: agentA, sessionId: sessionA },
      { agent: agentB, sessionId: sessionB },
    );
    return c.json({ binding });
  });

  app.delete('/api/bindings', async (c) => {
    let agent = c.req.query('agent');
    let sessionId = c.req.query('sessionId');
    let targetAgent = c.req.query('targetAgent');

    const rawBody = await c.req.text();
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'Invalid JSON request body' }, 400);
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return c.json({ error: 'Request body must be a JSON object' }, 400);
      }
      const record = parsed as Record<string, unknown>;
      if (record.agent !== undefined) {
        if (typeof record.agent !== 'string') {
          return c.json({ error: 'agent must be a string' }, 400);
        }
        agent = record.agent;
      }
      if (record.sessionId !== undefined) {
        if (typeof record.sessionId !== 'string') {
          return c.json({ error: 'sessionId must be a string' }, 400);
        }
        sessionId = record.sessionId;
      }
      if (record.targetAgent !== undefined) {
        if (typeof record.targetAgent !== 'string') {
          return c.json({ error: 'targetAgent must be a string' }, 400);
        }
        targetAgent = record.targetAgent;
      }
    }

    if (!agent || agent.trim().length === 0 || !sessionId || sessionId.trim().length === 0) {
      return c.json({ error: 'agent and sessionId are required' }, 400);
    }

    const cleanTargetAgent =
      targetAgent !== undefined && targetAgent.trim().length > 0 ? targetAgent.trim() : undefined;
    const removed = stateStore.removeBinding(
      { agent: agent.trim(), sessionId: sessionId.trim() },
      cleanTargetAgent,
    );
    return c.json({ removed });
  });

  app.get('/api/sessions/:agent/:id/intersection', async (c) => {
    const agent = c.req.param('agent');
    const id = c.req.param('id');
    const targetAgent = c.req.query('targetAgent')?.trim();
    const targetSessionId = c.req.query('targetSessionId')?.trim();

    if (!targetAgent || !targetSessionId) {
      return c.json({ error: 'targetAgent and targetSessionId query parameters are required' }, 400);
    }

    const manualSinceTurn = parsePositiveIntParam(c.req.query('sinceTurn'));
    if (manualSinceTurn === null) {
      return c.json({ error: 'Invalid sinceTurn parameter' }, 400);
    }

    try {
      const [sourceSession, targetSession] = await Promise.all([
        cache.getSession(agent, id),
        cache.getSession(targetAgent, targetSessionId),
      ]);
      const result = await detectIntersection({
        sourceSession,
        targetSession,
        store: stateStore,
        manualSinceTurn,
      });
      return c.json({
        tier: result.tier,
        found: result.found,
        cutTurnIndex: result.cutTurnIndex,
        sinceTurn: result.sinceTurn,
        totalSourceTurns: result.totalSourceTurns,
        matchedHandoffId: result.matchedHandoffId,
        parentHandoffId: result.parentHandoffId,
        intermediateHops: result.intermediateHops,
        reason: result.reason,
        sourceTurns: result.sourceTurns.map((t) => ({
          turnIndex: t.turnIndex,
          anchorId: t.anchorId,
          userPreview: t.userPreview,
        })),
      });
    } catch (err) {
      if (isNotFoundError(err)) {
        return c.json({ error: err instanceof Error ? err.message : 'Not found' }, 404);
      }
      throw err;
    }
  });

  app.get('/api/sessions/:agent/:id', async (c) => {
    const agent = c.req.param('agent');
    const id = c.req.param('id');
    const detailRaw = c.req.query('detail');
    const targetAgent = c.req.query('targetAgent')?.trim() || undefined;
    const targetSessionId = c.req.query('targetSessionId')?.trim() || undefined;
    const modeRaw = c.req.query('mode');

    if ((targetAgent !== undefined) !== (targetSessionId !== undefined)) {
      return c.json({ error: 'targetAgent and targetSessionId must be provided together' }, 400);
    }

    let mode: 'full' | 'incremental' | undefined;
    if (modeRaw !== undefined && modeRaw.length > 0) {
      const parsedMode = HandoffModeSchema.safeParse(modeRaw);
      if (!parsedMode.success) {
        return c.json({ error: 'Invalid mode parameter' }, 400);
      }
      mode = parsedMode.data;
    }

    const manualSinceTurn = parsePositiveIntParam(c.req.query('sinceTurn'));
    if (manualSinceTurn === null) {
      return c.json({ error: 'Invalid sinceTurn parameter' }, 400);
    }

    let exportProfile: ExportProfile;
    if (detailRaw !== undefined && detailRaw.length > 0) {
      const parsed = ExportDetailModeSchema.safeParse(detailRaw);
      if (!parsed.success) {
        return c.json({ error: 'Invalid detail parameter' }, 400);
      }
      exportProfile =
        parsed.data === 'custom' ? activeConfig.export.profile : getExportPreset(parsed.data);
    } else {
      exportProfile = activeConfig.export.profile;
    }

    const shouldUseIncrementalPreview =
      mode !== 'full' &&
      ((targetAgent !== undefined && targetSessionId !== undefined) || manualSinceTurn !== undefined);

    try {
      if (shouldUseIncrementalPreview) {
        const [sourceSession, targetSession, compressedOutputs] = await Promise.all([
          cache.getSession(agent, id),
          targetAgent && targetSessionId
            ? cache.getSession(targetAgent, targetSessionId)
            : Promise.resolve(undefined),
          cache.getCompressedOutputs(agent, id),
        ]);
        const plan = await resolveIncrementalPlan({
          sourceSession,
          targetSession,
          store: stateStore,
          cache,
          exportProfile,
          compressor: activeCompressor,
          mode: mode ?? 'incremental',
          manualSinceTurn,
        });
        const bundle = await renderSessionBundle(plan.effectiveSession, {
          compressor: activeCompressor,
          exportProfile,
          incremental: plan.incremental,
          turnFingerprints: plan.sourceTurns,
        });
        return c.json({
          session: sourceSession,
          mainMd: bundle.mainMd,
          manifest: bundle.manifest,
          compressedOutputs,
          exportProfile,
          ...(plan.intersection
            ? {
                intersection: {
                  tier: plan.intersection.tier,
                  found: plan.intersection.found,
                  cutTurnIndex: plan.intersection.cutTurnIndex,
                  sinceTurn: plan.intersection.sinceTurn,
                  totalSourceTurns: plan.intersection.totalSourceTurns,
                  matchedHandoffId: plan.intersection.matchedHandoffId,
                  intermediateHops: plan.intersection.intermediateHops,
                  reason: plan.intersection.reason,
                  sourceTurns: plan.intersection.sourceTurns.map((t) => ({
                    turnIndex: t.turnIndex,
                    anchorId: t.anchorId,
                    userPreview: t.userPreview,
                  })),
                },
              }
            : {}),
        });
      }

      const { session, bundle, compressedOutputs } = await cache.getRendered(agent, id, {
        exportProfile,
      });
      return c.json({
        session,
        mainMd: bundle.mainMd,
        manifest: bundle.manifest,
        compressedOutputs,
        exportProfile,
      });
    } catch (err) {
      if (isNotFoundError(err)) {
        return c.json({ error: err instanceof Error ? err.message : 'Not found' }, 404);
      }
      throw err;
    }
  });

  app.post('/api/sessions/:agent/:id/export', async (c) => {
    const agent = c.req.param('agent');
    const id = c.req.param('id');

    let bodyOutRoot: string | undefined;
    let bodyDetail: ExportDetailMode | undefined;
    let bodyExportProfile: Partial<ExportProfile> | undefined;
    let bodyRawOutputs: boolean | undefined;
    let bodyTargetAgent: string | undefined;
    let bodyTargetSessionId: string | undefined;
    let bodyMode: 'full' | 'incremental' | undefined;
    let bodySinceTurn: number | undefined;
    const rawBody = await c.req.text();
    if (rawBody.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return c.json({ error: 'Invalid JSON request body' }, 400);
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return c.json({ error: 'Request body must be a JSON object' }, 400);
      }
      const record = parsed as Record<string, unknown>;
      const candidateOutRoot = record.outRoot;
      if (candidateOutRoot !== undefined) {
        if (typeof candidateOutRoot !== 'string' || candidateOutRoot.trim().length === 0) {
          return c.json({ error: 'outRoot must be a non-empty string' }, 400);
        }
        bodyOutRoot = candidateOutRoot;
      }
      if (record.detail !== undefined) {
        const parsedDetail = ExportDetailModeSchema.safeParse(record.detail);
        if (!parsedDetail.success) {
          return c.json({ error: 'Invalid detail parameter' }, 400);
        }
        bodyDetail = parsedDetail.data;
      }
      if (record.exportProfile !== undefined) {
        const parsedProfile = PartialExportProfileSchema.safeParse(record.exportProfile);
        if (!parsedProfile.success) {
          return c.json({ error: 'Invalid exportProfile parameter' }, 400);
        }
        bodyExportProfile = parsedProfile.data;
      }
      const candidateRawOutputs = record.rawOutputs;
      if (candidateRawOutputs !== undefined) {
        if (typeof candidateRawOutputs !== 'boolean') {
          return c.json({ error: 'rawOutputs must be a boolean' }, 400);
        }
        bodyRawOutputs = candidateRawOutputs;
      }
      if (record.targetAgent !== undefined) {
        if (typeof record.targetAgent !== 'string' || record.targetAgent.trim().length === 0) {
          return c.json({ error: 'targetAgent must be a non-empty string' }, 400);
        }
        bodyTargetAgent = record.targetAgent.trim();
      }
      if (record.targetSessionId !== undefined) {
        if (typeof record.targetSessionId !== 'string' || record.targetSessionId.trim().length === 0) {
          return c.json({ error: 'targetSessionId must be a non-empty string' }, 400);
        }
        bodyTargetSessionId = record.targetSessionId.trim();
      }
      if ((bodyTargetAgent !== undefined) !== (bodyTargetSessionId !== undefined)) {
        return c.json({ error: 'targetAgent and targetSessionId must be provided together' }, 400);
      }
      if (record.mode !== undefined) {
        const parsedMode = HandoffModeSchema.safeParse(record.mode);
        if (!parsedMode.success) {
          return c.json({ error: 'Invalid mode parameter' }, 400);
        }
        bodyMode = parsedMode.data;
      }
      if (record.sinceTurn !== undefined) {
        if (
          typeof record.sinceTurn !== 'number' ||
          !Number.isInteger(record.sinceTurn) ||
          record.sinceTurn < 1
        ) {
          return c.json({ error: 'sinceTurn must be a positive integer' }, 400);
        }
        bodySinceTurn = record.sinceTurn;
      }
    }

    const exportProfile =
      bodyExportProfile !== undefined
        ? resolveExportProfile({
            exportProfile: bodyExportProfile,
            ...(bodyRawOutputs !== undefined ? { rawOutputs: bodyRawOutputs } : {}),
          })
        : bodyDetail !== undefined && bodyDetail !== 'custom'
          ? resolveExportProfile({
              detail: bodyDetail,
              ...(bodyRawOutputs !== undefined ? { rawOutputs: bodyRawOutputs } : {}),
            })
          : resolveExportProfile({
              exportProfile: activeConfig.export.profile,
              ...(bodyRawOutputs !== undefined ? { rawOutputs: bodyRawOutputs } : {}),
            });

    try {
      const [sourceSession, targetSession] = await Promise.all([
        cache.getSession(agent, id),
        bodyTargetAgent && bodyTargetSessionId
          ? cache.getSession(bodyTargetAgent, bodyTargetSessionId)
          : Promise.resolve(undefined),
      ]);
      const plan = await resolveIncrementalPlan({
        sourceSession,
        targetSession,
        store: stateStore,
        cache,
        exportProfile,
        compressor: activeCompressor,
        mode: bodyMode,
        manualSinceTurn: bodySinceTurn,
      });
      const outRoot =
        bodyOutRoot ?? activeConfig.exportDir ?? opts.exportRoot ?? defaultExportRoot();
      const result = await exportSessionBundle(plan.effectiveSession, {
        outRoot,
        compressor: activeCompressor,
        exportProfile,
        incremental: plan.incremental,
        turnFingerprints: plan.sourceTurns,
      });
      recordExportedHandoff(stateStore, plan, result.exportDir);
      return c.json({
        exportDir: result.exportDir,
        mainMdPath: result.mainMdPath,
        historyFullMdPath: result.historyFullMdPath,
        manifestPath: result.manifestPath,
        prompt: result.prompt,
        manifest: result.manifest,
        verify: result.verify,
        handoffId: result.handoffId,
        mode: plan.incremental.mode,
        cutTurnIndex: plan.incremental.cutTurnIndex,
        sinceTurn: plan.incremental.sinceTurn,
        matchedTier: plan.incremental.matchedTier,
      });
    } catch (err) {
      if (isNotFoundError(err)) {
        return c.json({ error: err instanceof Error ? err.message : 'Not found' }, 404);
      }
      throw err;
    }
  });

  if (opts.staticDir) {
    const staticDir = opts.staticDir;
    app.get('*', async (c) => {
      if (c.req.path === '/api' || c.req.path.startsWith('/api/')) {
        return c.json({ error: 'Not found' }, 404);
      }
      const filePath = await resolveStaticFile(staticDir, c.req.path);
      if (!filePath) {
        return c.text('Not found', 404);
      }
      const content = await readFile(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
      return new Response(new Uint8Array(content), {
        status: 200,
        headers: { 'Content-Type': contentType },
      });
    });
  }

  return app;
}

/**
 * Starts a local HTTP server bound strictly to `127.0.0.1` with a random hex token when omitted.
 */
export function startHttpServer(
  opts: Omit<HttpAppOptions, 'token'> & { port?: number; token?: string; warmUp?: boolean },
): Promise<StartedHttpServer> {
  const token = opts.token ?? randomBytes(24).toString('hex');
  const initialCompressor =
    opts.compressor ?? (opts.config ? createCompressorFromConfig(opts.config) : undefined);
  const cache =
    opts.cache ??
    new SessionCache(
      opts.registry,
      initialCompressor ? { compressor: initialCompressor } : undefined,
    );
  const internalStateStore = opts.stateStore
    ? undefined
    : new HandoffStateStore(opts.stateDbPath ?? ':memory:');
  const stateStore = opts.stateStore ?? internalStateStore;
  const app = createHttpApp({
    registry: opts.registry,
    token,
    staticDir: opts.staticDir,
    exportRoot: opts.exportRoot,
    compressor: initialCompressor,
    config: opts.config,
    configPath: opts.configPath,
    cache,
    stateStore,
  });

  return new Promise<StartedHttpServer>((resolve, reject) => {
    const server = serve(
      {
        fetch: app.fetch,
        hostname: '127.0.0.1',
        port: opts.port ?? 0,
      },
      (info) => {
        if (opts.warmUp !== false) {
          cache.warmUp();
        }
        const port = info.port;
        resolve({
          url: `http://127.0.0.1:${port}`,
          port,
          token,
          close: () =>
            new Promise<void>((resolveClose, rejectClose) => {
              if ('closeIdleConnections' in server && typeof server.closeIdleConnections === 'function') {
                server.closeIdleConnections();
              }
              server.close((err) => {
                internalStateStore?.close();
                if (err) rejectClose(err);
                else resolveClose();
              });
            }),
        });
      },
    );

    server.once('error', (err) => {
      internalStateStore?.close();
      reject(err);
    });
  });
}
