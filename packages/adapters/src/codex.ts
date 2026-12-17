import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentPlugin,
  ListOptions,
  LossEntry,
  ProjectInfo,
  RawNode,
  RawSessionGraph,
  RawSubagentRef,
  SessionSummary,
  UsageStats,
} from '@agent-handoff/core';
import { readJsonlOrZstSafe, readJsonlSafe } from './shared/jsonl.js';
import { querySqliteReadOnly } from './shared/sqlite.js';
import {
  asNumber,
  asString,
  asStringAllowEmpty,
  buildMalformedLoss,
  collectReasoningText,
  countPendingCalls,
  dirExists,
  extractShellAndWorkdir,
  filterAndSortSessions,
  flushPendingThinking,
  isRecord,
  normalizeTimestamp,
  stringifyOutput,
  textMentionsId,
  truncateTitle,
  walkJsonlFiles,
} from './shared/utils.js';

const PARSER_VERSION = '1.0.0';

export interface CodexPluginOptions {
  rootDir?: string;
}

interface CodexTokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface ParsedCodexSession {
  sessionId: string;
  cwd: string;
  title: string;
  projectId?: string;
  projectName?: string;
  forkOf?: string;
  parentThreadId?: string;
  isSubagent: boolean;
  role?: string;
  startedAt?: string;
  updatedAt?: string;
  mtimeMs: number;
  fileSize: number;
  sourcePath: string;
  hasCompaction: boolean;
  nodes: RawNode[];
  usage?: UsageStats;
  losses: LossEntry[];
  spawnTasksByChildId: Map<string, string>;
  spawnCallIdsByChildId: Map<string, string>;
  runtimeWorkspaceRoots?: string[];
}

interface CodexProjectInfo {
  id: string;
  name: string;
  rootPaths: string[];
  order?: number;
}

interface CodexGlobalState {
  projects: Map<string, CodexProjectInfo>;
  assignments: Map<string, string>;
  projectlessThreadIds: Set<string>;
  runtimeWorkspaceRootsByThreadId: Map<string, string[]>;
}

/**
 * Strips Windows extended-length path prefixes (`\\?\` / `\\?\UNC\`).
 */
function stripExtendedPathPrefix(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (/^\\\\\?\\UNC\\/i.test(trimmed)) {
    return `\\\\${trimmed.slice(8)}`;
  }
  if (trimmed.startsWith('\\\\?\\') || trimmed.startsWith('//?/')) {
    return trimmed.slice(4);
  }
  return trimmed;
}

function normalizePathForMatch(rawPath: string): string {
  const stripped = stripExtendedPathPrefix(rawPath);
  if (!stripped) return '';
  const hasUncPrefix = stripped.startsWith('\\\\') || stripped.startsWith('//');
  let slash = stripped.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (hasUncPrefix && !slash.startsWith('//')) {
    slash = `/${slash}`;
  }
  if (slash.length > 1 && !/^[A-Za-z]:\/$/.test(slash)) {
    slash = slash.replace(/\/+$/, '');
  }
  const isWin =
    process.platform === 'win32' || /^[A-Za-z]:(?:\/|$)/.test(slash) || slash.startsWith('//');
  return isWin ? slash.toLowerCase() : slash;
}

function addUniqueRootPath(project: CodexProjectInfo, rawRoot: string): void {
  const cleaned = stripExtendedPathPrefix(rawRoot);
  if (!cleaned) return;
  const norm = normalizePathForMatch(cleaned);
  if (!norm) return;
  if (!project.rootPaths.some((existing) => normalizePathForMatch(existing) === norm)) {
    project.rootPaths.push(cleaned);
  }
}

function parseWorkspaceRoots(raw: unknown): string[] {
  let candidates: unknown[] = [];
  if (Array.isArray(raw)) {
    candidates = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          candidates = parsed;
        }
      } catch {
        candidates = [trimmed];
      }
    } else {
      candidates = [trimmed];
    }
  }
  const roots: string[] = [];
  for (const item of candidates) {
    if (typeof item !== 'string') continue;
    const cleaned = stripExtendedPathPrefix(item);
    if (cleaned) {
      roots.push(cleaned);
    }
  }
  return roots;
}

function isWorktreeCwd(cwd: string): boolean {
  const norm = stripExtendedPathPrefix(cwd).replace(/\\/g, '/').toLowerCase();
  return norm.includes('/.codex/worktrees/') || norm.endsWith('/.codex/worktrees');
}

function isPathWithinRoot(normCwd: string, normRoot: string): boolean {
  if (!normCwd || !normRoot) return false;
  if (normCwd === normRoot) return true;
  if (normRoot === '/' || /^[a-z]:\/$/i.test(normRoot)) {
    return normCwd.startsWith(normRoot);
  }
  return normCwd.startsWith(`${normRoot}/`);
}

function resolveProjectByLongestPrefix(
  candidatePaths: string[],
  projects: Iterable<CodexProjectInfo>,
): CodexProjectInfo | undefined {
  const projectList = [...projects];
  let bestLength = -1;
  let matchingProjects = new Map<string, CodexProjectInfo>();

  for (const candidate of candidatePaths) {
    const normCwd = normalizePathForMatch(candidate);
    if (!normCwd) continue;

    for (const proj of projectList) {
      for (const rootPath of proj.rootPaths) {
        const normRoot = normalizePathForMatch(rootPath);
        if (!isPathWithinRoot(normCwd, normRoot)) {
          continue;
        }
        if (normRoot.length > bestLength) {
          bestLength = normRoot.length;
          matchingProjects = new Map([[proj.id, proj]]);
        } else if (normRoot.length === bestLength) {
          matchingProjects.set(proj.id, proj);
        }
      }
    }
  }

  return matchingProjects.size === 1 ? [...matchingProjects.values()][0] : undefined;
}

function defaultCodexRoot(): string {
  const codexHome = process.env.CODEX_HOME?.trim();
  if (codexHome && codexHome.length > 0) {
    return path.join(codexHome, 'sessions');
  }
  return path.join(os.homedir(), '.codex', 'sessions');
}

function deriveSessionIdFromFilename(filePath: string): string {
  const stem = path.basename(filePath).replace(/\.jsonl(?:\.zstd?)?$/i, '');
  const uuidMatch = stem.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
  );
  if (uuidMatch) {
    return uuidMatch[1];
  }
  if (stem.startsWith('rollout-')) {
    return stem.slice('rollout-'.length) || stem;
  }
  return stem;
}

function isCodexHarnessText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length === 0 ||
    trimmed.startsWith('<') ||
    trimmed.startsWith('# AGENTS.md')
  );
}

