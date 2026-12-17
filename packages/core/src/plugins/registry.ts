import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentPluginSchema } from '../schemas.js';
import type { AgentPlugin, ListOptions, ProjectInfo, SessionSummary } from '../types.js';

export interface PluginLoadError {
  source: string;
  message: string;
}

export interface PluginStatus {
  id: string;
  displayName: string;
  version: string;
  source: 'builtin' | string;
  detected: boolean;
  error?: string;
}

interface RegisteredPlugin {
  plugin: AgentPlugin;
  source: string;
}

/**
 * Resolves the external JS plugins directory from `AGENT_HANDOFF_PLUGINS_DIR`
 * or `~/.agent-handoff/plugins`.
 */
export function defaultPluginsDir(): string {
  const override = process.env.AGENT_HANDOFF_PLUGINS_DIR?.trim();
  return override && override.length > 0
    ? override
    : path.join(os.homedir(), '.agent-handoff', 'plugins');
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNodeErrno(err: unknown, code: string): boolean {
  return isRecord(err) && err.code === code;
}

function resolveExportTarget(exp: unknown): string | undefined {
  if (typeof exp === 'string') {
    return exp;
  }
  if (!isRecord(exp)) {
    return undefined;
  }
  if ('.' in exp) {
    return resolveExportTarget(exp['.']);
  }
  for (const condition of ['import', 'node', 'default']) {
    if (condition in exp) {
      const resolved = resolveExportTarget(exp[condition]);
      if (resolved) {
        return resolved;
      }
    }
  }
  return undefined;
}

async function resolvePackageEntry(pkgDir: string): Promise<string | null> {
  const pkgJsonPath = path.join(pkgDir, 'package.json');
  let raw: string;
  try {
    raw = await readFile(pkgJsonPath, 'utf8');
  } catch (err) {
    if (isNodeErrno(err, 'ENOENT')) {
      return null;
    }
    throw err;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error('package.json must be a JSON object');
  }

  const entryRel =
    resolveExportTarget(parsed.exports) ??
    (typeof parsed.main === 'string' && parsed.main.trim().length > 0 ? parsed.main : undefined);

  if (!entryRel) {
    throw new Error('package.json missing "main" or "exports" entry');
  }

  const pkgRoot = path.resolve(pkgDir);
  const resolved = path.resolve(pkgRoot, entryRel);
  const rel = path.relative(pkgRoot, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Package entry "${entryRel}" escapes plugin directory`);
  }

  return resolved;
}

async function extractPluginCandidate(mod: Record<string, unknown>): Promise<unknown> {
  if (mod.plugin !== undefined) {
    return mod.plugin;
  }
  if (typeof mod.createPlugin === 'function') {
    return await (mod.createPlugin as () => unknown)();
  }
  if (mod.default !== undefined) {
    // Support CommonJS module.exports wrappers that expose { plugin } or { createPlugin }.
    if (isRecord(mod.default) && !('id' in mod.default)) {
      if (mod.default.plugin !== undefined) {
        return mod.default.plugin;
      }
      if (typeof mod.default.createPlugin === 'function') {
        return await (mod.default.createPlugin as () => unknown)();
      }
    }
    return mod.default;
  }
  throw new Error('Module must export default, plugin, or createPlugin()');
}

function normalizeCwd(cwd: string): string {
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function normalizeSessionSummary(raw: unknown, fallbackAgent: string): SessionSummary {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.length === 0) {
    throw new Error('Invalid session summary: expected object with non-empty string id');
  }

  return {
    ...(raw as unknown as SessionSummary),
    id: raw.id,
    agent: typeof raw.agent === 'string' && raw.agent.length > 0 ? raw.agent : fallbackAgent,
    title: typeof raw.title === 'string' ? raw.title : '',
    cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    sourcePath: typeof raw.sourcePath === 'string' ? raw.sourcePath : '',
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : undefined,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : undefined,
    mtimeMs:
      typeof raw.mtimeMs === 'number' && Number.isFinite(raw.mtimeMs) ? raw.mtimeMs : undefined,
  };
}

function normalizeProjectInfo(raw: unknown, fallbackAgent: string): ProjectInfo {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.length === 0) {
    throw new Error('Invalid project info: expected object with non-empty string id');
  }
  const rootPaths = Array.isArray(raw.rootPaths)
    ? raw.rootPaths.filter((p): p is string => typeof p === 'string' && p.length > 0)
    : undefined;
  const order = typeof raw.order === 'number' && Number.isFinite(raw.order) ? raw.order : undefined;
  return {
    id: raw.id,
    agent: typeof raw.agent === 'string' && raw.agent.length > 0 ? raw.agent : fallbackAgent,
    name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : raw.id,
    ...(rootPaths !== undefined && rootPaths.length > 0 ? { rootPaths } : {}),
    ...(order !== undefined ? { order } : {}),
  };
}

function sessionTimestamp(session: SessionSummary): number {
  if (session.updatedAt) {
    const parsed = Date.parse(session.updatedAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (typeof session.mtimeMs === 'number' && Number.isFinite(session.mtimeMs)) {
    return session.mtimeMs;
  }
  if (session.startedAt) {
    const parsed = Date.parse(session.startedAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return 0;
}

/**
 * Registry that manages built-in and external JS `AgentPlugin` instances
 * while isolating load and runtime failures into `loadErrors`.
 */
export class PluginRegistry {
  readonly loadErrors: PluginLoadError[] = [];
  private readonly plugins = new Map<string, RegisteredPlugin>();

  /**
   * Validates and registers a plugin instance while preserving its `this` binding.
   */
  register(plugin: AgentPlugin, source = 'builtin'): boolean {
    const parsed = AgentPluginSchema.safeParse(plugin);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'plugin'}: ${issue.message}`)
        .join('; ');
      this.loadErrors.push({
        source,
        message: `Invalid plugin: ${details}`,
      });
      return false;
    }

    if (this.plugins.has(plugin.id)) {
      this.loadErrors.push({
        source,
        message: `Duplicate plugin id "${plugin.id}"`,
      });
      return false;
    }

    this.plugins.set(plugin.id, { plugin, source });
    return true;
  }

  /**
   * Scans `dir` (defaulting to `defaultPluginsDir()`) for `.mjs`/`.js` files
   * and subdirectories with `package.json` `main`/`exports`, loading each in isolation.
   */
  async loadExternalDir(dir = defaultPluginsDir()): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (isNodeErrno(err, 'ENOENT') || isNodeErrno(err, 'ENOTDIR')) {
        return;
      }
      this.loadErrors.push({ source: dir, message: formatError(err) });
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') {
        continue;
      }

      const fullPath = path.join(dir, entry.name);
      let isFile = entry.isFile();
      let isDir = entry.isDirectory();

      if (entry.isSymbolicLink()) {
        try {
          const targetStat = await stat(fullPath);
          isFile = targetStat.isFile();
          isDir = targetStat.isDirectory();
        } catch (err) {
          this.loadErrors.push({ source: fullPath, message: formatError(err) });
          continue;
        }
      }

      if (isFile) {
        if (/\.(mjs|js)$/i.test(entry.name)) {
          await this.loadExternalModule(fullPath);
        }
        continue;
      }

      if (isDir) {
        let pkgEntry: string | null;
        try {
          pkgEntry = await resolvePackageEntry(fullPath);
        } catch (err) {
          this.loadErrors.push({ source: fullPath, message: formatError(err) });
          continue;
        }
        if (pkgEntry) {
          await this.loadExternalModule(pkgEntry);
        }
      }
    }
  }

  private async loadExternalModule(entryPath: string): Promise<void> {
    try {
      const mod = (await import(pathToFileURL(entryPath).href)) as Record<string, unknown>;
      const candidate = await extractPluginCandidate(mod);
      this.register(candidate as AgentPlugin, entryPath);
    } catch (err) {
      this.loadErrors.push({
        source: entryPath,
        message: formatError(err),
      });
    }
  }

  /**
   * Returns a registered plugin by `id`, if present.
   */
  get(id: string): AgentPlugin | undefined {
    return this.plugins.get(id)?.plugin;
  }

  /**
   * Probes `detect()` on every registered plugin without propagating throws.
   */
  async listPlugins(): Promise<PluginStatus[]> {
    const statuses: PluginStatus[] = [];

    for (const { plugin, source } of this.plugins.values()) {
      try {
        const detected = Boolean(await plugin.detect());
        statuses.push({
          id: plugin.id,
          displayName: plugin.displayName,
          version: plugin.version,
          source,
          detected,
        });
      } catch (err) {
        statuses.push({
          id: plugin.id,
          displayName: plugin.displayName,
          version: plugin.version,
          source,
          detected: false,
          error: formatError(err),
        });
      }
    }

    return statuses;
  }

  /**
   * Lists sessions across matching detected plugins, isolating per-plugin throws
   * into `loadErrors`, applying `agent`/`cwd`/`query`/`limit`, and sorting by `updatedAt` desc.
   */
  async listAllSessions(opts?: ListOptions & { agent?: string }): Promise<SessionSummary[]> {
    const pluginOpts: ListOptions = {
      cwd: opts?.cwd,
      query: opts?.query,
    };

    const collected: SessionSummary[] = [];

    for (const { plugin, source } of this.plugins.values()) {
      if (opts?.agent && plugin.id !== opts.agent) {
        continue;
      }

      let detected: boolean;
      try {
        detected = Boolean(await plugin.detect());
      } catch (err) {
        this.loadErrors.push({ source, message: formatError(err) });
        continue;
      }

      if (!detected) {
        continue;
      }

      try {
        const sessions = await plugin.listSessions(pluginOpts);
        if (!Array.isArray(sessions)) {
          throw new Error('listSessions() must return an array');
        }
        for (const item of sessions) {
          collected.push(normalizeSessionSummary(item, plugin.id));
        }
      } catch (err) {
        this.loadErrors.push({ source, message: formatError(err) });
      }
    }

    let filtered = collected;

    if (opts?.cwd && opts.cwd.trim().length > 0) {
      const targetCwd = normalizeCwd(opts.cwd);
      filtered = filtered.filter(
        (session) => typeof session.cwd === 'string' && normalizeCwd(session.cwd) === targetCwd,
      );
    }

    const query = opts?.query?.trim().toLowerCase();
    if (query) {
      filtered = filtered.filter((session) =>
        [session.title, session.id, session.cwd, session.agent].some(
          (field) => typeof field === 'string' && field.toLowerCase().includes(query),
        ),
      );
    }

    filtered.sort((a, b) => sessionTimestamp(b) - sessionTimestamp(a));

    if (opts?.limit !== undefined && opts.limit >= 0) {
      filtered = filtered.slice(0, opts.limit);
    }

    return filtered;
  }

  /**
   * Lists projects across matching detected plugins, isolating per-plugin throws
   * into `loadErrors`, and sorting by `order` asc then `name`.
   */
  async listAllProjects(opts?: { agent?: string }): Promise<ProjectInfo[]> {
    const collected: ProjectInfo[] = [];

    for (const { plugin, source } of this.plugins.values()) {
      if (opts?.agent && plugin.id !== opts.agent) {
        continue;
      }

      let detected: boolean;
      try {
        detected = Boolean(await plugin.detect());
      } catch (err) {
        this.loadErrors.push({ source, message: formatError(err) });
        continue;
      }

      if (!detected) {
        continue;
      }

      try {
        const projects = await plugin.listProjects();
        if (!Array.isArray(projects)) {
          throw new Error('listProjects() must return an array');
        }
        for (const item of projects) {
          collected.push(normalizeProjectInfo(item, plugin.id));
        }
      } catch (err) {
        this.loadErrors.push({ source, message: formatError(err) });
      }
    }

    collected.sort((a, b) => {
      const orderA =
        typeof a.order === 'number' && Number.isFinite(a.order) ? a.order : Number.POSITIVE_INFINITY;
      const orderB =
        typeof b.order === 'number' && Number.isFinite(b.order) ? b.order : Number.POSITIVE_INFINITY;
      if (orderA !== orderB) {
        return orderA - orderB;
      }
      return a.name.localeCompare(b.name);
    });

    return collected;
  }
}
