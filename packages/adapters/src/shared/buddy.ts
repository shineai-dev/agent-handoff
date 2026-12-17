import { readdir, readFile, realpath, stat } from 'node:fs/promises';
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
import { readJsonlSafe } from './jsonl.js';
import {
  asNumber,
  asString,
  asStringAllowEmpty,
  buildMalformedLoss,
  collectFulfilled,
  collectProjectsFromCwds,
  collectReasoningText,
  countPendingCalls,
  dirExists,
  extractShellAndWorkdir,
  filterAndSortSessions,
  flushPendingThinking,
  isRecord,
  isTempWorkspacePath,
  linkParentCallsToChildren,
  normalizeTimestamp,
  projectFieldsFromCwd,
  resolveDistinctExistingDirs,
  serializeArguments,
  stringifyOutput,
  truncateTitle,
  walkJsonlFiles,
} from './utils.js';

const PARSER_VERSION = '1.0.0';
const SCENE_TAG_RE = /^@[\w-]+:\S*$/;
const USER_QUERY_RE = /<user_query>([\s\S]*?)<\/user_query>/g;
const CB_SUMMARY_OPEN_RE = /^\s*<cb_summary(?:\s[^>]*)?>\s*/i;
const CB_SUMMARY_CLOSE_RE = /\s*<\/cb_summary>\s*$/i;

const UNASSIGNED_WORKSPACE_PATTERNS: readonly RegExp[] = [
  /(?:^|[\\/])(?:WorkBuddy|CodeBuddy)[\\/]\d{4}-\d{2}-\d{2}(?:-\d{2}-\d{2}-\d{2})?(?:[\\/]|$)/i,
  /(?:^|[\\/])AppData[\\/]Local[\\/]Temp(?:[\\/]|$)/i,
  /^(?:[A-Za-z]:)?[\\/](?:private[\\/])?tmp(?:[\\/]|$)/i,
  /(?:^|[\\/])agent-probe(?:[-_][^\\/]*)?(?:[\\/]|$)/i,
  /(?:^|[\\/])\.codex[\\/]worktrees(?:[\\/]|$)/i,
];

export interface BuddyPluginConfig {
  id: string;
  displayName: string;
  idPrefix: string;
  resolveRoots: () => Promise<string[]>;
}

