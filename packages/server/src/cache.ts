import { stat } from 'node:fs/promises';
import {
  createDefaultCompressor,
  mergeSession,
  renderSessionBundle,
  resolveExportProfile,
  serializeExportProfileKey,
  type ExportProfile,
  type Item,
  type NormalizedSession,
  type OutputCompressor,
  type PluginRegistry,
  type ProjectInfo,
  type RenderedBundle,
  type SessionSummary,
} from '@agent-handoff/core';

export interface CompressedOutputEntry {
  text: string;
  compressed: boolean;
  originalLines: number;
  keptLines: number;
  engine: string;
}

/**
 * Builds the lookup key for a compressed tool output within a session or nested subagent.
 */
export function compressedOutputKey(subagentPath: readonly string[], anchorId: string): string {
  return subagentPath.length === 0 ? anchorId : `${subagentPath.join('/')}::${anchorId}`;
}

/**
 * Error raised when a requested agent plugin or session cannot be located.
 */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

/**
 * Checks whether an error represents a missing agent, session, or source file.
 */
export function isNotFoundError(err: unknown): boolean {
  if (err instanceof NotFoundError) {
    return true;
  }
  if (typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT') {
    return true;
  }
  return err instanceof Error && /\bnot found\b/i.test(err.message);
}

interface CacheEntry {
  sourcePath: string;
  mtimeMs?: number;
  size?: number;
  session: NormalizedSession;
  renderedByProfile: Map<string, RenderedBundle>;
  compressedOutputs?: Record<string, CompressedOutputEntry>;
}

function normalizeCwd(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) {
    return '';
  }
  if (/^[/\\]+$/.test(trimmed)) {
    return '/';
  }
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * In-memory cache of session/project lists and merged/rendered sessions keyed by
 * `(agent, sessionId)` and validated against source file `mtimeMs` and `size`.
 */
export class SessionCache {
  private readonly entries = new Map<string, CacheEntry>();
  private compressor?: OutputCompressor;
  private compressorEpoch = 0;
  private cachedSessions?: SessionSummary[];
  private sessionsPromise?: Promise<SessionSummary[]>;
  private sessionsEpoch = 0;
  private cachedProjects?: ProjectInfo[];
  private projectsPromise?: Promise<ProjectInfo[]>;
  private projectsEpoch = 0;

  constructor(
    private readonly registry: PluginRegistry,
    opts?: { compressor?: OutputCompressor },
  ) {
    this.compressor = opts?.compressor;
  }

  /**
   * Lists sessions using the in-memory list cache and applies `agent`, `cwd`,
   * `query`, and `limit` filters without re-scanning disk unless `refresh` is `true`.
   */
  async listSessions(opts?: {
    agent?: string;
    cwd?: string;
    query?: string;
    limit?: number;
    refresh?: boolean;
  }): Promise<SessionSummary[]> {
    if (opts?.refresh) {
      this.clear();
    }

    const allSessions = await this.loadSessions();
    let filtered = allSessions;

    if (opts?.agent) {
      filtered = filtered.filter((session) => session.agent === opts.agent);
    }

    if (opts?.cwd && opts.cwd.trim().length > 0) {
      const targetCwd = normalizeCwd(opts.cwd);
      filtered = filtered.filter(
        (session) => typeof session.cwd === 'string' && normalizeCwd(session.cwd) === targetCwd,
      );
    }

    const query = opts?.query?.trim().toLowerCase();
    if (query) {
      filtered = filtered.filter((session) =>
        [session.title, session.id, session.cwd, session.projectName, session.agent].some(
          (field) => typeof field === 'string' && field.toLowerCase().includes(query),
        ),
      );
    }

    if (opts?.limit !== undefined && opts.limit >= 0) {
      return filtered.slice(0, opts.limit);
    }

    return filtered === allSessions ? [...allSessions] : filtered;
  }

  /**
   * Lists projects using the in-memory list cache, optionally filtering by `agent`
   * or forcing a fresh disk scan when `refresh` is `true`.
   */
  async listProjects(opts?: { agent?: string; refresh?: boolean }): Promise<ProjectInfo[]> {
    if (opts?.refresh) {
      this.clear();
    }

    const allProjects = await this.loadProjects();
    if (opts?.agent) {
      return allProjects.filter((project) => project.agent === opts.agent);
    }
    return [...allProjects];
  }

  /**
   * Triggers background loading of session and project lists, silently ignoring errors.
   */
  warmUp(): void {
    void this.listSessions().catch(() => {});
    void this.listProjects().catch(() => {});
  }

