import { readdir, stat } from 'node:fs/promises';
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
import { readJsonlSafe } from './shared/jsonl.js';
import { querySqliteReadOnly } from './shared/sqlite.js';
import {
  asNumber,
  asString,
  buildMalformedLoss,
  countPendingCalls,
  cwdBasename,
  dirExists,
  extractShellAndWorkdir,
  filterAndSortSessions,
  isRecord,
  normalizeProjectCwdId,
  normalizeTimestamp,
  resolveDistinctExistingDirs,
  serializeArguments,
  stringifyOutput,
  truncateTitle,
} from './shared/utils.js';

const PARSER_VERSION = '1.0.0';
const EXCLUDED_PROJECT_IDS = new Set(['', 'default-cli-project', 'outside-of-project']);
const USER_REQUEST_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g;
const ADDITIONAL_META_RE = /<ADDITIONAL_METADATA>([\s\S]*?)(?:<\/ADDITIONAL_METADATA>|$)/i;
const ADDITIONAL_META_BLOCK_RE =
  /<ADDITIONAL_METADATA>([\s\S]*?)(?:<\/ADDITIONAL_METADATA>|$)/gi;
const USER_SETTINGS_CHANGE_RE =
  /<USER_SETTINGS_CHANGE>([\s\S]*?)(?:<\/USER_SETTINGS_CHANGE>|$)/gi;
const META_CWD_RE =
  /^(?:workspace(?:_uri|Root)?|current\s+working\s+directory|working\s+directory|cwd|project\s+root)\s*[:=]\s*(.+)$/im;

export interface AntigravityPluginOptions {
  rootDirs?: string[];
}

interface AgySummaryRow {
  title: string;
  preview: string;
  cwd: string;
  lastModifiedTime?: string;
  projectId?: string;
  projectName?: string;
  parentConversationId?: string;
  nestingDepth?: number;
  agentName?: string;
}

interface SubagentInvocation {
  callId: string;
  callNode: RawNode;
  subagentId?: string;
  role?: string;
  task?: string;
}

interface ParsedAgySession {
  sessionId: string;
  rootDir: string;
  cwd: string;
  projectId?: string;
  projectName?: string;
  parentConversationId?: string;
  nestingDepth?: number;
  agentName?: string;
  title: string;
  startedAt?: string;
  updatedAt?: string;
  mtimeMs: number;
  fileSize: number;
  sourcePath: string;
  nodes: RawNode[];
  usage?: UsageStats;
  losses: LossEntry[];
  subagentInvocations: SubagentInvocation[];
}

function defaultAntigravityRoots(): string[] {
  return [
    path.join(os.homedir(), '.gemini', 'antigravity'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli'),
  ];
}

/**
 * Converts a `file://` URI into a local Windows or POSIX filesystem path.
 */
function fileUriToLocalPath(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed.toLowerCase().startsWith('file://')) {
    return '';
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'file:') {
      return '';
    }
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      decodedPath = parsed.pathname;
    }
    if (!decodedPath) {
      return '';
    }

    const host = parsed.hostname;
    if (host && host.toLowerCase() !== 'localhost') {
      return `\\\\${host}${decodedPath.replace(/\//g, '\\')}`;
    }

    if (/^\/[a-zA-Z]:(?:\/|$)/.test(decodedPath)) {
      return decodedPath.slice(1).replace(/\//g, '\\');
    }

    return decodedPath;
  } catch {
    return '';
  }
}

function parseWorkspaceUrisCwd(raw: unknown): string {
  let uris: string[] = [];
  if (Array.isArray(raw)) {
    uris = raw.filter((u): u is string => typeof u === 'string');
  } else if (typeof raw === 'string' && raw.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        uris = parsed.filter((u): u is string => typeof u === 'string');
      } else if (typeof parsed === 'string') {
        uris = [parsed];
      }
    } catch {
      uris = [raw.trim()];
    }
  }

  for (const uri of uris) {
    const local = fileUriToLocalPath(uri);
    if (local) {
      return local;
    }
  }
  return '';
}