function formatCodexHarnessNotice(text: string): string {
  if (text.startsWith('# AGENTS.md')) {
    return `[上下文注入 · AGENTS.md]\n${text}`;
  }
  if (text.startsWith('<')) {
    const tagMatch = text.match(/^<(permissions instructions|[a-zA-Z0-9_.-]+)/);
    const tag = tagMatch?.[1];
    return tag ? `[上下文注入 · ${tag}]\n${text}` : `[上下文注入]\n${text}`;
  }
  return text;
}

async function readSessionIndex(codexHome: string): Promise<Map<string, string>> {
  const titleById = new Map<string, string>();
  const indexPath = path.join(codexHome, 'session_index.jsonl');
  try {
    const { lines } = await readJsonlSafe(indexPath);
    for (const { value } of lines) {
      const id = asString(value.id);
      const threadName = asString(value.thread_name)?.trim();
      if (id && threadName) {
        titleById.set(id, truncateTitle(threadName));
      }
    }
  } catch {
    // session_index.jsonl is optional
  }
  return titleById;
}

async function readCodexGlobalState(codexHome: string): Promise<CodexGlobalState> {
  const projects = new Map<string, CodexProjectInfo>();
  const assignments = new Map<string, string>();
  const projectlessThreadIds = new Set<string>();
  const runtimeWorkspaceRootsByThreadId = new Map<string, string[]>();
  const orderById = new Map<string, number>();
  const statePath = path.join(codexHome, '.codex-global-state.json');

  try {
    const raw = await readFile(statePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      const rawOrder = parsed['project-order'];
      if (Array.isArray(rawOrder)) {
        rawOrder.forEach((entry, index) => {
          if (typeof entry === 'string' && entry.length > 0 && !orderById.has(entry)) {
            orderById.set(entry, index);
          }
        });
      }

      const rawProjects = parsed['local-projects'];
      if (isRecord(rawProjects)) {
        for (const [projId, projVal] of Object.entries(rawProjects)) {
          if (!isRecord(projVal)) continue;
          const name = asString(projVal.name)?.trim() || projId;
          const order = orderById.get(projId);
          const proj: CodexProjectInfo = {
            id: projId,
            name,
            rootPaths: [],
            ...(order !== undefined ? { order } : {}),
          };
          if (Array.isArray(projVal.rootPaths)) {
            for (const p of projVal.rootPaths) {
              if (typeof p === 'string') {
                addUniqueRootPath(proj, p);
              }
            }
          }
          projects.set(projId, proj);
        }
      }

      const rawAssignments = parsed['thread-project-assignments'];
      if (isRecord(rawAssignments)) {
        for (const [threadId, assignVal] of Object.entries(rawAssignments)) {
          const projectId = isRecord(assignVal)
            ? asString(assignVal.projectId)
            : asString(assignVal);
          if (projectId) {
            assignments.set(threadId, projectId);
          }
        }
      }

      const rawProjectless = parsed['projectless-thread-ids'];
      if (Array.isArray(rawProjectless)) {
        for (const entry of rawProjectless) {
          if (typeof entry === 'string' && entry.length > 0) {
            projectlessThreadIds.add(entry);
          }
        }
      } else if (isRecord(rawProjectless)) {
        for (const [threadId, flag] of Object.entries(rawProjectless)) {
          if (threadId && flag) {
            projectlessThreadIds.add(threadId);
          }
        }
      }
    }
  } catch {
    // .codex-global-state.json is optional
  }

  const dbPath = path.join(codexHome, 'state_5.sqlite');
  const [sqliteProjects, sqliteRoots, sqliteThreads] = await Promise.all([
    querySqliteReadOnly<Record<string, unknown>>(dbPath, 'SELECT * FROM projects'),
    querySqliteReadOnly<Record<string, unknown>>(dbPath, 'SELECT * FROM project_roots'),
    querySqliteReadOnly<Record<string, unknown>>(
      dbPath,
      'SELECT id, runtime_workspace_roots FROM threads',
    ),
  ]);

  const projectByNameLower = new Map<string, CodexProjectInfo>();
  for (const proj of projects.values()) {
    const key = proj.name.trim().toLowerCase();
    if (key && !projectByNameLower.has(key)) {
      projectByNameLower.set(key, proj);
    }
  }

  const sqliteProjToTarget = new Map<string, CodexProjectInfo>();
  for (const row of sqliteProjects) {
    const sqlId = asString(row.id) ?? asString(row.project_id);
    const sqlName = asString(row.name)?.trim() ?? asString(row.title)?.trim();
    let target =
      (sqlId ? projects.get(sqlId) : undefined) ??
      (sqlName ? projectByNameLower.get(sqlName.toLowerCase()) : undefined);

    if (!target && sqlId && sqlName) {
      const order = orderById.get(sqlId);
      target = {
        id: sqlId,
        name: sqlName,
        rootPaths: [],
        ...(order !== undefined ? { order } : {}),
      };
      projects.set(sqlId, target);
      const nameKey = sqlName.toLowerCase();
      if (!projectByNameLower.has(nameKey)) {
        projectByNameLower.set(nameKey, target);
      }
    }

    if (target) {
      if (sqlId) {
        sqliteProjToTarget.set(sqlId, target);
      }
      const directRoot = asString(row.root_path) ?? asString(row.path) ?? asString(row.root);
      if (directRoot) {
        addUniqueRootPath(target, directRoot);
      }
    }
  }

  for (const row of sqliteRoots) {
    const projId = asString(row.project_id) ?? asString(row.projectId) ?? asString(row.id);
    const projName = asString(row.project_name) ?? asString(row.name)?.trim();
    const rootPath =
      asString(row.root_path) ??
      asString(row.path) ??
      asString(row.root) ??
      asString(row.rootPath);
    if (!rootPath) continue;

    const target =
      (projId ? (sqliteProjToTarget.get(projId) ?? projects.get(projId)) : undefined) ??
      (projName ? projectByNameLower.get(projName.toLowerCase()) : undefined);
    if (target) {
      addUniqueRootPath(target, rootPath);
    }
  }

  for (const row of sqliteThreads) {
    const tid = asString(row.id) ?? asString(row.thread_id);
    if (!tid) continue;
    const roots = parseWorkspaceRoots(row.runtime_workspace_roots);
    if (roots.length > 0) {
      runtimeWorkspaceRootsByThreadId.set(tid, roots);
    }
  }

  return { projects, assignments, projectlessThreadIds, runtimeWorkspaceRootsByThreadId };
}

function extractMessageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    const type = asString(block.type);
    if (type === 'input_text' || type === 'output_text' || type === 'text') {
      const text = asStringAllowEmpty(block.text);
      if (text !== undefined && text.length > 0) {
        parts.push(text);
      }
    }
  }
  return parts.join('\n');
}

function extractSubagentMeta(payload: Record<string, unknown>): {
  parentThreadId?: string;
  isSubagent: boolean;
  role?: string;
} {
  let parentThreadId =
    asString(payload.parent_thread_id) ?? asString(payload.ParentSession);
  let isSubagent = parentThreadId !== undefined;
  let role: string | undefined;

  if (isRecord(payload.source) && 'subagent' in payload.source && payload.source.subagent != null) {
    isSubagent = true;
    const sub = payload.source.subagent;
    if (isRecord(sub)) {
      if (!parentThreadId) {
        parentThreadId = asString(sub.parent_thread_id);
      }
      if (isRecord(sub.thread_spawn)) {
        if (!parentThreadId) {
          parentThreadId = asString(sub.thread_spawn.parent_thread_id);
        }
        role =
          asString(sub.thread_spawn.agent_nickname) ??
          asString(sub.thread_spawn.agent_role);
      }
      if (!role) {
        role = asString(sub.agent_nickname) ?? asString(sub.agent_role);
      }
    }
  }

  if (!role) {
    role = asString(payload.agent_nickname) ?? asString(payload.agent_role);
  }

  return {
    ...(parentThreadId !== undefined ? { parentThreadId } : {}),
    isSubagent,
    ...(role !== undefined ? { role } : isSubagent ? { role: 'subagent' } : {}),
  };
}

function subtractCodexCache(raw: Record<string, unknown>): CodexTokenTotals {
  const rawInput = asNumber(raw.input_tokens) ?? 0;
  const cacheRead = asNumber(raw.cached_input_tokens) ?? 0;
  const cacheWrite = asNumber(raw.cache_write_input_tokens) ?? 0;
  const output = asNumber(raw.output_tokens) ?? 0;
  return {
    input: Math.max(0, rawInput - cacheRead - cacheWrite),
    output,
    cacheRead,
    cacheWrite,
  };
}

const SUMMARY_TAG_RE = /^<(summary|compaction_summary|context_summary)(?:\s[^>]*)?>([\s\S]*?)<\/\1>$/i;

function extractCompactionBlockText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.length > 0) parts.push(block);
      continue;
    }
    if (!isRecord(block)) continue;
    const type = asString(block.type);
    if (
      type === 'input_text' ||
      type === 'output_text' ||
      type === 'text' ||
      type === 'summary_text' ||
      type === 'compaction_summary'
    ) {
      const text = asStringAllowEmpty(block.text) ?? asStringAllowEmpty(block.summary);
      if (text !== undefined && text.length > 0) {
        parts.push(text);
      }
    }
  }
  return parts.join('\n');
}

function unwrapSummaryTag(text: string): { isExplicitSummary: boolean; text: string } {
  const trimmed = text.trim();
  const match = SUMMARY_TAG_RE.exec(trimmed);
  if (match) {
    return { isExplicitSummary: true, text: match[2].trim() };
  }
  return { isExplicitSummary: false, text: trimmed };
}

function extractRetainedContextSummary(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!isRecord(raw)) {
    return undefined;
  }
  const summaryRaw =
    asString(raw.summary)?.trim() ||
    extractCompactionBlockText(raw.summary).trim() ||
    asString(raw.text)?.trim() ||
    extractCompactionBlockText(raw.content).trim();
  const summary = summaryRaw ? unwrapSummaryTag(summaryRaw).text : '';

  const userMessages: string[] = [];
  if (Array.isArray(raw.user_messages)) {
    for (const entry of raw.user_messages) {
      let rawText = '';
      if (typeof entry === 'string') {
        rawText = entry.trim();
      } else if (isRecord(entry)) {
        rawText = (
          extractCompactionBlockText(entry.content) ||
          asString(entry.message) ||
          asString(entry.text) ||
          ''
        ).trim();
      }
      if (rawText && !isCodexHarnessText(rawText)) {
        userMessages.push(rawText);
      }
    }
  }

  const parts: string[] = [];
  if (summary) {
    parts.push(summary);
  }
  if (userMessages.length > 0) {
    parts.push(`Retained user messages:\n${userMessages.map((m) => `- ${m}`).join('\n')}`);
  }
  return parts.length > 0 ? parts.join('\n\n') : undefined;
}

function extractReplacementSummary(history: unknown[]): string | undefined {
  let fallbackText: string | undefined;

  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (!isRecord(entry)) continue;
    const entryType = asString(entry.type);
    const rawText = (
      asString(entry.summary) ||
      extractCompactionBlockText(entry.content) ||
      asString(entry.message) ||
      asString(entry.text) ||
      ''
    ).trim();
    if (!rawText) continue;

    const unwrapped = unwrapSummaryTag(rawText);
    const isSummaryEntry =
      entryType === 'compaction_summary' ||
      entryType === 'compaction' ||
      entryType === 'summary' ||
      unwrapped.isExplicitSummary;

    if (isSummaryEntry && unwrapped.text.length > 0) {
      return unwrapped.text;
    }

    if (fallbackText === undefined && !isCodexHarnessText(rawText)) {
      fallbackText = rawText;
    }
  }
  return fallbackText;
}

const MAX_RETAINED_USER_MSG_LEN = 240;

function hasEncryptedCompactionItem(replacement: unknown[] | undefined): boolean {
  if (!replacement) return false;
  return replacement.some(
    (entry) =>
      isRecord(entry) &&
      asString(entry.type) === 'compaction' &&
      Boolean(asString(entry.encrypted_content)),
  );
}

function collectRetainedUserMessages(
  retainedContext: unknown,
  replacement: unknown[] | undefined,
): string[] {
  const seen = new Set<string>();
  const messages: string[] = [];

  const pushIfValid = (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed || isCodexHarnessText(trimmed)) {
      return;
    }
    const cleaned = truncateTitle(trimmed, MAX_RETAINED_USER_MSG_LEN);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      messages.push(cleaned);
    }
  };

  if (isRecord(retainedContext) && Array.isArray(retainedContext.user_messages)) {
    for (const entry of retainedContext.user_messages) {
      if (typeof entry === 'string') {
        pushIfValid(entry);
      } else if (isRecord(entry)) {
        pushIfValid(
          extractCompactionBlockText(entry.content) ||
            asString(entry.message) ||
            asString(entry.text) ||
            '',
        );
      }
    }
  }

  if (replacement) {
    for (const entry of replacement) {
      if (!isRecord(entry)) continue;
      if (asString(entry.role) !== 'user') continue;
      pushIfValid(
        extractMessageText(entry.content) ||
          extractCompactionBlockText(entry.content) ||
          asString(entry.message) ||
          asString(entry.text) ||
          '',
      );
    }
  }

  return messages;
}