interface BuddyUsageBucket {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface SubagentCallMeta {
  role?: string;
  task?: string;
  prompt?: string;
}

interface ParsedBuddyFile {
  sessionId: string;
  stemPath: string;
  parentStemPath?: string;
  isSubagent: boolean;
  cwd: string;
  workspacePath?: string;
  projectId?: string;
  projectName?: string;
  title: string;
  hasExplicitTitle: boolean;
  firstUserText?: string;
  startedAt?: string;
  updatedAt?: string;
  mtimeMs: number;
  fileSize: number;
  sourcePath: string;
  hasCompaction: boolean;
  nodes: RawNode[];
  subagentCallMetaByNodeId: Map<string, SubagentCallMeta>;
  subagentCallMetaByCallId: Map<string, SubagentCallMeta>;
  usage?: UsageStats;
  losses: LossEntry[];
}

interface SidebarSnapshotEntry {
  title?: string;
  spacePath?: string;
}

/**
 * Returns the default WorkBuddy projects directory (respecting `WORKBUDDY_CONFIG_DIR`).
 */
export function defaultWorkbuddyRoot(): string {
  const envDir = process.env.WORKBUDDY_CONFIG_DIR?.trim();
  if (envDir && envDir.length > 0) {
    return path.join(envDir, 'projects');
  }
  return path.join(os.homedir(), '.workbuddy', 'projects');
}

/**
 * Resolves candidate WorkBuddy project roots (`~/.workbuddy/projects` and `~/.workbuddy-ai/projects`).
 */
export function resolveWorkbuddyCandidateRoots(opts?: {
  rootDir?: string;
  aiRootDir?: string;
}): string[] {
  const roots: string[] = [];
  const primary = opts?.rootDir ?? defaultWorkbuddyRoot();
  roots.push(primary);

  if (opts?.aiRootDir !== undefined) {
    roots.push(opts.aiRootDir);
  } else if (opts?.rootDir === undefined && !process.env.WORKBUDDY_CONFIG_DIR?.trim()) {
    roots.push(path.join(os.homedir(), '.workbuddy-ai', 'projects'));
  }

  return roots;
}

/**
 * Resolves an existing directory to a platform-canonical comparison key via `realpath`.
 */
export async function canonicalDirKey(dirPath: string): Promise<string | undefined> {
  if (!(await dirExists(dirPath))) {
    return undefined;
  }
  let canonical: string;
  try {
    canonical = await realpath(dirPath);
  } catch {
    canonical = path.resolve(dirPath);
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * Returns true if a workspace path is an ephemeral temp/probe/task folder that should
 * stay unassigned (`未分组`) rather than creating a noisy project entry.
 */
export function isUnassignedWorkspacePath(rawPath: string): boolean {
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return false;
  return (
    isTempWorkspacePath(trimmed) ||
    UNASSIGNED_WORKSPACE_PATTERNS.some((pattern) => pattern.test(trimmed))
  );
}

async function readMetaCwd(jsonlPath: string): Promise<string> {
  const metaPath = jsonlPath.replace(/\.jsonl$/i, '.meta.json');
  try {
    const raw = await readFile(metaPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed)) {
      return asString(parsed.cwd) ?? '';
    }
  } catch {
    // Optional sibling metadata file
  }
  return '';
}

function sumCachedTokens(details: unknown): number {
  const list = Array.isArray(details) ? details : isRecord(details) ? [details] : [];
  let total = 0;
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    total += asNumber(entry.cached_tokens) ?? asNumber(entry.cachedTokens) ?? 0;
  }
  return total;
}

function parseProviderUsage(raw: Record<string, unknown>): BuddyUsageBucket {
  const rawInput = asNumber(raw.inputTokens) ?? asNumber(raw.input_tokens) ?? 0;
  const output = asNumber(raw.outputTokens) ?? asNumber(raw.output_tokens) ?? 0;
  const cacheRead =
    sumCachedTokens(raw.inputTokensDetails) + sumCachedTokens(raw.input_tokens_details);
  const cacheWrite =
    asNumber(raw.cacheCreationTokens) ?? asNumber(raw.cache_creation_input_tokens) ?? 0;
  return {
    input: Math.max(0, rawInput - cacheRead - cacheWrite),
    output,
    cacheRead,
    cacheWrite,
  };
}

function extractMessageTextBlocks(content: unknown): string[] {
  if (typeof content === 'string') {
    return content.trim().length > 0 ? [content] : [];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  const blocks: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    const blockType = asString(item.type);
    if (
      blockType === 'input_text' ||
      blockType === 'output_text' ||
      blockType === 'text'
    ) {
      const text = asStringAllowEmpty(item.text);
      if (text !== undefined && text.trim().length > 0) {
        blocks.push(text);
      }
    }
  }
  return blocks;
}

function splitUserQueryBlock(text: string): { query?: string; context?: string } {
  const matches = [...text.matchAll(USER_QUERY_RE)];
  if (matches.length === 0) {
    return {};
  }
  const queries: string[] = [];
  const restParts: string[] = [];
  let cursor = 0;

  for (const m of matches) {
    const start = m.index ?? 0;
    const full = m[0];
    const inner = (m[1] ?? '').trim();
    if (inner.length > 0) {
      queries.push(inner);
    }
    const before = text.slice(cursor, start).trim();
    if (before.length > 0) {
      restParts.push(before);
    }
    cursor = start + full.length;
  }

  const tail = text.slice(cursor).trim();
  if (tail.length > 0) {
    restParts.push(tail);
  }

  return {
    ...(queries.length > 0 ? { query: queries.join('\n') } : {}),
    ...(restParts.length > 0 ? { context: restParts.join('\n') } : {}),
  };
}

function formatBuddyContextNotice(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('<')) {
    const tagMatch = trimmed.match(/^<([a-zA-Z0-9_.-]+)/);
    const tag = tagMatch?.[1];
    return tag ? `[上下文注入 · ${tag}]\n${trimmed}` : `[上下文注入]\n${trimmed}`;
  }
  if (trimmed.includes('<system-reminder>')) {
    return `[上下文注入 · system-reminder]\n${trimmed}`;
  }
  if (trimmed.includes('<environment_context>')) {
    return `[上下文注入 · environment_context]\n${trimmed}`;
  }
  if (trimmed.startsWith('# AGENTS.md')) {
    return `[上下文注入 · AGENTS.md]\n${trimmed}`;
  }
  return `[上下文注入 · context]\n${trimmed}`;
}

