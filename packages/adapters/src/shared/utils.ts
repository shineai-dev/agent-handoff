import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ListOptions, LossEntry, ProjectInfo, RawNode, SessionSummary } from '@agent-handoff/core';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function asStringAllowEmpty(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const info = await stat(dirPath);
    return info.isDirectory();
  } catch {
    return false;
  }
}

export async function resolveDistinctExistingDirs(candidates: string[]): Promise<string[]> {
  const seen = new Set<string>();
  const existing: string[] = [];

  for (const dir of candidates) {
    if (!(await dirExists(dir))) {
      continue;
    }
    let canonical: string;
    try {
      canonical = await realpath(dir);
    } catch {
      canonical = path.resolve(dir);
    }
    const key = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
    if (!seen.has(key)) {
      seen.add(key);
      existing.push(dir);
    }
  }

  return existing;
}

export function serializeArguments(args: unknown): string {
  if (typeof args === 'string') {
    return args;
  }
  if (args === undefined || args === null) {
    return '';
  }
  return JSON.stringify(args);
}

export async function walkJsonlFiles(
  rootDir: string,
  extensions: readonly string[] = ['.jsonl'],
): Promise<string[]> {
  if (!(await dirExists(rootDir))) {
    return [];
  }

  const results: string[] = [];
  const visitedDirs = new Set<string>();

  async function visit(currentDir: string): Promise<void> {
    let canonical: string;
    try {
      canonical = await realpath(currentDir);
    } catch {
      return;
    }
    if (visitedDirs.has(canonical)) {
      return;
    }
    visitedDirs.add(canonical);

    let entries;
    try {
      entries = await readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const fullPath = path.join(currentDir, entry.name);
      let isFile = entry.isFile();
      let isDirectory = entry.isDirectory();

      if (entry.isSymbolicLink()) {
        try {
          const target = await stat(fullPath);
          isFile = target.isFile();
          isDirectory = target.isDirectory();
        } catch {
          continue;
        }
      }

      if (isDirectory) {
        await visit(fullPath);
      } else if (
        isFile &&
        extensions.some((ext) => entry.name.toLowerCase().endsWith(ext))
      ) {
        results.push(fullPath);
      }
    }
  }

  await visit(rootDir);
  return results;
}

export function normalizeTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  return undefined;
}

export function truncateTitle(text: string, maxLen = 160): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

export function buildMalformedLoss(malformedCount: number): LossEntry[] {
  if (malformedCount <= 0) {
    return [];
  }
  return [
    {
      stage: 'parse',
      code: 'MALFORMED_JSONL',
      message: `Skipped ${malformedCount} malformed JSONL line(s)`,
      count: malformedCount,
    },
  ];
}

export function countPendingCalls(nodes: RawNode[]): number {
  const callsByCallId = new Map<string, number[]>();
  const pairedCallIndices = new Set<number>();
  const pairedResultIndices = new Set<number>();

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.kind !== 'call') continue;
    if (
      node.result !== undefined ||
      Boolean(node.isError) ||
      node.status === 'ok' ||
      node.status === 'error'
    ) {
      pairedCallIndices.add(i);
    }
    if (node.callId) {
      const list = callsByCallId.get(node.callId) ?? [];
      list.push(i);
      callsByCallId.set(node.callId, list);
    }
  }

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node.kind !== 'result' || !node.callId) continue;
    const candidates = callsByCallId.get(node.callId);
    if (!candidates || candidates.length === 0) continue;
    const targetIdx = candidates.find((idx) => !pairedCallIndices.has(idx)) ?? candidates[0];
    pairedCallIndices.add(targetIdx);
    pairedResultIndices.add(i);
  }

  let pending = 0;
  let hasSubsequentProgress = false;

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (node.kind === 'call') {
      if (
        node.status !== 'interrupted' &&
        !pairedCallIndices.has(i) &&
        !hasSubsequentProgress
      ) {
        pending++;
      }
      if (pairedCallIndices.has(i)) {
        hasSubsequentProgress = true;
      }
      continue;
    }

    if (
      node.kind === 'user' ||
      node.kind === 'compact' ||
      (node.kind === 'assistant' && (node.text ?? '').trim().length > 0) ||
      (node.kind === 'result' && pairedResultIndices.has(i))
    ) {
      hasSubsequentProgress = true;
    }
  }

  return pending;
}

export function stringifyOutput(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (isRecord(item)) {
        const text = asStringAllowEmpty(item.text) ?? asStringAllowEmpty(item.output);
        if (text !== undefined) {
          parts.push(text);
        }
      }
    }
    return parts.length > 0 ? parts.join('\n') : JSON.stringify(value);
  }
  if (isRecord(value)) {
    const text = asStringAllowEmpty(value.text) ?? asStringAllowEmpty(value.output);
    if (text !== undefined) {
      return text;
    }
    return JSON.stringify(value);
  }
  if (value === undefined || value === null) {
    return '';
  }
  return String(value);
}