function parseSpawnTaskName(rawArgs: string): string | undefined {
  if (!rawArgs.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (!isRecord(parsed)) return undefined;
    const task =
      asString(parsed.task_name) ??
      asString(parsed.prompt) ??
      asString(parsed.message) ??
      asString(parsed.description);
    return task ? truncateTitle(task, 120) : undefined;
  } catch {
    return undefined;
  }
}

const SPAWN_OUTPUT_ID_RES = [
  /"agent_id"\s*:\s*"([0-9a-f-]{36})"/gi,
  /"thread_id"\s*:\s*"([0-9a-f-]{36})"/gi,
  /"agent_thread_id"\s*:\s*"([0-9a-f-]{36})"/gi,
] as const;

function isCodexSpawnCall(callNode: RawNode): boolean {
  if (callNode.toolRaw === 'spawn_agent') return true;
  if (callNode.toolRaw === 'exec' && typeof callNode.input === 'string') {
    return /spawn_agent/i.test(callNode.input);
  }
  return false;
}

function extractSpawnChildIdsFromOutput(output: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string | undefined) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };

  try {
    const parsedOut: unknown = JSON.parse(output);
    if (isRecord(parsedOut)) {
      addId(
        asString(parsedOut.agent_thread_id) ??
          asString(parsedOut.thread_id) ??
          asString(parsedOut.agent_id) ??
          asString(parsedOut.subagent_id) ??
          asString(parsedOut.subagentId),
      );
    }
  } catch {
    // Plain text or non-JSON output; regex scan below handles embedded JSON
  }

  const scanTargets = output.includes('\\"') ? [output, output.replace(/\\"/g, '"')] : [output];
  for (const target of scanTargets) {
    for (const baseRe of SPAWN_OUTPUT_ID_RES) {
      const re = new RegExp(baseRe.source, baseRe.flags);
      for (const match of target.matchAll(re)) {
        addId(match[1]);
      }
    }
  }

  return ids;
}

function attachChildIdsToCallNode(
  callNode: RawNode,
  childIds: Iterable<string>,
  spawnCallIdsByChildId: Map<string, string>,
  spawnTasksByCallId?: ReadonlyMap<string, string>,
  spawnTasksByChildId?: Map<string, string>,
): void {
  const callId = callNode.callId;
  const merged: string[] = [];
  const seen = new Set<string>();
  const addId = (id: string | undefined) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    merged.push(id);
  };

  addId(callNode.subagentId);
  if (callNode.subagentIds) {
    for (const id of callNode.subagentIds) addId(id);
  }
  for (const id of childIds) {
    addId(id);
    if (callId && !spawnCallIdsByChildId.has(id)) {
      spawnCallIdsByChildId.set(id, callId);
    }
    const task = callId ? spawnTasksByCallId?.get(callId) : undefined;
    if (task && spawnTasksByChildId && !spawnTasksByChildId.has(id)) {
      spawnTasksByChildId.set(id, task);
    }
  }

  if (merged.length > 0) {
    callNode.subagentId ??= merged[0];
    callNode.subagentIds = merged;
  }
}

function findMostRecentOpenExecCall(
  openExecCallIds: readonly string[],
  callNodesByCallId: ReadonlyMap<string, RawNode>,
): RawNode | undefined {
  for (let i = openExecCallIds.length - 1; i >= 0; i--) {
    const node = callNodesByCallId.get(openExecCallIds[i]);
    if (node && isCodexSpawnCall(node)) {
      return node;
    }
  }
  for (let i = openExecCallIds.length - 1; i >= 0; i--) {
    const node = callNodesByCallId.get(openExecCallIds[i]);
    if (node) return node;
  }
  return undefined;
}