function normalizeDbTimestamp(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const direct = normalizeTimestamp(trimmed);
    if (direct) return direct;
    const isoLike = trimmed.replace(' ', 'T');
    return normalizeTimestamp(isoLike);
  }
  return normalizeTimestamp(value);
}

function isRealAntigravityProjectId(projectId: string): boolean {
  return !EXCLUDED_PROJECT_IDS.has(projectId);
}

async function readConversationSummaries(rootDir: string): Promise<Map<string, AgySummaryRow>> {
  const dbPath = path.join(rootDir, 'conversation_summaries.db');
  const [summaryRows, ftsRows] = await Promise.all([
    querySqliteReadOnly<Record<string, unknown>>(dbPath, 'SELECT * FROM conversation_summaries'),
    querySqliteReadOnly<Record<string, unknown>>(
      dbPath,
      "SELECT DISTINCT conversation_id, project FROM conversations_fts WHERE project IS NOT NULL AND project != ''",
    ),
  ]);

  const ftsProjectByConvId = new Map<string, string>();
  const projectNameById = new Map<string, string>();

  for (const row of ftsRows) {
    const ftsProject = asString(row.project)?.trim();
    if (!ftsProject) continue;
    const convId = asString(row.conversation_id) ?? asString(row.id);
    if (convId && !ftsProjectByConvId.has(convId)) {
      ftsProjectByConvId.set(convId, ftsProject);
    }
    const rowProjectId = asString(row.project_id)?.trim();
    if (rowProjectId && isRealAntigravityProjectId(rowProjectId) && !projectNameById.has(rowProjectId)) {
      projectNameById.set(rowProjectId, ftsProject);
    }
  }

  for (const row of summaryRows) {
    const id = asString(row.conversation_id) ?? asString(row.id);
    const projectId = asString(row.project_id)?.trim() ?? '';
    if (!id || !isRealAntigravityProjectId(projectId)) continue;
    const ftsProject = ftsProjectByConvId.get(id);
    if (ftsProject && !projectNameById.has(projectId)) {
      projectNameById.set(projectId, ftsProject);
    }
  }

  const map = new Map<string, AgySummaryRow>();

  for (const row of summaryRows) {
    const id = asString(row.conversation_id) ?? asString(row.id);
    if (!id) continue;
    const title = asString(row.title)?.trim() ?? '';
    const preview = asString(row.preview)?.trim() ?? '';
    const cwd = parseWorkspaceUrisCwd(row.workspace_uris);
    const lastModifiedTime = normalizeDbTimestamp(row.last_modified_time);
    const rawProjectId = asString(row.project_id)?.trim() ?? '';

    let projectId: string | undefined;
    let projectName: string | undefined;
    if (isRealAntigravityProjectId(rawProjectId)) {
      projectId = rawProjectId;
      projectName =
        ftsProjectByConvId.get(id) ??
        projectNameById.get(rawProjectId) ??
        ((cwd ? cwdBasename(cwd) : '') || rawProjectId);
    }

    const rawParentId = asString(row.parent_conversation_id)?.trim();
    const parentConversationId = rawParentId && rawParentId.length > 0 ? rawParentId : undefined;
    const rawDepth = row.nesting_depth;
    const nestingDepth =
      typeof rawDepth === 'number' && Number.isFinite(rawDepth)
        ? rawDepth
        : typeof rawDepth === 'string' &&
            rawDepth.trim().length > 0 &&
            Number.isFinite(Number(rawDepth))
          ? Number(rawDepth)
          : undefined;
    const rawAgentName = asString(row.agent_name)?.trim();
    const agentName = rawAgentName && rawAgentName.length > 0 ? rawAgentName : undefined;

    map.set(id, {
      title,
      preview,
      cwd,
      ...(lastModifiedTime !== undefined ? { lastModifiedTime } : {}),
      ...(projectId !== undefined ? { projectId } : {}),
      ...(projectName !== undefined ? { projectName } : {}),
      ...(parentConversationId !== undefined ? { parentConversationId } : {}),
      ...(nestingDepth !== undefined ? { nestingDepth } : {}),
      ...(agentName !== undefined ? { agentName } : {}),
    });
  }

  return map;
}