function stripCbSummaryTags(text: string): string {
  return text
    .replace(CB_SUMMARY_OPEN_RE, '')
    .replace(CB_SUMMARY_CLOSE_RE, '')
    .trim();
}

function extractSubagentCallMeta(
  toolName: string | undefined,
  rawArgs: unknown,
  serializedInput: string,
): SubagentCallMeta | undefined {
  const lower = toolName?.trim().toLowerCase();
  if (lower !== 'agent' && lower !== 'task') {
    return undefined;
  }

  let argsObj: Record<string, unknown> | undefined;
  if (isRecord(rawArgs)) {
    argsObj = rawArgs;
  } else if (serializedInput.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(serializedInput);
      if (isRecord(parsed)) {
        argsObj = parsed;
      }
    } catch {
      return undefined;
    }
  }

  if (!argsObj) {
    return undefined;
  }

  const subagentType = asString(argsObj.subagent_type)?.trim() || undefined;
  const description = asString(argsObj.description)?.trim() || undefined;
  const prompt = asString(argsObj.prompt)?.trim() || undefined;
  const role = subagentType ?? description;
  const task = description ?? (prompt ? truncateTitle(prompt, 120) : undefined);

  if (!role && !task && !prompt) {
    return undefined;
  }

  return {
    ...(role !== undefined ? { role } : {}),
    ...(task !== undefined ? { task } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

async function parseBuddyFile(
  filePath: string,
  agentId: string,
  idPrefix: string,
): Promise<ParsedBuddyFile> {
  const st = await stat(filePath);
  const stemPath = filePath.replace(/\.jsonl$/i, '');
  const sessionId = path.basename(stemPath);
  const parentDir = path.dirname(filePath);
  const isSubagent = path.basename(parentDir) === 'subagents';
  const parentStemPath = isSubagent ? path.dirname(parentDir) : undefined;

  const [{ lines, malformedCount }, metaCwd] = await Promise.all([
    readJsonlSafe(filePath),
    readMetaCwd(filePath),
  ]);

  let cwd = '';
  let customTitle = '';
  let aiTitle = '';
  let firstUserTitle = '';
  let firstUserText: string | undefined;
  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  let hasCompaction = false;

  const nodes: RawNode[] = [];
  let seq = 0;
  const nextId = () => String(++seq);
  const pendingThinking: string[] = [];

  const hasAnyRawParentId = lines.some(({ value }) => asString(value.parentId) !== undefined);
  const rawParentById = new Map<string, string | undefined>();
  const emittedNodeIdByRawId = new Map<string, string>();
  const usedNodeIds = new Set<string>();
  const subagentCallMetaByNodeId = new Map<string, SubagentCallMeta>();
  const subagentCallMetaByCallId = new Map<string, SubagentCallMeta>();

  let lastEmittedNodeId: string | undefined;
  let lastEmittedRawId: string | undefined;
  let lastEmittedKind: RawNode['kind'] | undefined;
  const pendingThinkingRawIds: string[] = [];
  let pendingThinkingParentRawId: string | undefined;

  const resolveEmittedParent = (rawParentId?: string): string | undefined => {
    let curr = rawParentId;
    const visited = new Set<string>();
    while (curr !== undefined) {
      const emittedId = emittedNodeIdByRawId.get(curr);
      if (emittedId !== undefined) {
        return emittedId;
      }
      if (visited.has(curr)) {
        return undefined;
      }
      visited.add(curr);
      curr = rawParentById.get(curr);
    }
    return undefined;
  };

  const flushThinkingWithTree = (flushTime?: string) => {
    const prevLen = nodes.length;
    flushPendingThinking(nodes, pendingThinking, idPrefix, nextId, flushTime);
    const flushedRawIds = pendingThinkingRawIds.splice(0);
    const flushedParentRawId = pendingThinkingParentRawId;
    pendingThinkingParentRawId = undefined;

    if (nodes.length > prevLen) {
      const pushed = nodes[nodes.length - 1];
      usedNodeIds.add(pushed.id);
      if (hasAnyRawParentId) {
        const resolved =
          lastEmittedKind === 'call' || lastEmittedKind === 'result'
            ? lastEmittedNodeId
            : resolveEmittedParent(flushedParentRawId) ?? lastEmittedNodeId;
        if (resolved !== undefined) {
          pushed.parentId = resolved;
        }
        for (const rId of flushedRawIds) {
          emittedNodeIdByRawId.set(rId, pushed.id);
        }
        if (
          (lastEmittedKind === 'call' || lastEmittedKind === 'result') &&
          lastEmittedRawId !== undefined
        ) {
          emittedNodeIdByRawId.set(lastEmittedRawId, pushed.id);
        }
      }
      lastEmittedNodeId = pushed.id;
      lastEmittedKind = pushed.kind;
    }
  };

  const usageByMessageId = new Map<string, BuddyUsageBucket>();
  const anonymousUsages: BuddyUsageBucket[] = [];
  const legacyUsages: BuddyUsageBucket[] = [];

  for (const { value: line } of lines) {
    const time = normalizeTimestamp(line.timestamp);
    if (time) {
      if (!startedAt) startedAt = time;
      updatedAt = time;
    }

    const rawId = asString(line.id);
    const rawParentId = asString(line.parentId);
    if (rawId !== undefined && !rawParentById.has(rawId)) {
      rawParentById.set(rawId, rawParentId);
    }

    let linePrevNodeId: string | undefined;
    const emitNodeForLine = (fields: Omit<RawNode, 'id' | 'parentId'>): RawNode => {
      let nodeId: string;
      if (rawId !== undefined && !usedNodeIds.has(rawId)) {
        nodeId = rawId;
      } else {
        do {
          nodeId = `${idPrefix}-${nextId()}`;
        } while (usedNodeIds.has(nodeId));
      }
      usedNodeIds.add(nodeId);

      let parentId: string | undefined;
      if (hasAnyRawParentId) {
        if (linePrevNodeId !== undefined) {
          parentId = linePrevNodeId;
        } else if (rawParentId !== undefined) {
          parentId = resolveEmittedParent(rawParentId);
        } else if (fields.kind === 'compact') {
          parentId = lastEmittedNodeId;
        }
      }

      const node: RawNode = {
        id: nodeId,
        ...(parentId !== undefined ? { parentId } : {}),
        ...fields,
      };
      nodes.push(node);

      linePrevNodeId = node.id;
      if (rawId !== undefined) {
        emittedNodeIdByRawId.set(rawId, node.id);
      }
      lastEmittedNodeId = node.id;
      lastEmittedRawId = rawId;
      lastEmittedKind = node.kind;
      return node;
    };

    const lineCwd = asString(line.cwd);
    if (lineCwd && !cwd) {
      cwd = lineCwd;
    }

    const providerData = isRecord(line.providerData) ? line.providerData : undefined;
    if (providerData && isRecord(providerData.usage)) {
      const bucket = parseProviderUsage(providerData.usage);
      const msgId = asString(providerData.messageId);
      if (msgId) {
        usageByMessageId.set(msgId, bucket);
      } else {
        anonymousUsages.push(bucket);
      }
    } else if (
      asNumber(line.input_tokens) !== undefined ||
      asNumber(line.output_tokens) !== undefined ||
      asNumber(line.inputTokens) !== undefined ||
      asNumber(line.outputTokens) !== undefined
    ) {
      legacyUsages.push(parseProviderUsage(line));
    }

    const itemType = asString(line.type);

    if (itemType === 'custom-title') {
      const candidate = asString(line.customTitle) ?? asString(line.title);
      if (candidate) {
        customTitle = truncateTitle(candidate);
      }
      continue;
    }

    if (itemType === 'ai-title') {
      const candidate = asString(line.aiTitle) ?? asString(line.title);
      if (candidate) {
        aiTitle = truncateTitle(candidate);
      }
      continue;
    }

    if (itemType === 'resend-fork-notice') {
      continue;
    }

    if (itemType === 'reasoning') {
      const thinking = collectReasoningText(
        line.content,
        line.summary,
        line.text,
        line.reasoning,
      );
      if (thinking) {
        if (pendingThinking.length === 0) {
          pendingThinkingParentRawId = rawParentId;
        }
        if (rawId !== undefined) {
          pendingThinkingRawIds.push(rawId);
        }
        pendingThinking.push(thinking);
      }
      continue;
    }

    if (itemType === 'message') {
      const role = asString(line.role);
      const blocks = extractMessageTextBlocks(line.content);
      const combinedTrimmed = blocks.join('\n').trim();
      const isCompactionMessage =
        providerData?.isCompacted === true ||
        providerData?.isSummary === true ||
        typeof providerData?.compactionId === 'string' ||
        combinedTrimmed.startsWith('<cb_summary>');

      if (isCompactionMessage) {
        flushThinkingWithTree(time);
        hasCompaction = true;
        const compactSummary =
          stripCbSummaryTags(combinedTrimmed) || 'Earlier conversation history was compacted.';
        emitNodeForLine({
          kind: 'compact',
          ...(time !== undefined ? { time } : {}),
          compactSummary,
          rawType: `${agentId}:compaction`,
        });
        continue;
      }

      if (role === 'user') {
        flushThinkingWithTree(time);
        for (const block of blocks) {
          const trimmed = block.trim();
          if (!trimmed || SCENE_TAG_RE.test(trimmed)) {
            continue;
          }
          const split = splitUserQueryBlock(trimmed);
          if (split.query !== undefined || split.context !== undefined) {
            if (split.context) {
              emitNodeForLine({
                kind: 'notice',
                ...(time !== undefined ? { time } : {}),
                text: formatBuddyContextNotice(split.context),
                rawType: 'message:user:context',
              });
            }
            if (split.query) {
              if (!firstUserTitle) {
                firstUserTitle = truncateTitle(split.query);
              }
              if (firstUserText === undefined) {
                firstUserText = split.query;
              }
              emitNodeForLine({
                kind: 'user',
                ...(time !== undefined ? { time } : {}),
                text: split.query,
                rawType: 'message:user',
              });
            }
            continue;
          }

          if (trimmed.startsWith('<')) {
            emitNodeForLine({
              kind: 'notice',
              ...(time !== undefined ? { time } : {}),
              text: formatBuddyContextNotice(trimmed),
              rawType: 'message:user:context',
            });
            continue;
          }

          if (!firstUserTitle) {
            firstUserTitle = truncateTitle(trimmed);
          }
          if (firstUserText === undefined) {
            firstUserText = trimmed;
          }
          emitNodeForLine({
            kind: 'user',
            ...(time !== undefined ? { time } : {}),
            text: trimmed,
            rawType: 'message:user',
          });
        }
        continue;
      }

      if (role === 'assistant') {
        const text = blocks.join('\n').trim();
        const thinking =
          pendingThinking.length > 0 ? pendingThinking.splice(0).join('\n\n') : undefined;
        pendingThinkingRawIds.length = 0;
        pendingThinkingParentRawId = undefined;
        if (!text && !thinking) {
          continue;
        }
        emitNodeForLine({
          kind: 'assistant',
          ...(time !== undefined ? { time } : {}),
          text,
          ...(thinking !== undefined ? { thinking } : {}),
          rawType: 'message:assistant',
        });
        continue;
      }

      const noticeText = blocks.join('\n').trim();
      if (noticeText) {
        let formatted: string;
        if (role === 'system' || role === 'developer') {
          formatted = `[系统提示词 · ${role}]\n${noticeText}`;
        } else if (noticeText.startsWith('<')) {
          formatted = formatBuddyContextNotice(noticeText);
        } else {
          formatted = `[系统消息 · ${role ?? 'unknown'}]\n${noticeText}`;
        }
        emitNodeForLine({
          kind: 'notice',
          ...(time !== undefined ? { time } : {}),
          text: formatted,
          rawType: `message:${role ?? 'unknown'}`,
        });
      }
      continue;
    }

    if (itemType === 'function_call') {
      const name = asString(line.name);
      const callId = asString(line.callId) ?? asString(line.call_id);
      const input = serializeArguments(line.arguments);
      const { shell, workdir } = extractShellAndWorkdir(name, input);
      const subagentMeta = extractSubagentCallMeta(name, line.arguments, input);
      const node = emitNodeForLine({
        kind: 'call',
        ...(time !== undefined ? { time } : {}),
        ...(name !== undefined ? { toolRaw: name } : {}),
        ...(input.length > 0 ? { input } : {}),
        ...(shell !== undefined ? { shell } : {}),
        ...(workdir !== undefined ? { workdir } : {}),
        ...(callId !== undefined ? { callId } : {}),
        rawType: 'function_call',
      });
      if (subagentMeta) {
        subagentCallMetaByNodeId.set(node.id, subagentMeta);
        if (callId !== undefined) {
          subagentCallMetaByCallId.set(callId, subagentMeta);
        }
      }
      continue;
    }

    if (itemType === 'function_call_result') {
      const callId = asString(line.callId) ?? asString(line.call_id);
      const result = stringifyOutput(line.output);
      const isError = Boolean(line.is_error ?? line.isError);
      emitNodeForLine({
        kind: 'result',
        ...(time !== undefined ? { time } : {}),
        ...(callId !== undefined ? { callId } : {}),
        result,
        isError,
        rawType: 'function_call_result',
      });
    }
  }

  flushThinkingWithTree(updatedAt);

  if (!cwd && metaCwd) {
    cwd = metaCwd;
  }

  const providerBuckets = [...usageByMessageId.values(), ...anonymousUsages];
  const bucketsToSum = providerBuckets.length > 0 ? providerBuckets : legacyUsages;
  let usage: UsageStats | undefined;
  if (bucketsToSum.length > 0) {
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const b of bucketsToSum) {
      total.input += b.input;
      total.output += b.output;
      total.cacheRead += b.cacheRead;
      total.cacheWrite += b.cacheWrite;
    }
    usage = { total };
  }

  const explicitTitle = customTitle || aiTitle || firstUserTitle;

  return {
    sessionId,
    stemPath,
    ...(parentStemPath !== undefined ? { parentStemPath } : {}),
    isSubagent,
    cwd,
    title: explicitTitle || sessionId,
    hasExplicitTitle: explicitTitle.length > 0,
    ...(firstUserText !== undefined ? { firstUserText } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    updatedAt: updatedAt ?? new Date(st.mtimeMs).toISOString(),
    mtimeMs: st.mtimeMs,
    fileSize: st.size,
    sourcePath: filePath,
    hasCompaction,
    nodes,
    subagentCallMetaByNodeId,
    subagentCallMetaByCallId,
    ...(usage !== undefined ? { usage } : {}),
    losses: buildMalformedLoss(malformedCount),
  };
}

function collectSidebarEntries(raw: unknown, out: Map<string, SidebarSnapshotEntry>): void {
  const visitEntry = (entry: unknown, fallbackId?: string) => {
    if (!isRecord(entry)) return;
    const id =
      asString(entry.sessionId) ??
      asString(entry.id) ??
      asString(entry.conversationId) ??
      fallbackId;
    const title =
      asString(entry.title)?.trim() ??
      asString(entry.customTitle)?.trim() ??
      asString(entry.aiTitle)?.trim();
    const spaceObj = isRecord(entry.space) ? entry.space : undefined;
    const spacePath =
      spaceObj && typeof spaceObj.name === 'string' ? spaceObj.name.trim() : undefined;

    if (id && (title !== undefined || spacePath !== undefined)) {
      const existing = out.get(id) ?? {};
      out.set(id, {
        ...(title ? { title } : existing.title ? { title: existing.title } : {}),
        ...(spacePath !== undefined
          ? { spacePath }
          : existing.spacePath !== undefined
            ? { spacePath: existing.spacePath }
            : {}),
      });
    }
  };

  if (Array.isArray(raw)) {
    for (const item of raw) visitEntry(item);
    return;
  }
  if (!isRecord(raw)) return;

  for (const key of ['sessions', 'items', 'list', 'conversations', 'records', 'data', 'snapshot']) {
    if (key in raw) {
      collectSidebarEntries(raw[key], out);
    }
  }

  for (const [key, val] of Object.entries(raw)) {
    if (isRecord(val) && ('title' in val || 'space' in val || 'sessionId' in val || 'id' in val)) {
      visitEntry(val, key);
    }
  }
}

async function readSidebarSnapshots(roots: string[]): Promise<Map<string, SidebarSnapshotEntry>> {
  const snapshots = new Map<string, SidebarSnapshotEntry>();
  const homes = new Set<string>();
  for (const root of roots) {
    const cleanRoot = root.replace(/[\\/]+$/, '') || root;
    const home = path.basename(cleanRoot) === 'projects' ? path.dirname(cleanRoot) : cleanRoot;
    homes.add(home);
  }

  for (const home of homes) {
    let entries;
    try {
      entries = await readdir(home, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const snapshotPath = path.join(home, entry.name, 'sidebar-list-snapshot.json');
      try {
        const raw = await readFile(snapshotPath, 'utf8');
        const parsed: unknown = JSON.parse(raw);
        collectSidebarEntries(parsed, snapshots);
      } catch {
        // Optional per-user sidebar snapshot
      }
    }
  }

  return snapshots;
}

function toRawGraph(
  agentId: string,
  parsed: ParsedBuddyFile,
  subagents: RawSubagentRef[],
): RawSessionGraph {
  return {
    meta: {
      agent: agentId,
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
    },
    nodes: parsed.nodes,
    ...(subagents.length > 0 ? { subagents } : {}),
    ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
    ...(parsed.losses.length > 0 ? { losses: parsed.losses } : {}),
  };
}

function buildSubagentRefs(
  agentId: string,
  parent: ParsedBuddyFile,
  childrenByParentStem: ReadonlyMap<string, ParsedBuddyFile[]>,
  seenIds: ReadonlySet<string>,
): RawSubagentRef[] {
  const children = childrenByParentStem.get(parent.stemPath) ?? [];
  const spawnCallIdByChildId = linkParentCallsToChildren(
    parent.nodes,
    children.map((c) => c.sessionId),
  );

  const linkedCallByChildId = new Map<string, RawNode>();
  for (const node of parent.nodes) {
    if (node.kind === 'call' && node.subagentId) {
      linkedCallByChildId.set(node.subagentId, node);
    }
  }

  // Fallback: match unlinked Agent/Task calls to unlinked children by prompt or 1-to-1 order
  const unlinkedChildren = children.filter((c) => !linkedCallByChildId.has(c.sessionId));
  const unlinkedAgentCalls = parent.nodes.filter(
    (node) =>
      node.kind === 'call' &&
      !node.subagentId &&
      parent.subagentCallMetaByNodeId.has(node.id),
  );

  if (unlinkedChildren.length > 0 && unlinkedAgentCalls.length > 0) {
    const remainingCalls = [...unlinkedAgentCalls];
    const stillUnlinkedChildren: ParsedBuddyFile[] = [];
    const linkCallToChild = (call: RawNode, child: ParsedBuddyFile) => {
      call.subagentId = child.sessionId;
      linkedCallByChildId.set(child.sessionId, call);
      if (call.callId && !spawnCallIdByChildId.has(child.sessionId)) {
        spawnCallIdByChildId.set(child.sessionId, call.callId);
      }
    };

    for (const child of unlinkedChildren) {
      const childPrompt = child.firstUserText?.trim();
      const matchIdx = childPrompt
        ? remainingCalls.findIndex(
            (call) => parent.subagentCallMetaByNodeId.get(call.id)?.prompt === childPrompt,
          )
        : -1;
      if (matchIdx !== -1) {
        const [call] = remainingCalls.splice(matchIdx, 1);
        linkCallToChild(call, child);
      } else {
        stillUnlinkedChildren.push(child);
      }
    }

    if (stillUnlinkedChildren.length === 1 && remainingCalls.length === 1) {
      linkCallToChild(remainingCalls[0], stillUnlinkedChildren[0]);
    }
  }

  return children.map((child) => {
    const spawnCallId = spawnCallIdByChildId.get(child.sessionId);
    const linkedCall = linkedCallByChildId.get(child.sessionId);
    const callMeta =
      (linkedCall ? parent.subagentCallMetaByNodeId.get(linkedCall.id) : undefined) ??
      (spawnCallId ? parent.subagentCallMetaByCallId.get(spawnCallId) : undefined);

    const role = callMeta?.role ?? 'subagent';
    const task = callMeta?.task ?? (child.title !== child.sessionId ? child.title : undefined);

    if (seenIds.has(child.sessionId)) {
      return {
        id: child.sessionId,
        role,
        ...(task !== undefined ? { task } : {}),
        ...(spawnCallId !== undefined ? { spawnCallId } : {}),
        mtimeMs: child.mtimeMs,
        parseError: `Cyclic subagent reference detected for session ${child.sessionId}`,
      };
    }

    const nextSeen = new Set(seenIds);
    nextSeen.add(child.sessionId);
    const nested = buildSubagentRefs(agentId, child, childrenByParentStem, nextSeen);

    return {
      id: child.sessionId,
      role,
      ...(task !== undefined ? { task } : {}),
      ...(spawnCallId !== undefined ? { spawnCallId } : {}),
      mtimeMs: child.mtimeMs,
      graph: toRawGraph(agentId, child, nested),
    };
  });
}

/**
 * Shared OpenAI Agents SDK JSONL adapter engine used by WorkBuddy and CodeBuddy.
 */
export function createBuddyPlugin(config: BuddyPluginConfig): AgentPlugin {
  const { id, displayName, idPrefix, resolveRoots } = config;

  async function loadAllParsed(): Promise<{
    mainSessions: ParsedBuddyFile[];
    childrenByParentStem: Map<string, ParsedBuddyFile[]>;
  }> {
    const roots = await resolveRoots();
    if (roots.length === 0) {
      return { mainSessions: [], childrenByParentStem: new Map() };
    }

    const allFiles: string[] = [];
    for (const root of roots) {
      const files = await walkJsonlFiles(root);
      allFiles.push(...files);
    }

    const [parsedResults, snapshots] = await Promise.all([
      Promise.allSettled(allFiles.map((fp) => parseBuddyFile(fp, id, idPrefix))),
      readSidebarSnapshots(roots),
    ]);
    const parsedFiles = collectFulfilled(parsedResults);

    const mainSessions: ParsedBuddyFile[] = [];
    const childrenByParentStem = new Map<string, ParsedBuddyFile[]>();

    for (const pf of parsedFiles) {
      const snapshot = !pf.isSubagent ? snapshots.get(pf.sessionId) : undefined;
      if (snapshot?.title) {
        pf.title = truncateTitle(snapshot.title);
        pf.hasExplicitTitle = true;
      }

      if (pf.fileSize === 0 || (pf.nodes.length === 0 && !pf.hasExplicitTitle)) {
        continue;
      }

      if (pf.isSubagent && pf.parentStemPath) {
        const list = childrenByParentStem.get(pf.parentStemPath) ?? [];
        list.push(pf);
        childrenByParentStem.set(pf.parentStemPath, list);
      } else {
        const spacePath = (snapshot?.spacePath ?? pf.cwd).trim();
        if (spacePath && !isUnassignedWorkspacePath(spacePath)) {
          const fields = projectFieldsFromCwd(spacePath);
          if (fields.projectId && fields.projectName) {
            pf.workspacePath = spacePath;
            pf.projectId = fields.projectId;
            pf.projectName = fields.projectName;
          }
        }
        mainSessions.push(pf);
      }
    }

    return { mainSessions, childrenByParentStem };
  }

  return {
    id,
    displayName,
    version: PARSER_VERSION,

    async detect(): Promise<boolean> {
      const existing = await resolveRoots();
      return existing.length > 0;
    },

    async listSessions(listOpts?: ListOptions): Promise<SessionSummary[]> {
      const { mainSessions, childrenByParentStem } = await loadAllParsed();
      const summaries: SessionSummary[] = mainSessions.map((session) => {
        const children = childrenByParentStem.get(session.stemPath) ?? [];
        return {
          id: session.sessionId,
          agent: id,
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
          ...(session.usage !== undefined ? { tokenUsage: session.usage } : {}),
        };
      });

      return filterAndSortSessions(summaries, listOpts);
    },

    async listProjects(): Promise<ProjectInfo[]> {
      const { mainSessions } = await loadAllParsed();
      return collectProjectsFromCwds(
        id,
        mainSessions.flatMap((session) => (session.workspacePath ? [session.workspacePath] : [])),
      );
    },

    async parseSession(sessionId: string): Promise<RawSessionGraph> {
      const { mainSessions, childrenByParentStem } = await loadAllParsed();
      const root = mainSessions.find((s) => s.sessionId === sessionId);
      if (!root) {
        throw new Error(`${displayName} session "${sessionId}" not found`);
      }
      const subagents = buildSubagentRefs(
        id,
        root,
        childrenByParentStem,
        new Set([root.sessionId]),
      );
      return toRawGraph(id, root, subagents);
    },
  };
}

export { resolveDistinctExistingDirs };