async function parseCodexRolloutFiles(filePaths: string[]): Promise<ParsedCodexSession> {
  const fileStats = await Promise.all(
    filePaths.map(async (fp) => {
      const st = await stat(fp);
      return { filePath: fp, mtimeMs: st.mtimeMs, size: st.size };
    }),
  );
  fileStats.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const latest = fileStats[fileStats.length - 1];

  let sessionId = deriveSessionIdFromFilename(latest.filePath);
  let cwd = '';
  let title = '';
  let forkOf: string | undefined;
  let parentThreadId: string | undefined;
  let isSubagent = false;
  let role: string | undefined;
  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  let hasCompaction = false;
  let malformedCount = 0;
  let encryptedCompactionCount = 0;

  const nodes: RawNode[] = [];
  let seq = 0;
  const nextId = () => String(++seq);

  const pendingThinking: string[] = [];
  let lastUserText: string | undefined;
  let lastAssistantText: string | undefined;
  let nodesSinceCompact = 0;

  let latestTotalUsage: CodexTokenTotals | undefined;
  const accumulatedLastUsage: CodexTokenTotals = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  };
  let sawLastUsage = false;
  let lastContextTokens: number | undefined;
  let fallbackRecordTotal: CodexTokenTotals | undefined;

  const spawnTasksByCallId = new Map<string, string>();
  const spawnTasksByChildId = new Map<string, string>();
  const callNodesByCallId = new Map<string, RawNode>();
  const spawnCallIdsByChildId = new Map<string, string>();
  const openExecCallIds: string[] = [];
  const runtimeWorkspaceRoots: string[] = [];
  let emittedBaseInstructions = false;

  const noteTime = (time?: string) => {
    if (!time) return;
    if (!startedAt) startedAt = time;
    updatedAt = time;
  };

  const emitUser = (text: string, time: string | undefined, rawType: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;
    if (lastUserText !== undefined && lastUserText === trimmed) {
      return;
    }

    flushPendingThinking(nodes, pendingThinking, 'cx', nextId, time);

    if (isCodexHarnessText(trimmed)) {
      nodes.push({
        id: `cx-${nextId()}`,
        kind: 'notice',
        ...(time !== undefined ? { time } : {}),
        text: formatCodexHarnessNotice(trimmed),
        rawType,
      });
      nodesSinceCompact++;
      return;
    }

    if (!title) {
      title = truncateTitle(trimmed);
    }
    lastUserText = trimmed;
    lastAssistantText = undefined;
    nodes.push({
      id: `cx-${nextId()}`,
      kind: 'user',
      ...(time !== undefined ? { time } : {}),
      text: trimmed,
      rawType,
    });
    nodesSinceCompact++;
  };

  const emitAssistant = (text: string, time: string | undefined, rawType: string) => {
    const trimmed = text.trim();
    const thinking =
      pendingThinking.length > 0 ? pendingThinking.splice(0).join('\n\n') : undefined;

    if (!trimmed && !thinking) return;
    if (trimmed && lastAssistantText !== undefined && lastAssistantText === trimmed && !thinking) {
      return;
    }

    if (trimmed) {
      lastAssistantText = trimmed;
    }
    lastUserText = undefined;

    nodes.push({
      id: `cx-${nextId()}`,
      kind: 'assistant',
      ...(time !== undefined ? { time } : {}),
      text: trimmed,
      ...(thinking !== undefined ? { thinking } : {}),
      rawType,
    });
    nodesSinceCompact++;
  };

  const emitResponseItem = (payload: Record<string, unknown>, time: string | undefined) => {
    const itemType = asString(payload.type);
    if (!itemType) return;

    if (itemType === 'message') {
      const msgRole = asString(payload.role);
      const text = extractMessageText(payload.content);
      if (msgRole === 'user') {
        emitUser(text, time, 'response_item:message');
      } else if (msgRole === 'assistant') {
        emitAssistant(text, time, 'response_item:message');
      } else if (text.trim().length > 0) {
        const trimmed = text.trim();
        const prefix =
          msgRole === 'developer' || msgRole === 'system'
            ? `[系统提示词 · ${msgRole}]`
            : `[系统消息 · ${msgRole ?? 'unknown'}]`;
        nodes.push({
          id: `cx-${nextId()}`,
          kind: 'notice',
          ...(time !== undefined ? { time } : {}),
          text: `${prefix}\n${trimmed}`,
          rawType: `response_item:message:${msgRole ?? 'unknown'}`,
        });
        nodesSinceCompact++;
      }
      return;
    }

    if (itemType === 'reasoning') {
      const thinking = collectReasoningText(payload.summary, payload.content, payload.text);
      if (thinking) {
        pendingThinking.push(thinking);
      }
      return;
    }

    if (itemType === 'function_call' || itemType === 'custom_tool_call') {
      const name = asString(payload.name) ?? itemType;
      const callId = asString(payload.call_id) ?? asString(payload.id);
      const argsRaw =
        asStringAllowEmpty(payload.arguments) ??
        asStringAllowEmpty(payload.input) ??
        '';
      const { shell, workdir } = extractShellAndWorkdir(name, argsRaw);

      if (name === 'spawn_agent' && callId) {
        const task = parseSpawnTaskName(argsRaw);
        if (task) {
          spawnTasksByCallId.set(callId, task);
        }
      }

      const callNode: RawNode = {
        id: `cx-${nextId()}`,
        kind: 'call',
        ...(time !== undefined ? { time } : {}),
        toolRaw: name,
        ...(argsRaw.length > 0 ? { input: argsRaw } : {}),
        ...(shell !== undefined ? { shell } : {}),
        ...(workdir !== undefined ? { workdir } : {}),
        ...(callId !== undefined ? { callId } : {}),
        rawType: `response_item:${itemType}`,
      };
      if (callId) {
        callNodesByCallId.set(callId, callNode);
        if (name === 'exec') {
          openExecCallIds.push(callId);
        }
      }

      nodes.push(callNode);
      nodesSinceCompact++;
      return;
    }

    if (itemType === 'local_shell_call') {
      const callId = asString(payload.call_id) ?? asString(payload.id);
      const action = isRecord(payload.action) ? payload.action : undefined;
      const argv =
        action && Array.isArray(action.command)
          ? action.command.filter((item): item is string => typeof item === 'string')
          : [];
      const shell = argv.join(' ');
      const workdir = action ? asString(action.working_directory) : undefined;
      nodes.push({
        id: `cx-${nextId()}`,
        kind: 'call',
        ...(time !== undefined ? { time } : {}),
        toolRaw: 'shell',
        ...(shell.length > 0 ? { input: shell, shell } : {}),
        ...(workdir !== undefined ? { workdir } : {}),
        ...(callId !== undefined ? { callId } : {}),
        rawType: 'response_item:local_shell_call',
      });
      nodesSinceCompact++;
      return;
    }

    if (itemType === 'function_call_output' || itemType === 'custom_tool_call_output') {
      const callId = asString(payload.call_id);
      const output = stringifyOutput(payload.output);
      const isError = payload.is_error === true;
      if (callId) {
        const openIdx = openExecCallIds.lastIndexOf(callId);
        if (openIdx !== -1) {
          openExecCallIds.splice(openIdx, 1);
        }
        const callNode = callNodesByCallId.get(callId);
        if (callNode && isCodexSpawnCall(callNode)) {
          const detectedIds = extractSpawnChildIdsFromOutput(output);
          if (detectedIds.length > 0) {
            attachChildIdsToCallNode(
              callNode,
              detectedIds,
              spawnCallIdsByChildId,
              spawnTasksByCallId,
              spawnTasksByChildId,
            );
          }
        }
      }
      nodes.push({
        id: `cx-${nextId()}`,
        kind: 'result',
        ...(time !== undefined ? { time } : {}),
        ...(callId !== undefined ? { callId } : {}),
        result: output,
        isError,
        rawType: `response_item:${itemType}`,
      });
      nodesSinceCompact++;
    }
  };

  for (const fsInfo of fileStats) {
    const { lines, malformedCount: fileMalformed } = await readJsonlOrZstSafe(fsInfo.filePath);
    malformedCount += fileMalformed;
    let sawFileSessionMeta = false;

    for (const { value: line } of lines) {
      const topType = asString(line.type);
      const time = normalizeTimestamp(line.timestamp);
      noteTime(time);

      const payload = isRecord(line.payload) ? line.payload : undefined;

      if (topType === 'session_meta' && payload) {
        if (!sawFileSessionMeta) {
          sawFileSessionMeta = true;
          const metaSessionId =
            asString(payload.id) ??
            asString(payload.thread_id) ??
            asString(payload.session_id);
          if (metaSessionId) {
            sessionId = metaSessionId;
          }
          const subMeta = extractSubagentMeta(payload);
          if (subMeta.isSubagent) {
            isSubagent = true;
          }
          if (subMeta.parentThreadId && !parentThreadId) {
            parentThreadId = subMeta.parentThreadId;
          }
          if (subMeta.role && !role) {
            role = subMeta.role;
          }
        }
        const metaCwd = asString(payload.cwd);
        if (metaCwd && !cwd) {
          cwd = metaCwd;
        }
        const forkedFrom = asString(payload.forked_from_id);
        if (forkedFrom && !forkOf) {
          forkOf = forkedFrom;
        }
        if (runtimeWorkspaceRoots.length === 0 && payload.runtime_workspace_roots !== undefined) {
          runtimeWorkspaceRoots.push(...parseWorkspaceRoots(payload.runtime_workspace_roots));
        }
        if (!emittedBaseInstructions && isRecord(payload.base_instructions)) {
          const baseText = asString(payload.base_instructions.text)?.trim();
          if (baseText) {
            emittedBaseInstructions = true;
            const baseNode: RawNode = {
              id: `cx-${nextId()}`,
              kind: 'notice',
              ...(time !== undefined ? { time } : {}),
              text: `[系统提示词 · base_instructions]\n${baseText}`,
              rawType: 'session_meta:base_instructions',
            };
            if (nodes.length === 0) {
              nodes.push(baseNode);
            } else {
              nodes.unshift(baseNode);
            }
            nodesSinceCompact++;
          }
        }
        continue;
      }

      if (topType === 'turn_context' && payload) {
        const turnCwd = asString(payload.cwd);
        if (turnCwd && !cwd) {
          cwd = turnCwd;
        }
        continue;
      }

      if (topType === 'response_item' && payload) {
        emitResponseItem(payload, time);
        continue;
      }

      if (topType === 'event_msg' && payload) {
        const evType = asString(payload.type);
        if (evType === 'user_message') {
          const msg = asString(payload.message) ?? '';
          emitUser(msg, time, 'event_msg:user_message');
        } else if (evType === 'agent_message') {
          const msg = asString(payload.message) ?? '';
          emitAssistant(msg, time, 'event_msg:agent_message');
        } else if (evType === 'token_count' && isRecord(payload.info)) {
          const info = payload.info;
          if (isRecord(info.total_token_usage)) {
            latestTotalUsage = subtractCodexCache(info.total_token_usage);
          } else if (isRecord(info.last_token_usage)) {
            const last = subtractCodexCache(info.last_token_usage);
            accumulatedLastUsage.input += last.input;
            accumulatedLastUsage.output += last.output;
            accumulatedLastUsage.cacheRead += last.cacheRead;
            accumulatedLastUsage.cacheWrite += last.cacheWrite;
            sawLastUsage = true;
          }
          if (isRecord(info.last_token_usage)) {
            const ctx = asNumber(info.last_token_usage.input_tokens);
            if (ctx !== undefined) {
              lastContextTokens = ctx;
            }
          }
        } else if (
          evType === 'item_completed' &&
          isRecord(payload.item) &&
          payload.item.type === 'SubAgentActivity' &&
          payload.item.kind === 'started'
        ) {
          const callId = asString(payload.item.id);
          const childId = asString(payload.item.agent_thread_id);
          if (callId && childId) {
            const callNode = callNodesByCallId.get(callId);
            if (callNode) {
              attachChildIdsToCallNode(
                callNode,
                [childId],
                spawnCallIdsByChildId,
                spawnTasksByCallId,
                spawnTasksByChildId,
              );
            } else {
              spawnCallIdsByChildId.set(childId, callId);
              const task = spawnTasksByCallId.get(callId);
              if (task) {
                spawnTasksByChildId.set(childId, task);
              }
            }
          }
        } else if (
          evType === 'item_completed' &&
          isRecord(payload.item) &&
          payload.item.type === 'CollabAgentToolCall' &&
          payload.item.tool === 'spawn_agent'
        ) {
          const receiverIds: string[] = [];
          if (Array.isArray(payload.item.receiver_thread_ids)) {
            for (const id of payload.item.receiver_thread_ids) {
              if (typeof id === 'string' && id.length > 0) {
                receiverIds.push(id);
              }
            }
          }
          if (Array.isArray(payload.item.receiver_agents)) {
            for (const agentEntry of payload.item.receiver_agents) {
              if (isRecord(agentEntry)) {
                const tid = asString(agentEntry.thread_id);
                if (tid) receiverIds.push(tid);
              }
            }
          }
          if (receiverIds.length > 0) {
            const itemCallId = asString(payload.item.call_id) ?? asString(payload.item.id);
            const directCall = itemCallId ? callNodesByCallId.get(itemCallId) : undefined;
            const targetCall =
              (directCall &&
              (directCall.toolRaw === 'spawn_agent' || directCall.toolRaw === 'exec')
                ? directCall
                : undefined) ?? findMostRecentOpenExecCall(openExecCallIds, callNodesByCallId);
            if (targetCall) {
              attachChildIdsToCallNode(
                targetCall,
                receiverIds,
                spawnCallIdsByChildId,
                spawnTasksByCallId,
                spawnTasksByChildId,
              );
            }
          }
        } else if (evType === 'sub_agent_activity' && payload.kind === 'started') {
          const callId = asString(payload.event_id);
          const childId = asString(payload.agent_thread_id);
          if (callId && childId) {
            const callNode = callNodesByCallId.get(callId);
            if (callNode) {
              attachChildIdsToCallNode(
                callNode,
                [childId],
                spawnCallIdsByChildId,
                spawnTasksByCallId,
                spawnTasksByChildId,
              );
            } else {
              spawnCallIdsByChildId.set(childId, callId);
              const task = spawnTasksByCallId.get(callId);
              if (task) {
                spawnTasksByChildId.set(childId, task);
              }
            }
          }
        }
        continue;
      }

      if (topType === 'compacted' && payload) {
        hasCompaction = true;
        flushPendingThinking(nodes, pendingThinking, 'cx', nextId, time);
        lastUserText = undefined;
        lastAssistantText = undefined;

        const replacement = Array.isArray(payload.replacement_history)
          ? payload.replacement_history
          : undefined;
        if (nodes.length === 0 && replacement) {
          for (const rawItem of replacement) {
            if (isRecord(rawItem)) {
              emitResponseItem(rawItem, time);
            }
          }
        }

        const msgSummary = asString(payload.message)?.trim();
        let compactSummary: string;

        if (!msgSummary && hasEncryptedCompactionItem(replacement)) {
          encryptedCompactionCount++;
          const retainedUserMessages = collectRetainedUserMessages(
            payload.retained_context,
            replacement,
          );
          compactSummary =
            retainedUserMessages.length > 0
              ? `[Codex 服务端加密压缩摘要，本地无法解密]\n保留的用户诉求：\n${retainedUserMessages.map((m) => `- ${m}`).join('\n')}`
              : '[Codex 服务端加密压缩摘要，本地无法解密]';
        } else {
          const retainedSummary = extractRetainedContextSummary(payload.retained_context);
          const replacementSummary = replacement ? extractReplacementSummary(replacement) : undefined;

          if (msgSummary && retainedSummary) {
            if (retainedSummary.includes(msgSummary)) {
              compactSummary = retainedSummary;
            } else if (msgSummary.includes(retainedSummary)) {
              compactSummary = msgSummary;
            } else {
              compactSummary = `${msgSummary}\n\n${retainedSummary}`;
            }
          } else {
            compactSummary =
              msgSummary ||
              retainedSummary ||
              replacementSummary ||
              'Earlier conversation history was compacted.';
          }
        }

        const coversCount = nodesSinceCompact;
        nodes.push({
          id: `cx-${nextId()}`,
          kind: 'compact',
          ...(time !== undefined ? { time } : {}),
          compactSummary,
          ...(coversCount > 0 ? { compactCoversCount: coversCount } : {}),
          rawType: 'compacted',
        });
        nodesSinceCompact = 0;
        continue;
      }

      if (topType === 'token_usage_record' && payload) {
        if (isRecord(payload.thread_token_usage)) {
          fallbackRecordTotal = subtractCodexCache(payload.thread_token_usage);
        } else if (isRecord(payload.usage)) {
          const u = subtractCodexCache(payload.usage);
          accumulatedLastUsage.input += u.input;
          accumulatedLastUsage.output += u.output;
          accumulatedLastUsage.cacheRead += u.cacheRead;
          accumulatedLastUsage.cacheWrite += u.cacheWrite;
          sawLastUsage = true;
        }
      }
    }
  }

  flushPendingThinking(nodes, pendingThinking, 'cx', nextId, updatedAt);

  const chosenTotal =
    latestTotalUsage ?? (sawLastUsage ? accumulatedLastUsage : fallbackRecordTotal);
  const usage: UsageStats | undefined = chosenTotal
    ? {
        total: chosenTotal,
        ...(lastContextTokens !== undefined ? { lastContextTokens } : {}),
      }
    : undefined;

  const losses = buildMalformedLoss(malformedCount);
  if (encryptedCompactionCount > 0) {
    losses.push({
      stage: 'parse',
      code: 'ENCRYPTED_COMPACTION_SUMMARY',
      message: 'Codex server-side compaction summary is encrypted and cannot be decrypted locally.',
      ...(encryptedCompactionCount > 1 ? { count: encryptedCompactionCount } : {}),
    });
  }

  return {
    sessionId,
    cwd,
    title: title || sessionId,
    ...(forkOf !== undefined ? { forkOf } : {}),
    ...(parentThreadId !== undefined ? { parentThreadId } : {}),
    isSubagent,
    ...(role !== undefined ? { role } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    updatedAt: updatedAt ?? new Date(latest.mtimeMs).toISOString(),
    mtimeMs: latest.mtimeMs,
    fileSize: latest.size,
    sourcePath: latest.filePath,
    hasCompaction,
    nodes,
    ...(usage !== undefined ? { usage } : {}),
    losses,
    spawnTasksByChildId,
    spawnCallIdsByChildId,
    ...(runtimeWorkspaceRoots.length > 0 ? { runtimeWorkspaceRoots } : {}),
  };
}