function formatShellArgv(argv: string[]): string {
  if (argv.length === 3 && (argv[1] === '-lc' || argv[1] === '-c')) {
    return argv[2];
  }
  return argv
    .map((arg) => (/[\s'"\\$`*?[\]{}()<>|&;#~!]/.test(arg) || arg === '' ? JSON.stringify(arg) : arg))
    .join(' ');
}

export function extractShellAndWorkdir(
  toolName: string | undefined,
  rawArgs: string,
): { shell?: string; workdir?: string } {
  if (!rawArgs.trim()) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (!isRecord(parsed)) {
      return {};
    }
    const workdir =
      asString(parsed.workdir) ?? asString(parsed.working_directory) ?? asString(parsed.cwd);
    let shell: string | undefined;

    const lowerTool = toolName?.trim().toLowerCase() ?? '';
    const isShellTool =
      lowerTool === 'exec_command' ||
      lowerTool === 'shell' ||
      lowerTool === 'shell_command' ||
      lowerTool === 'container.exec' ||
      lowerTool === 'bash' ||
      lowerTool === 'run_command' ||
      lowerTool === 'local_shell_call';

    if (isShellTool || typeof parsed.cmd === 'string' || parsed.command !== undefined) {
      if (typeof parsed.cmd === 'string' && parsed.cmd.length > 0) {
        shell = parsed.cmd;
      } else if (typeof parsed.command === 'string' && parsed.command.length > 0) {
        shell = parsed.command;
      } else if (Array.isArray(parsed.command)) {
        const argv = parsed.command.filter((item): item is string => typeof item === 'string');
        if (argv.length > 0) {
          shell = formatShellArgv(argv);
        }
      }
    }

    return {
      ...(shell !== undefined ? { shell } : {}),
      ...(workdir !== undefined ? { workdir } : {}),
    };
  } catch {
    return {};
  }
}

function normalizeCwd(cwd: string): string {
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function cwdBasename(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return '';
  if (trimmed === '/' || /^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return trimmed;
  }
  const stripped = trimmed.replace(/[\\/]+$/, '');
  const parts = stripped.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path.basename(stripped);
}

export function normalizeProjectCwdId(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return '';
  let slash = trimmed.replace(/\\/g, '/');
  if (slash.length > 1 && !/^[A-Za-z]:\/$/.test(slash)) {
    slash = slash.replace(/\/+$/, '');
  }
  const isWin =
    process.platform === 'win32' || /^[A-Za-z]:(?:\/|$)/.test(slash) || slash.startsWith('//');
  return isWin ? slash.toLowerCase() : slash;
}

export function projectFieldsFromCwd(
  cwd: string,
): { projectId?: string; projectName?: string } {
  const projectId = normalizeProjectCwdId(cwd);
  if (!projectId) return {};
  const projectName = cwdBasename(cwd) || projectId;
  return { projectId, projectName };
}

const TEMP_WORKSPACE_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])AppData[\\/]Local[\\/]Temp(?:[\\/]|$)/i,
  /(?:^|[\\/])AppData[\\/]Local[\\/]InterviewAll[\\/]agent-cwd(?:[\\/]|$)/i,
  /(?:^|[\\/])\.learnall[\\/]topic(?:[\\/]|$)/i,
  /^(?:[A-Za-z]:)?[\\/](?:private[\\/])?tmp(?:[\\/]|$)/i,
  /(?:^|[\\/])var[\\/]folders[\\/]/i,
];

/**
 * Returns true when `rawPath` is an OS temporary directory that should remain
 * ungrouped rather than appearing in `listProjects()`.
 */