  /**
   * Updates the active compressor and invalidates rendered/compressed caches
   * while retaining parsed sessions and discovered session/project lists.
   */
  setCompressor(compressor?: OutputCompressor): void {
    this.compressor = compressor;
    this.compressorEpoch++;
    for (const entry of this.entries.values()) {
      entry.renderedByProfile.clear();
      entry.compressedOutputs = undefined;
    }
  }

  /**
   * Returns a normalized/merged session, re-parsing if the source file changed.
   */
  async getSession(agent: string, sessionId: string): Promise<NormalizedSession> {
    const entry = await this.getOrLoadEntry(agent, sessionId);
    return entry.session;
  }

  /**
   * Returns compressed outputs keyed by `compressedOutputKey(subagentPath, anchorId)`.
   */
  async getCompressedOutputs(
    agent: string,
    sessionId: string,
  ): Promise<Record<string, CompressedOutputEntry>> {
    const entry = await this.getOrLoadEntry(agent, sessionId);
    if (!entry.compressedOutputs) {
      const epoch = this.compressorEpoch;
      const activeCompressor = this.compressor;
      const compressedOutputs = await this.computeCompressedOutputs(
        entry.session,
        activeCompressor,
      );
      if (this.compressorEpoch === epoch) {
        entry.compressedOutputs = compressedOutputs;
      }
      return compressedOutputs;
    }
    return entry.compressedOutputs;
  }

  /**
   * Returns the merged session, its rendered bundle, and compressed tool outputs.
   */
  async getRendered(
    agent: string,
    sessionId: string,
    opts?: { exportProfile?: ExportProfile },
  ): Promise<{
    session: NormalizedSession;
    bundle: RenderedBundle;
    compressedOutputs: Record<string, CompressedOutputEntry>;
  }> {
    const entry = await this.getOrLoadEntry(agent, sessionId);
    const profile = resolveExportProfile({ exportProfile: opts?.exportProfile });
    const profileKey = serializeExportProfileKey(profile);
    const epoch = this.compressorEpoch;
    const activeCompressor = this.compressor;
    let rendered = entry.renderedByProfile.get(profileKey);
    if (!rendered) {
      rendered = await renderSessionBundle(entry.session, {
        ...(activeCompressor !== undefined ? { compressor: activeCompressor } : {}),
        exportProfile: profile,
      });
      if (this.compressorEpoch === epoch) {
        entry.renderedByProfile.set(profileKey, rendered);
      }
    }
    let compressedOutputs = entry.compressedOutputs;
    if (!compressedOutputs) {
      const compEpoch = this.compressorEpoch;
      const compActive = this.compressor;
      compressedOutputs = await this.computeCompressedOutputs(
        entry.session,
        compActive,
      );
      if (this.compressorEpoch === compEpoch) {
        entry.compressedOutputs = compressedOutputs;
      }
    }
    return {
      session: entry.session,
      bundle: rendered,
      compressedOutputs,
    };
  }

  /**
   * Drops all cached session lists, project lists, and parsed session bundles.
   */
  clear(): void {
    this.entries.clear();
    this.cachedSessions = undefined;
    this.sessionsPromise = undefined;
    this.sessionsEpoch++;
    this.cachedProjects = undefined;
    this.projectsPromise = undefined;
    this.projectsEpoch++;
  }