function toRawGraph(
  parsed: ParsedCodexSession,
  subagents: RawSubagentRef[],
): RawSessionGraph {
  return {
    meta: {
      agent: 'codex',
      sessionId: parsed.sessionId,
      title: parsed.title,
      cwd: parsed.cwd,
      ...(parsed.projectId !== undefined ? { projectId: parsed.projectId } : {}),
      ...(parsed.projectName !== undefined ? { projectName: parsed.projectName } : {}),
      sourcePath: parsed.sourcePath,
      ...(parsed.startedAt !== undefined ? { startedAt: parsed.startedAt } : {}),
      ...(parsed.updatedAt !== undefined ? { updatedAt: parsed.updatedAt } : {}),
      mtimeMs: parsed.mtimeMs,
      fileSize: parsed.fileSize,
      parserVersion: PARSER_VERSION,
      ...(parsed.forkOf !== undefined ? { forkOf: parsed.forkOf } : {}),
    },
    nodes: parsed.nodes,
    ...(subagents.length > 0 ? { subagents } : {}),
    ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
    ...(parsed.losses.length > 0 ? { losses: parsed.losses } : {}),
  };
}

function linkKnownChildrenToSpawnCalls(parentSession: ParsedCodexSession, children: readonly ParsedCodexSession[]): void {
  if (children.length === 0) return;
  const resultByCallId = new Map<string, string>();
  for (const node of parentSession.nodes) {
    if (node.kind === 'result' && node.callId) {
      const text = node.result ?? node.text ?? '';
      if (text) {
        resultByCallId.set(node.callId, text);
      }
    }
  }

  for (const node of parentSession.nodes) {
    if (node.kind !== 'call' || !isCodexSpawnCall(node)) continue;
    const outputText = node.result ?? (node.callId ? resultByCallId.get(node.callId) : undefined);
    if (!outputText) continue;
    const matchedChildIds = children
      .map((c) => c.sessionId)
      .filter((cid) => textMentionsId(outputText, cid));
    if (matchedChildIds.length > 0) {
      attachChildIdsToCallNode(node, matchedChildIds, parentSession.spawnCallIdsByChildId);
    }
  }
}