export function isTempWorkspacePath(rawPath: string): boolean {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return false;
  return TEMP_WORKSPACE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function collectProjectsFromCwds(agent: string, cwds: Iterable<string>): ProjectInfo[] {
  const byId = new Map<string, ProjectInfo>();
  for (const rawCwd of cwds) {
    const trimmed = rawCwd.trim();
    if (!trimmed) continue;
    const id = normalizeProjectCwdId(trimmed);
    if (!id || byId.has(id)) continue;
    const name = cwdBasename(trimmed) || id;
    byId.set(id, {
      id,
      agent,
      name,
      rootPaths: [trimmed],
    });
  }
  return [...byId.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function summaryTimestamp(summary: SessionSummary): number {
  if (summary.updatedAt) {
    const parsed = Date.parse(summary.updatedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof summary.mtimeMs === 'number' && Number.isFinite(summary.mtimeMs)) {
    return summary.mtimeMs;
  }
  if (summary.startedAt) {
    const parsed = Date.parse(summary.startedAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function filterAndSortSessions(
  sessions: SessionSummary[],
  opts?: ListOptions,
): SessionSummary[] {
  let filtered = sessions;

  if (opts?.cwd && opts.cwd.trim().length > 0) {
    const targetCwd = normalizeCwd(opts.cwd);
    filtered = filtered.filter((s) => normalizeCwd(s.cwd) === targetCwd);
  }

  const query = opts?.query?.trim().toLowerCase();
  if (query) {
    filtered = filtered.filter((s) =>
      [s.title, s.id, s.cwd, s.agent].some(
        (field) => typeof field === 'string' && field.toLowerCase().includes(query),
      ),
    );
  }

  filtered.sort((a, b) => summaryTimestamp(b) - summaryTimestamp(a));

  if (opts?.limit !== undefined && opts.limit >= 0) {
    filtered = filtered.slice(0, opts.limit);
  }

  return filtered;
}

export function collectReasoningText(...fields: unknown[]): string {
  const parts: string[] = [];
  const collect = (field: unknown) => {
    if (typeof field === 'string' && field.trim().length > 0) {
      parts.push(field.trim());
      return;
    }
    if (!Array.isArray(field)) return;
    for (const item of field) {
      if (typeof item === 'string' && item.trim().length > 0) {
        parts.push(item.trim());
      } else if (isRecord(item)) {
        const text = asString(item.text);
        if (text && text.trim().length > 0) {
          parts.push(text.trim());
        }
      }
    }
  };

  for (const field of fields) {
    collect(field);
  }
  return parts.join('\n\n');
}

export function flushPendingThinking(nodes: RawNode[], pendingThinking: string[], idPrefix: string, nextId: () => string, time?: string): void {
  if (pendingThinking.length === 0) {
    return;
  }
  const thinking = pendingThinking.join('\n\n').trim();
  pendingThinking.length = 0;
  if (!thinking) {
    return;
  }

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (node.kind === 'user' || node.kind === 'compact') {
      break;
    }
    if (node.kind === 'assistant') {
      node.thinking = node.thinking ? `${node.thinking}\n\n${thinking}` : thinking;
      return;
    }
  }

  nodes.push({
    id: `${idPrefix}-${nextId()}`,
    kind: 'assistant',
    ...(time !== undefined ? { time } : {}),
    text: '',
    thinking,
  });
}

const SUBAGENT_TOOL_RE =
  /^(?:task|agent|subagent|delegate|spawn_agent|invoke_subagent|run_subagent|call_agent)$/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function textMentionsId(text: string | undefined, id: string): boolean {
  if (!text || !id) return false;
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_-])${escapeRegExp(id)}(?:$|[^A-Za-z0-9_-])`);
  return pattern.test(text);
}

/**
 * Links parent tool-call RawNodes (`Task`/`Agent`/`subagent`/`delegate` or any call
 * whose result mentions a known child subagent ID) to child session IDs.
 * Sets `call.subagentId` in place and returns `Map<childId, spawnCallId>`.
 */
export function linkParentCallsToChildren(
  nodes: RawNode[],
  childIds: readonly string[],
): Map<string, string> {
  const spawnCallIdByChildId = new Map<string, string>();
  if (childIds.length === 0) {
    return spawnCallIdByChildId;
  }

  const childSet = new Set(childIds);
  const resultByCallId = new Map<string, string>();
  for (const node of nodes) {
    if (node.kind === 'result' && node.callId) {
      const text = node.result ?? node.text ?? '';
      if (text) {
        resultByCallId.set(node.callId, text);
      }
    }
  }

  for (const node of nodes) {
    if (node.kind !== 'call') continue;

    if (node.subagentId && childSet.has(node.subagentId)) {
      if (node.callId && !spawnCallIdByChildId.has(node.subagentId)) {
        spawnCallIdByChildId.set(node.subagentId, node.callId);
      }
      continue;
    }

    const resultText = node.result ?? (node.callId ? resultByCallId.get(node.callId) : undefined);
    const toolName = node.toolRaw?.trim() ?? '';
    const isSubagentTool =
      SUBAGENT_TOOL_RE.test(toolName) || /subagent|delegate/i.test(toolName);

    let matchedChildId: string | undefined;
    for (const childId of childIds) {
      if (
        textMentionsId(resultText, childId) ||
        (isSubagentTool && (textMentionsId(node.input, childId) || textMentionsId(node.text, childId)))
      ) {
        matchedChildId = childId;
        break;
      }
    }

    if (matchedChildId) {
      node.subagentId ??= matchedChildId;
      if (node.callId && !spawnCallIdByChildId.has(matchedChildId)) {
        spawnCallIdByChildId.set(matchedChildId, node.callId);
      }
    }
  }

  return spawnCallIdByChildId;
}

/**
 * Extracts fulfilled values from `Promise.allSettled` results, skipping rejected tasks.
 */
export function collectFulfilled<T>(results: PromiseSettledResult<T>[]): T[] {
  const values: T[] = [];
  for (const res of results) {
    if (res.status === 'fulfilled') {
      values.push(res.value);
    }
  }
  return values;
}