  private async computeCompressedOutputs(
    session: NormalizedSession,
    activeCompressor?: OutputCompressor,
  ): Promise<Record<string, CompressedOutputEntry>> {
    const seenKeys = new Set<string>();
    const tasks: Array<{
      key: string;
      anchor: string;
      item: Item;
      rawOutput: string;
    }> = [];

    const visitItems = (items: Item[], subagentPath: string[]) => {
      for (const item of items) {
        if (item.kind !== 'call' && item.kind !== 'result') {
          continue;
        }
        const rawOutput = item.result ?? (item.kind === 'result' ? item.text : '') ?? '';
        if (rawOutput.length === 0) {
          continue;
        }
        const anchor = (item.anchorId ?? '').trim().replace(/^#/, '') || item.id;
        const key = compressedOutputKey(subagentPath, anchor);
        if (seenKeys.has(key)) {
          continue;
        }
        seenKeys.add(key);
        tasks.push({ key, anchor, item, rawOutput });
      }
    };

    const traverse = (current: NormalizedSession, subagentPath: string[]) => {
      visitItems(current.mainChain, subagentPath);
      for (const seg of current.preCompactionHistory) {
        visitItems(seg.items, subagentPath);
      }
      for (const branch of current.abandonedBranches) {
        visitItems(branch.items, subagentPath);
      }
      for (const sub of current.subagents) {
        traverse(sub.session, [...subagentPath, sub.id]);
      }
    };

    traverse(session, []);

    const compressor = activeCompressor ?? createDefaultCompressor();
    const entries = await Promise.all(
      tasks.map(async (task): Promise<[string, CompressedOutputEntry]> => {
        const res = await compressor.compress({
          tool: task.item.tool ?? 'other',
          ...(task.item.toolRaw !== undefined ? { toolRaw: task.item.toolRaw } : {}),
          ...(task.item.shell !== undefined ? { shell: task.item.shell } : {}),
          ...(task.item.input !== undefined ? { input: task.item.input } : {}),
          ...(task.item.status !== undefined ? { status: task.item.status } : {}),
          output: task.rawOutput,
          anchorId: task.anchor,
        });
        return [
          task.key,
          {
            text: res.text,
            compressed: res.compressed,
            originalLines: res.originalLines,
            keptLines: res.keptLines,
            engine: res.engine ?? compressor.name,
          },
        ];
      }),
    );

    return Object.fromEntries(entries);
  }

  private loadSessions(): Promise<SessionSummary[]> {
    if (this.cachedSessions) {
      return Promise.resolve(this.cachedSessions);
    }
    if (!this.sessionsPromise) {
      const epoch = this.sessionsEpoch;
      const promise = this.registry.listAllSessions().then(
        (sessions) => {
          if (this.sessionsEpoch === epoch) {
            this.cachedSessions = sessions;
            this.sessionsPromise = undefined;
          }
          return sessions;
        },
        (err) => {
          if (this.sessionsEpoch === epoch) {
            this.sessionsPromise = undefined;
          }
          throw err;
        },
      );
      this.sessionsPromise = promise;
    }
    return this.sessionsPromise;
  }

  private loadProjects(): Promise<ProjectInfo[]> {
    if (this.cachedProjects) {
      return Promise.resolve(this.cachedProjects);
    }
    if (!this.projectsPromise) {
      const epoch = this.projectsEpoch;
      const promise = this.registry.listAllProjects().then(
        (projects) => {
          if (this.projectsEpoch === epoch) {
            this.cachedProjects = projects;
            this.projectsPromise = undefined;
          }
          return projects;
        },
        (err) => {
          if (this.projectsEpoch === epoch) {
            this.projectsPromise = undefined;
          }
          throw err;
        },
      );
      this.projectsPromise = promise;
    }
    return this.projectsPromise;
  }

  private async getOrLoadEntry(agent: string, sessionId: string): Promise<CacheEntry> {
    const plugin = this.registry.get(agent);
    if (!plugin) {
      throw new NotFoundError(`Unknown agent plugin "${agent}"`);
    }

    const key = `${agent}\0${sessionId}`;
    const existing = this.entries.get(key);
    if (existing && (await this.isEntryFresh(existing))) {
      return existing;
    }
    this.entries.delete(key);

    const graph = await plugin.parseSession(sessionId);
    const session = mergeSession(graph);
    const sourcePath = graph.meta.sourcePath ?? '';
    const fileMeta = await this.statSource(sourcePath);

    const entry: CacheEntry = {
      sourcePath,
      mtimeMs: fileMeta?.mtimeMs,
      size: fileMeta?.size,
      session,
      renderedByProfile: new Map(),
    };
    this.entries.set(key, entry);
    return entry;
  }

  private async isEntryFresh(entry: CacheEntry): Promise<boolean> {
    if (!entry.sourcePath) {
      return true;
    }
    const current = await this.statSource(entry.sourcePath);
    if (!current) {
      // Virtual/mock source paths that never existed on disk remain valid until cleared.
      return entry.mtimeMs === undefined;
    }
    if (entry.mtimeMs === undefined || entry.size === undefined) {
      return false;
    }
    return current.mtimeMs === entry.mtimeMs && current.size === entry.size;
  }

  private async statSource(
    sourcePath: string,
  ): Promise<{ mtimeMs: number; size: number } | undefined> {
    if (!sourcePath) {
      return undefined;
    }
    try {
      const st = await stat(sourcePath);
      return { mtimeMs: st.mtimeMs, size: st.size };
    } catch {
      return undefined;
    }
  }
}