function buildSubagentRefs(
  parentSession: ParsedCodexSession,
  childrenByParent: ReadonlyMap<string, ParsedCodexSession[]>,
  seenIds: ReadonlySet<string>,
): RawSubagentRef[] {
  const children = childrenByParent.get(parentSession.sessionId) ?? [];
  linkKnownChildrenToSpawnCalls(parentSession, children);
  return children.map((child) => {
    const task =
      parentSession.spawnTasksByChildId.get(child.sessionId) ??
      (child.title !== child.sessionId ? child.title : undefined);
    const spawnCallId = parentSession.spawnCallIdsByChildId.get(child.sessionId);

    if (seenIds.has(child.sessionId)) {
      return {
        id: child.sessionId,
        ...(child.role !== undefined ? { role: child.role } : {}),
        ...(task !== undefined ? { task } : {}),
        ...(spawnCallId !== undefined ? { spawnCallId } : {}),
        mtimeMs: child.mtimeMs,
        parseError: `Cyclic parent reference detected for session ${child.sessionId}`,
      };
    }

    const nextSeen = new Set(seenIds);
    nextSeen.add(child.sessionId);
    const nestedSubs = buildSubagentRefs(child, childrenByParent, nextSeen);

    return {
      id: child.sessionId,
      ...(child.role !== undefined ? { role: child.role } : {}),
      ...(task !== undefined ? { task } : {}),
      ...(spawnCallId !== undefined ? { spawnCallId } : {}),
      mtimeMs: child.mtimeMs,
      graph: toRawGraph(child, nestedSubs),
    };
  });
}