async function findTranscriptFile(convDir: string): Promise<string | undefined> {
  const candidates = [
    path.join(convDir, '.system_generated', 'logs', 'transcript_full.jsonl'),
    path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl'),
    path.join(convDir, 'transcript.jsonl'),
  ];

  for (const candidate of candidates) {
    try {
      const info = await stat(candidate);
      if (info.isFile()) {
        return candidate;
      }
    } catch {
      // Try next fallback location
    }
  }
  return undefined;
}

function extractCwdFromMetadata(rawContent: string): string {
  const metaMatch = rawContent.match(ADDITIONAL_META_RE);
  if (!metaMatch) {
    return '';
  }
  const metaBody = metaMatch[1] ?? '';

  const lineMatch = metaBody.match(META_CWD_RE);
  if (lineMatch && lineMatch[1]) {
    const candidate = lineMatch[1].trim().replace(/^["']|["']$/g, '');
    if (candidate.toLowerCase().startsWith('file://')) {
      return fileUriToLocalPath(candidate);
    }
    if (candidate.length > 0) {
      return candidate;
    }
  }

  const uriMatch = metaBody.match(/file:\/\/[^\s"'<>]+/i);
  if (uriMatch) {
    return fileUriToLocalPath(uriMatch[0]);
  }

  return '';
}

function extractMetadataContext(rawContent: string): string {
  const parts: string[] = [];
  for (const match of rawContent.matchAll(ADDITIONAL_META_BLOCK_RE)) {
    const body = (match[1] ?? '').trim();
    if (body.length > 0) {
      parts.push(body);
    }
  }
  for (const match of rawContent.matchAll(USER_SETTINGS_CHANGE_RE)) {
    const body = (match[1] ?? '').trim();
    if (body.length > 0) {
      parts.push(body);
    }
  }
  return parts.join('\n\n');
}

function extractCleanUserRequest(rawContent: string): string {
  const matches = [...rawContent.matchAll(USER_REQUEST_RE)];
  if (matches.length > 0) {
    return matches
      .map((m) => (m[1] ?? '').trim())
      .filter((s) => s.length > 0)
      .join('\n\n');
  }

  return rawContent
    .replace(ADDITIONAL_META_BLOCK_RE, '')
    .replace(USER_SETTINGS_CHANGE_RE, '')
    .replace(/<\/?USER_REQUEST>/gi, '')
    .trim();
}

function stripGenericTimestamps(text: string): string {
  let out = text;
  for (const prefix of ['Created At:', 'Completed At:']) {
    if (out.startsWith(prefix)) {
      const newlineIdx = out.indexOf('\n');
      out = newlineIdx >= 0 ? out.slice(newlineIdx + 1) : '';
    }
  }
  return out.trim();
}

function extractSubagentMetaFromArgs(
  args: unknown,
): { conversationId?: string; role?: string; task?: string } {
  let obj: Record<string, unknown> | undefined;
  if (isRecord(args)) {
    obj = args;
  } else if (typeof args === 'string' && args.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(args);
      if (isRecord(parsed)) obj = parsed;
    } catch {
      return {};
    }
  }
  if (!obj) return {};

  const conversationId =
    asString(obj.conversationId) ??
    asString(obj.conversation_id) ??
    asString(obj.subagentId) ??
    asString(obj.subagent_id);
  const role =
    asString(obj.Role) ??
    asString(obj.role) ??
    asString(obj.TypeName) ??
    asString(obj.agent) ??
    asString(obj.subagent_type);
  const taskRaw =
    asString(obj.Prompt) ??
    asString(obj.task) ??
    asString(obj.prompt) ??
    asString(obj.description) ??
    asString(obj.instruction);
  const task = taskRaw ? truncateTitle(taskRaw, 120) : undefined;

  return {
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(task !== undefined ? { task } : {}),
  };
}

function extractSubagentIdFromResult(resultText: string): string | undefined {
  const trimmed = resultText.trim();
  if (!trimmed) return undefined;

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const id =
        asString(parsed.conversationId) ??
        asString(parsed.conversation_id) ??
        asString(parsed.subagentId) ??
        asString(parsed.subagent_id) ??
        asString(parsed.sessionId) ??
        asString(parsed.session_id) ??
        asString(parsed.id);
      if (id) return id;
    }
  } catch {
    // Fall back to pattern matching for plain-text results
  }

  const match = trimmed.match(/["']?conversation[_-]?id["']?\s*[:=]\s*["']?([A-Za-z0-9_.:-]+)["']?/i);
  return match?.[1];
}

function deduplicateSteps(lines: Record<string, unknown>[]): Record<string, unknown>[] {
  const ordered: Record<string, unknown>[] = [];
  const slotByStep = new Map<number, number>();

  for (const line of lines) {
    const stepIndex = asNumber(line.step_index);
    if (stepIndex !== undefined) {
      const existingSlot = slotByStep.get(stepIndex);
      if (existingSlot !== undefined) {
        ordered[existingSlot] = line;
      } else {
        slotByStep.set(stepIndex, ordered.length);
        ordered.push(line);
      }
    } else {
      ordered.push(line);
    }
  }

  return ordered;
}

async function parseAgyTranscript(
  rootDir: string,
  sessionId: string,
  transcriptPath: string,
  summary: AgySummaryRow | undefined,
): Promise<ParsedAgySession> {
  const [st, { lines, malformedCount }] = await Promise.all([
    stat(transcriptPath),
    readJsonlSafe(transcriptPath),
  ]);

  const steps = deduplicateSteps(lines.map((l) => l.value));
  const nodes: RawNode[] = [];
  let seq = 0;
  const nextId = () => `agy-${++seq}`;
  let callSeq = 0;

  let cwd = summary?.cwd ?? '';
  let firstUserTitle = '';
  let startedAt: string | undefined;
  let updatedAt: string | undefined;

  let hasUsage = false;
  const totalUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  const pendingCallIds: string[] = [];
  const callNodeById = new Map<string, RawNode>();
  const flushPendingCallsAsInterrupted = () => {
    for (const id of pendingCallIds) {
      const callNode = callNodeById.get(id);
      if (callNode && callNode.status === undefined && callNode.result === undefined) {
        callNode.status = 'interrupted';
      }
    }
    pendingCallIds.length = 0;
  };
  let hadNonToolStep = false;
  const invokeByCallId = new Map<string, SubagentInvocation>();
  const subagentInvocations: SubagentInvocation[] = [];

  for (const step of steps) {
    const time =
      normalizeTimestamp(step.created_at) ??
      normalizeTimestamp(step.timestamp) ??
      normalizeTimestamp(step.time);
    if (time) {
      if (!startedAt) startedAt = time;
      updatedAt = time;
    }

    const stepType = asString(step.type)?.toUpperCase() ?? '';
    const source = asString(step.source)?.toUpperCase() ?? '';

    if (stepType === 'USER_INPUT' || (stepType === '' && source === 'USER_EXPLICIT')) {
      flushPendingCallsAsInterrupted();
      hadNonToolStep = true;

      const rawContent = stringifyOutput(step.content);
      if (!cwd) {
        cwd = extractCwdFromMetadata(rawContent);
      }
      const metadataText = extractMetadataContext(rawContent);
      if (metadataText) {
        nodes.push({
          id: nextId(),
          kind: 'notice',
          ...(time !== undefined ? { time } : {}),
          text: `[上下文注入 · metadata]\n${metadataText}`,
          rawType: `${stepType || 'USER_INPUT'}:metadata`,
        });
      }
      const cleanText = extractCleanUserRequest(rawContent);
      if (cleanText) {
        if (!firstUserTitle) {
          firstUserTitle = truncateTitle(cleanText);
        }
        nodes.push({
          id: nextId(),
          kind: 'user',
          ...(time !== undefined ? { time } : {}),
          text: cleanText,
          rawType: stepType || 'USER_INPUT',
        });
      }
      continue;
    }

    if (stepType === 'PLANNER_RESPONSE') {
      const plannerStatus = asString(step.status)?.toUpperCase();
      if (plannerStatus === 'ERROR') {
        flushPendingCallsAsInterrupted();
        hadNonToolStep = true;
      }
      const inTok = asNumber(step.input_tokens);
      const outTok = asNumber(step.output_tokens);
      const cacheReadTok = asNumber(step.cache_read_tokens);
      const cacheWriteTok = asNumber(step.cache_write_tokens);
      if (
        inTok !== undefined ||
        outTok !== undefined ||
        cacheReadTok !== undefined ||
        cacheWriteTok !== undefined
      ) {
        hasUsage = true;
        totalUsage.input += inTok ?? 0;
        totalUsage.output += outTok ?? 0;
        totalUsage.cacheRead += cacheReadTok ?? 0;
        totalUsage.cacheWrite += cacheWriteTok ?? 0;
      }

      const thinking = asString(step.thinking)?.trim();
      const content = stringifyOutput(step.content).trim();
      if (content || thinking) {
        nodes.push({
          id: nextId(),
          kind: 'assistant',
          ...(time !== undefined ? { time } : {}),
          text: content,
          ...(thinking ? { thinking } : {}),
          rawType: 'PLANNER_RESPONSE',
        });
      }

      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls.filter(isRecord) : [];
      if (toolCalls.length > 0) {
        if (hadNonToolStep) {
          flushPendingCallsAsInterrupted();
        }
        hadNonToolStep = false;

        for (const tc of toolCalls) {
          const toolName = asString(tc.name);
          const argsRaw = serializeArguments(tc.args ?? tc.arguments);
          const callId =
            asString(tc.id) ??
            asString(tc.call_id) ??
            asString(tc.tool_call_id) ??
            `agy-call-${++callSeq}`;
          pendingCallIds.push(callId);

          const { shell, workdir } = extractShellAndWorkdir(toolName, argsRaw);
          let prelinkedSubagentId: string | undefined;
          let pendingInvocation: SubagentInvocation | undefined;
          if (toolName === 'invoke_subagent') {
            const subMeta = extractSubagentMetaFromArgs(tc.args ?? tc.arguments);
            prelinkedSubagentId = subMeta.conversationId;
            pendingInvocation = {
              callId,
              callNode: undefined as unknown as RawNode,
              ...(subMeta.conversationId !== undefined ? { subagentId: subMeta.conversationId } : {}),
              ...(subMeta.role !== undefined ? { role: subMeta.role } : {}),
              ...(subMeta.task !== undefined ? { task: subMeta.task } : {}),
            };
          }

          const callNode: RawNode = {
            id: nextId(),
            kind: 'call',
            ...(time !== undefined ? { time } : {}),
            ...(toolName !== undefined ? { toolRaw: toolName } : {}),
            ...(argsRaw.length > 0 ? { input: argsRaw } : {}),
            ...(shell !== undefined ? { shell } : {}),
            ...(workdir !== undefined ? { workdir } : {}),
            callId,
            ...(prelinkedSubagentId !== undefined ? { subagentId: prelinkedSubagentId } : {}),
            rawType: 'PLANNER_RESPONSE:tool_call',
          };
          callNodeById.set(callId, callNode);
          if (pendingInvocation) {
            pendingInvocation.callNode = callNode;
            invokeByCallId.set(callId, pendingInvocation);
            if (pendingInvocation.subagentId) {
              subagentInvocations.push(pendingInvocation);
            }
          }

          nodes.push(callNode);
        }
      } else {
        hadNonToolStep = true;
      }
      continue;
    }

    if (
      stepType === 'GENERIC' ||
      stepType === 'TOOL_RESPONSE' ||
      stepType === 'FUNCTION_RESPONSE' ||
      stepType === 'ERROR_MESSAGE'
    ) {
      const isErrorStep = stepType === 'ERROR_MESSAGE';
      const rawOutput = stringifyOutput(
        step.content ??
          step.output ??
          step.result ??
          (isErrorStep ? (step.error ?? step.message) : undefined),
      );
      const resultText = stripGenericTimestamps(rawOutput);
      let callId = asString(step.call_id) ?? asString(step.tool_call_id);
      if (callId) {
        const idx = pendingCallIds.indexOf(callId);
        if (idx >= 0) {
          pendingCallIds.splice(idx, 1);
        }
      } else if (pendingCallIds.length > 0) {
        callId = pendingCallIds.shift();
      }

      if (isErrorStep && !callId) {
        hadNonToolStep = true;
        const noticeText = resultText.trim();
        if (noticeText) {
          nodes.push({
            id: nextId(),
            kind: 'notice',
            ...(time !== undefined ? { time } : {}),
            text: `[错误记录 · ERROR_MESSAGE]\n${noticeText}`,
            rawType: 'ERROR_MESSAGE',
          });
        }
        continue;
      }

      if (callId && !isErrorStep) {
        const inv = invokeByCallId.get(callId);
        if (inv && !inv.subagentId) {
          const detectedId = extractSubagentIdFromResult(resultText);
          if (detectedId) {
            inv.subagentId = detectedId;
            inv.callNode.subagentId = detectedId;
            subagentInvocations.push(inv);
          }
        }
      }

      const isError = isErrorStep || Boolean(step.is_error ?? step.isError);
      nodes.push({
        id: nextId(),
        kind: 'result',
        ...(time !== undefined ? { time } : {}),
        ...(callId !== undefined ? { callId } : {}),
        result: resultText,
        isError,
        rawType: stepType,
      });
      continue;
    }

    if (stepType === 'SYSTEM') {
      hadNonToolStep = true;
      const noticeText = stringifyOutput(step.content).trim();
      if (noticeText) {
        nodes.push({
          id: nextId(),
          kind: 'notice',
          ...(time !== undefined ? { time } : {}),
          text: `[系统提示词 · system]\n${noticeText}`,
          rawType: 'SYSTEM',
        });
      }
      continue;
    }

    if (stepType === 'SYSTEM_MESSAGE') {
      hadNonToolStep = true;
      const noticeText = stringifyOutput(step.content ?? step.message).trim();
      if (noticeText) {
        nodes.push({
          id: nextId(),
          kind: 'notice',
          ...(time !== undefined ? { time } : {}),
          text: `[系统通知 · SYSTEM_MESSAGE]\n${noticeText}`,
          rawType: 'SYSTEM_MESSAGE',
        });
      }
      continue;
    }

    hadNonToolStep = true;
  }

  const title =
    (summary?.title ? truncateTitle(summary.title) : '') ||
    firstUserTitle ||
    (summary?.preview ? truncateTitle(summary.preview) : '') ||
    sessionId;

  const resolvedUpdatedAt =
    updatedAt ?? summary?.lastModifiedTime ?? new Date(st.mtimeMs).toISOString();

  return {
    sessionId,
    rootDir,
    cwd,
    ...(summary?.projectId !== undefined ? { projectId: summary.projectId } : {}),
    ...(summary?.projectName !== undefined ? { projectName: summary.projectName } : {}),
    ...(summary?.parentConversationId !== undefined
      ? { parentConversationId: summary.parentConversationId }
      : {}),
    ...(summary?.nestingDepth !== undefined ? { nestingDepth: summary.nestingDepth } : {}),
    ...(summary?.agentName !== undefined ? { agentName: summary.agentName } : {}),
    title,
    ...(startedAt !== undefined ? { startedAt } : {}),
    updatedAt: resolvedUpdatedAt,
    mtimeMs: st.mtimeMs,
    fileSize: st.size,
    sourcePath: transcriptPath,
    nodes,
    ...(hasUsage ? { usage: { total: totalUsage } } : {}),
    losses: buildMalformedLoss(malformedCount),
    subagentInvocations,
  };
}

function toRawGraph(parsed: ParsedAgySession, subagents: RawSubagentRef[]): RawSessionGraph {
  return {
    meta: {
      agent: 'antigravity',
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

interface LinkedChild {
  session: ParsedAgySession;
  role?: string;
  task?: string;
  spawnCallId?: string;
}

function buildSubagentRefs(
  parentId: string,
  childrenByParent: ReadonlyMap<string, LinkedChild[]>,
  seenIds: ReadonlySet<string>,
): RawSubagentRef[] {
  const children = childrenByParent.get(parentId) ?? [];
  return children.map(({ session: child, role, task, spawnCallId }) => {
    const resolvedRole = role ?? child.agentName ?? 'subagent';
    const resolvedTask = task ?? (child.title !== child.sessionId ? child.title : undefined);

    if (seenIds.has(child.sessionId)) {
      return {
        id: child.sessionId,
        role: resolvedRole,
        ...(resolvedTask !== undefined ? { task: resolvedTask } : {}),
        ...(spawnCallId !== undefined ? { spawnCallId } : {}),
        mtimeMs: child.mtimeMs,
        parseError: `Cyclic subagent reference detected for session ${child.sessionId}`,
      };
    }

    const nextSeen = new Set(seenIds);
    nextSeen.add(child.sessionId);
    const nested = buildSubagentRefs(child.sessionId, childrenByParent, nextSeen);

    return {
      id: child.sessionId,
      role: resolvedRole,
      ...(resolvedTask !== undefined ? { task: resolvedTask } : {}),
      ...(spawnCallId !== undefined ? { spawnCallId } : {}),
      mtimeMs: child.mtimeMs,
      graph: toRawGraph(child, nested),
    };
  });
}

/**
 * Creates the built-in Antigravity (`agy`) adapter plugin.
 */
export function createAntigravityPlugin(opts?: AntigravityPluginOptions): AgentPlugin {
  const candidateRoots = opts?.rootDirs ?? defaultAntigravityRoots();

  async function loadAllParsed(): Promise<{
    byId: Map<string, ParsedAgySession>;
    childrenByParent: Map<string, LinkedChild[]>;
    linkedSubagentIds: Set<string>;
  }> {
    const roots = await resolveDistinctExistingDirs(candidateRoots);
    const byId = new Map<string, ParsedAgySession>();

    for (const rootDir of roots) {
      const brainDir = path.join(rootDir, 'brain');
      if (!(await dirExists(brainDir))) {
        continue;
      }

      const [summaries, entries] = await Promise.all([
        readConversationSummaries(rootDir),
        readdir(brainDir, { withFileTypes: true }).catch(() => []),
      ]);

      entries.sort((a, b) => a.name.localeCompare(b.name));

      const tasks: Promise<ParsedAgySession | undefined>[] = [];
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const convDir = path.join(brainDir, entry.name);
        let isDir = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          try {
            isDir = (await stat(convDir)).isDirectory();
          } catch {
            continue;
          }
        }
        if (!isDir) continue;

        const convId = entry.name;
        tasks.push(
          (async () => {
            const transcriptPath = await findTranscriptFile(convDir);
            if (!transcriptPath) return undefined;
            return parseAgyTranscript(rootDir, convId, transcriptPath, summaries.get(convId));
          })(),
        );
      }

      const parsed = await Promise.all(tasks);
      for (const session of parsed) {
        if (!session) continue;
        const existing = byId.get(session.sessionId);
        if (!existing || session.mtimeMs > existing.mtimeMs) {
          byId.set(session.sessionId, session);
        }
      }
    }

    const childrenByParent = new Map<string, LinkedChild[]>();
    const linkedSubagentIds = new Set<string>();
    const seenByParent = new Map<string, Set<string>>();

    for (const parent of byId.values()) {
      const seenChildIds = new Set<string>();
      seenByParent.set(parent.sessionId, seenChildIds);
      for (const inv of parent.subagentInvocations) {
        if (!inv.subagentId || inv.subagentId === parent.sessionId) {
          continue;
        }
        if (seenChildIds.has(inv.subagentId)) {
          continue;
        }
        const child = byId.get(inv.subagentId);
        if (!child) {
          continue;
        }
        seenChildIds.add(inv.subagentId);
        linkedSubagentIds.add(inv.subagentId);

        const list = childrenByParent.get(parent.sessionId) ?? [];
        const resolvedRole = inv.role ?? child.agentName;
        const resolvedTask = inv.task ?? (child.title !== child.sessionId ? child.title : undefined);
        list.push({
          session: child,
          ...(resolvedRole !== undefined ? { role: resolvedRole } : {}),
          ...(resolvedTask !== undefined ? { task: resolvedTask } : {}),
          spawnCallId: inv.callId,
        });
        childrenByParent.set(parent.sessionId, list);
      }
    }

    for (const child of byId.values()) {
      const parentId = child.parentConversationId;
      if (!parentId || parentId === child.sessionId || !byId.has(parentId)) {
        continue;
      }
      linkedSubagentIds.add(child.sessionId);

      let seenChildIds = seenByParent.get(parentId);
      if (!seenChildIds) {
        seenChildIds = new Set<string>();
        seenByParent.set(parentId, seenChildIds);
      }
      if (seenChildIds.has(child.sessionId)) {
        continue;
      }
      seenChildIds.add(child.sessionId);

      const list = childrenByParent.get(parentId) ?? [];
      const resolvedTask = child.title !== child.sessionId ? child.title : undefined;
      list.push({
        session: child,
        ...(child.agentName !== undefined ? { role: child.agentName } : {}),
        ...(resolvedTask !== undefined ? { task: resolvedTask } : {}),
      });
      childrenByParent.set(parentId, list);
    }

    return { byId, childrenByParent, linkedSubagentIds };
  }

  return {
    id: 'antigravity',
    displayName: 'Antigravity',
    version: PARSER_VERSION,

    async detect(): Promise<boolean> {
      const existing = await resolveDistinctExistingDirs(candidateRoots);
      return existing.length > 0;
    },

    async listSessions(listOpts?: ListOptions): Promise<SessionSummary[]> {
      const { byId, childrenByParent, linkedSubagentIds } = await loadAllParsed();
      const summaries: SessionSummary[] = [];

      for (const session of byId.values()) {
        if (
          linkedSubagentIds.has(session.sessionId) ||
          Boolean(session.parentConversationId) ||
          (session.nestingDepth !== undefined && session.nestingDepth > 0)
        ) {
          continue;
        }
        const children = childrenByParent.get(session.sessionId) ?? [];
        summaries.push({
          id: session.sessionId,
          agent: 'antigravity',
          title: session.title,
          cwd: session.cwd,
          ...(session.projectId !== undefined ? { projectId: session.projectId } : {}),
          ...(session.projectName !== undefined ? { projectName: session.projectName } : {}),
          ...(session.startedAt !== undefined ? { startedAt: session.startedAt } : {}),
          ...(session.updatedAt !== undefined ? { updatedAt: session.updatedAt } : {}),
          sourcePath: session.sourcePath,
          mtimeMs: session.mtimeMs,
          fileSize: session.fileSize,
          subagentCount: children.length,
          pendingCallCount: countPendingCalls(session.nodes),
          ...(session.usage !== undefined ? { tokenUsage: session.usage } : {}),
        });
      }

      return filterAndSortSessions(summaries, listOpts);
    },

    async listProjects(): Promise<ProjectInfo[]> {
      const roots = await resolveDistinctExistingDirs(candidateRoots);
      const byProjectId = new Map<string, ProjectInfo>();
      for (const rootDir of roots) {
        const summaries = await readConversationSummaries(rootDir);
        for (const row of summaries.values()) {
          if (!row.projectId || !row.projectName) continue;
          let proj = byProjectId.get(row.projectId);
          if (!proj) {
            proj = {
              id: row.projectId,
              agent: 'antigravity',
              name: row.projectName,
              ...(row.cwd ? { rootPaths: [row.cwd] } : {}),
            };
            byProjectId.set(row.projectId, proj);
          } else if (row.cwd) {
            const rootsList = proj.rootPaths ?? [];
            const normNew = normalizeProjectCwdId(row.cwd);
            if (!rootsList.some((p) => normalizeProjectCwdId(p) === normNew)) {
              rootsList.push(row.cwd);
              proj.rootPaths = rootsList;
            }
          }
        }
      }
      return [...byProjectId.values()].sort((a, b) => a.name.localeCompare(b.name));
    },

    async parseSession(sessionId: string): Promise<RawSessionGraph> {
      const { byId, childrenByParent } = await loadAllParsed();
      const root = byId.get(sessionId);
      if (!root) {
        throw new Error(`Antigravity session "${sessionId}" not found`);
      }
      const subagents = buildSubagentRefs(
        root.sessionId,
        childrenByParent,
        new Set([root.sessionId]),
      );
      return toRawGraph(root, subagents);
    },
  };
}