/**
 * Creates the built-in Codex CLI adapter plugin.
 */
export function createCodexPlugin(opts?: CodexPluginOptions): AgentPlugin {
  const rootDir = opts?.rootDir ?? defaultCodexRoot();
  const isSessionsDir = path.basename(rootDir) === 'sessions';
  const codexHome = isSessionsDir ? path.dirname(rootDir) : rootDir;
  const archivedDir = isSessionsDir ? path.join(codexHome, 'archived_sessions') : undefined;

  async function hasAnyScanDir(): Promise<boolean> {
    if (await dirExists(rootDir)) return true;
    return archivedDir !== undefined && (await dirExists(archivedDir));
  }

  async function loadAllParsed(): Promise<{
    byId: Map<string, ParsedCodexSession>;
    childrenByParent: Map<string, ParsedCodexSession[]>;
  }> {
    const rolloutExts = ['.jsonl', '.jsonl.zst', '.jsonl.zstd'] as const;
    const scanDirs = [rootDir, ...(archivedDir !== undefined ? [archivedDir] : [])];
    const [fileLists, titleById, globalState] = await Promise.all([
      Promise.all(scanDirs.map((dir) => walkJsonlFiles(dir, rolloutExts))),
      readSessionIndex(codexHome),
      readCodexGlobalState(codexHome),
    ]);
    const files = [...new Set(fileLists.flat())];
    const parsedList = await Promise.all(files.map((fp) => parseCodexRolloutFiles([fp])));

    const groupedFiles = new Map<string, string[]>();
    for (let i = 0; i < files.length; i++) {
      const sid = parsedList[i].sessionId;
      const list = groupedFiles.get(sid) ?? [];
      list.push(files[i]);
      groupedFiles.set(sid, list);
    }

    const byId = new Map<string, ParsedCodexSession>();
    for (const [sid, group] of groupedFiles.entries()) {
      if (group.length === 1) {
        const single = parsedList.find((p) => p.sessionId === sid);
        if (single) byId.set(sid, single);
      } else {
        byId.set(sid, await parseCodexRolloutFiles(group));
      }
    }

    for (const session of byId.values()) {
      const indexTitle = titleById.get(session.sessionId);
      if (indexTitle) {
        session.title = indexTitle;
      }

      const assignedProjectId = globalState.assignments.get(session.sessionId);
      if (assignedProjectId) {
        session.projectId = assignedProjectId;
        const proj = globalState.projects.get(assignedProjectId);
        if (proj?.name) {
          session.projectName = proj.name;
        }
        continue;
      }

      if (globalState.projectlessThreadIds.has(session.sessionId)) {
        continue;
      }

      const candidatePaths: string[] = [];
      if (session.cwd) {
        candidatePaths.push(session.cwd);
      }
      if (!session.cwd || isWorktreeCwd(session.cwd)) {
        const sqliteRoots = globalState.runtimeWorkspaceRootsByThreadId.get(session.sessionId) ?? [];
        const inlineRoots = session.runtimeWorkspaceRoots ?? [];
        candidatePaths.push(...sqliteRoots, ...inlineRoots);
      }

      const matchedProject = resolveProjectByLongestPrefix(
        candidatePaths,
        globalState.projects.values(),
      );
      if (matchedProject) {
        session.projectId = matchedProject.id;
        session.projectName = matchedProject.name;
      }
    }

    const childrenByParent = new Map<string, ParsedCodexSession[]>();
    for (const session of byId.values()) {
      if (session.parentThreadId) {
        const list = childrenByParent.get(session.parentThreadId) ?? [];
        list.push(session);
        childrenByParent.set(session.parentThreadId, list);
      }
    }

    return { byId, childrenByParent };
  }

  return {
    id: 'codex',
    displayName: 'Codex CLI',
    version: PARSER_VERSION,

    async detect(): Promise<boolean> {
      return hasAnyScanDir();
    },

    async listSessions(listOpts?: ListOptions): Promise<SessionSummary[]> {
      if (!(await hasAnyScanDir())) {
        return [];
      }
      const { byId, childrenByParent } = await loadAllParsed();
      const summaries: SessionSummary[] = [];

      for (const session of byId.values()) {
        // Exclude child subagent sessions from top-level listing so they appear under their parent.
        if (session.parentThreadId || session.isSubagent) {
          continue;
        }
        const children = childrenByParent.get(session.sessionId) ?? [];
        summaries.push({
          id: session.sessionId,
          agent: 'codex',
          title: session.title,
          cwd: session.cwd,
          ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
          ...(session.projectName !== undefined ? { projectName: session.projectName } : {}),
          ...(session.startedAt !== undefined ? { startedAt: session.startedAt } : {}),
          ...(session.updatedAt !== undefined ? { updatedAt: session.updatedAt } : {}),
          sourcePath: session.sourcePath,
          mtimeMs: session.mtimeMs,
          fileSize: session.fileSize,
          ...(session.hasCompaction ? { hasCompaction: true } : {}),
          subagentCount: children.length,
          pendingCallCount: countPendingCalls(session.nodes),
          ...(session.forkOf !== undefined ? { forkOf: session.forkOf } : {}),
          ...(session.usage !== undefined ? { tokenUsage: session.usage } : {}),
        });
      }

      return filterAndSortSessions(summaries, listOpts);
    },

    async listProjects(): Promise<ProjectInfo[]> {
      const globalState = await readCodexGlobalState(codexHome);
      const list: ProjectInfo[] = [];
      for (const proj of globalState.projects.values()) {
        list.push({
          id: proj.id,
          agent: 'codex',
          name: proj.name,
          ...(proj.rootPaths.length > 0 ? { rootPaths: proj.rootPaths } : {}),
          ...(proj.order !== undefined ? { order: proj.order } : {}),
        });
      }
      list.sort((a, b) => {
        const oa = a.order ?? Number.POSITIVE_INFINITY;
        const ob = b.order ?? Number.POSITIVE_INFINITY;
        if (oa !== ob) return oa - ob;
        return a.name.localeCompare(b.name);
      });
      return list;
    },

    async parseSession(sessionId: string): Promise<RawSessionGraph> {
      const { byId, childrenByParent } = await loadAllParsed();
      const rootSession = byId.get(sessionId);
      if (!rootSession) {
        throw new Error(`Codex session "${sessionId}" not found under ${rootDir}`);
      }
      const subagents = buildSubagentRefs(
        rootSession,
        childrenByParent,
        new Set([rootSession.sessionId]),
      );
      return toRawGraph(rootSession, subagents);
    },
  };
}
