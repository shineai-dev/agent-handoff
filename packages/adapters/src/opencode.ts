import { readdir, readFile, stat } from 'node:fs/promises';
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
import { querySqliteReadOnly } from './shared/sqlite.js';
import {
  asNumber,
  asString,
  asStringAllowEmpty,
  collectProjectsFromCwds,
  countPendingCalls,
  dirExists,
  extractShellAndWorkdir,
  filterAndSortSessions,
  isRecord,
  isTempWorkspacePath,
  linkParentCallsToChildren,
  normalizeTimestamp,
  projectFieldsFromCwd,
  serializeArguments,
  stringifyOutput,
  truncateTitle,
} from './shared/utils.js';

const PARSER_VERSION = '1.0.0';
const ID_PREFIX = 'oc';
const SUBAGENT_TOOL_RE =
  /^(?:task|agent|subagent|delegate|spawn_agent|invoke_subagent|run_subagent|call_agent)$/i;

export interface OpencodePluginOptions {
  rootDir?: string;
  dbPath?: string;
}

interface OpencodeUsageBucket {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface OpencodeSubagentCallMeta {
  role?: string;
  task?: string;
  prompt?: string;
}

interface OpencodeSessionHeader {
  id: string;
  parentId: string;
  directory: string;
  title: string;
  timeCreatedMs?: number;
  timeUpdatedMs?: number;
  sourcePath: string;
  fileSize: number;
  mtimeMs?: number;
}

interface ParsedOpencodeSession {
  sessionId: string;
  parentId: string;
  cwd: string;
  projectId?: string;
  projectName?: string;
  title: string;
  firstUserText?: string;
  startedAt?: string;
  startedAtMs?: number;
  updatedAt?: string;
  mtimeMs: number;
  fileSize: number;
  sourcePath: string;
  hasCompaction: boolean;
  nodes: RawNode[];
  subagentCallMetaByNodeId: Map<string, OpencodeSubagentCallMeta>;
  subagentCallMetaByCallId: Map<string, OpencodeSubagentCallMeta>;
  usage?: UsageStats;
  losses: LossEntry[];
}

interface V1MessageEntry {
  id: string;
  data: Record<string, unknown>;
  timeCreatedMs?: number;
  timeUpdatedMs?: number;
}

interface V1PartEntry {
  id: string;
  data: Record<string, unknown>;
}

function defaultOpencodeDir(): string {
  const xdgDataHome = process.env.XDG_DATA_HOME?.trim();
  if (xdgDataHome && xdgDataHome.length > 0) {
    return path.join(xdgDataHome, 'opencode');
  }
  return path.join(os.homedir(), '.local', 'share', 'opencode');
}

function resolveOpencodeDbPath(
  dataDir: string,
  explicitDbPath?: string,
  useEnv = true,
): string {
  const envDb = useEnv ? process.env.OPENCODE_DB?.trim() : undefined;
  const raw = explicitDbPath?.trim() || envDb;
  if (!raw || raw === ':memory:') {
    return path.join(dataDir, 'opencode.db');
  }
  return path.isAbsolute(raw) ? raw : path.join(dataDir, raw);
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

function toIntNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  return undefined;
}

function decodeJsonRecord(raw: unknown): Record<string, unknown> | undefined {
  if (isRecord(raw)) {
    return raw;
  }
  let text: string | undefined;
  if (typeof raw === 'string') {
    text = raw;
  } else if (raw instanceof Uint8Array) {
    text = Buffer.from(raw).toString('utf8');
  }
  if (!text) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isDefaultOpencodeTitle(title: string): boolean {
  return title.startsWith('New session - ') || title.startsWith('Child session - ');
}

function resolveOpencodeTitle(
  rawTitle: string,
  firstUserText: string | undefined,
  sessionId: string,
): string {
  const trimmed = rawTitle.trim();
  if (trimmed.length > 0 && !isDefaultOpencodeTitle(trimmed)) {
    return trimmed;
  }
  if (firstUserText && firstUserText.trim().length > 0) {
    return truncateTitle(firstUserText);
  }
  if (trimmed.length > 0) {
    return trimmed;
  }
  return sessionId;
}

function accumulateTokens(
  rawTokens: unknown,
  buckets: OpencodeUsageBucket[],
): void {
  if (!isRecord(rawTokens)) {
    return;
  }
  const input = asNumber(rawTokens.input) ?? 0;
  const output = (asNumber(rawTokens.output) ?? 0) + (asNumber(rawTokens.reasoning) ?? 0);
  const cache = isRecord(rawTokens.cache) ? rawTokens.cache : undefined;
  const cacheRead = cache ? (asNumber(cache.read) ?? 0) : 0;
  const cacheWrite = cache ? (asNumber(cache.write) ?? 0) : 0;

  if (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) {
    buckets.push({ input, output, cacheRead, cacheWrite });
  }
}

function summarizeUsage(buckets: OpencodeUsageBucket[]): UsageStats | undefined {
  if (buckets.length === 0) {
    return undefined;
  }
  const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const b of buckets) {
    total.input += b.input;
    total.output += b.output;
    total.cacheRead += b.cacheRead;
    total.cacheWrite += b.cacheWrite;
  }
  return { total };
}

function extractTextFromValue(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (!Array.isArray(value)) {
    return isRecord(value) ? (asStringAllowEmpty(value.text) ?? '') : '';
  }
  const parts: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      if (item.length > 0) parts.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    const itemType = asString(item.type)?.toLowerCase();
    if (!itemType || itemType === 'text' || itemType === 'input_text' || itemType === 'output_text') {
      const text = asStringAllowEmpty(item.text);
      if (text !== undefined && text.length > 0) {
        parts.push(text);
      }
    }
  }
  return parts.join('\n');
}

function isSubagentToolName(toolName: string | undefined): boolean {
  const trimmed = toolName?.trim() ?? '';
  if (!trimmed) return false;
  return SUBAGENT_TOOL_RE.test(trimmed) || /subagent|delegate/i.test(trimmed);
}

function extractSubagentCallMeta(
  toolName: string | undefined,
  rawInput: unknown,
  serializedInput: string,
): OpencodeSubagentCallMeta | undefined {
  if (!isSubagentToolName(toolName)) {
    return undefined;
  }

  let argsObj: Record<string, unknown> | undefined;
  if (isRecord(rawInput)) {
    argsObj = rawInput;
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

  const role =
    asString(argsObj.subagent_type)?.trim() ||
    asString(argsObj.agent)?.trim() ||
    asString(argsObj.role)?.trim() ||
    asString(argsObj.description)?.trim() ||
    undefined;
  const prompt =
    asString(argsObj.prompt)?.trim() ||
    asString(argsObj.task)?.trim() ||
    asString(argsObj.description)?.trim() ||
    undefined;
  const task =
    asString(argsObj.description)?.trim() ||
    asString(argsObj.task)?.trim() ||
    (prompt ? truncateTitle(prompt, 120) : undefined);

  if (!role && !task && !prompt) {
    return undefined;
  }

  return {
    ...(role !== undefined ? { role } : {}),
    ...(task !== undefined ? { task } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

interface ParseContext {
  nodes: RawNode[];
  pendingThinking: string[];
  subagentCallMetaByNodeId: Map<string, OpencodeSubagentCallMeta>;
  subagentCallMetaByCallId: Map<string, OpencodeSubagentCallMeta>;
  nextNodeId: () => string;
  nextCallSeq: () => number;
}

function createParseContext(): ParseContext {
  let nodeSeq = 0;
  let callSeq = 0;
  return {
    nodes: [],
    pendingThinking: [],
    subagentCallMetaByNodeId: new Map(),
    subagentCallMetaByCallId: new Map(),
    nextNodeId: () => `${ID_PREFIX}-${++nodeSeq}`,
    nextCallSeq: () => ++callSeq,
  };
}

function flushThinking(ctx: ParseContext, time?: string): void {
  if (ctx.pendingThinking.length === 0) {
    return;
  }
  const thinking = ctx.pendingThinking.splice(0).join('\n\n').trim();
  if (!thinking) {
    return;
  }
  ctx.nodes.push({
    id: ctx.nextNodeId(),
    kind: 'assistant',
    ...(time !== undefined ? { time } : {}),
    text: '',
    thinking,
    rawType: 'opencode:reasoning',
  });
}

function emitToolPart(
  part: Record<string, unknown>,
  fallbackTime: string | undefined,
  ctx: ParseContext,
): void {
  flushThinking(ctx, fallbackTime);

  const partTimeObj = isRecord(part.time) ? part.time : undefined;
  const partTime =
    normalizeTimestamp(toIntNumber(partTimeObj?.created)) ?? fallbackTime;

  const callId =
    asString(part.callID) ??
    asString(part.toolCallId) ??
    asString(part.id) ??
    `${ID_PREFIX}-call-${ctx.nextCallSeq()}`;
  const toolName = asString(part.tool) ?? asString(part.name);
  const state = isRecord(part.state) ? part.state : undefined;
  const statusStr = (state ? asString(state.status) : asString(part.status))
    ?.trim()
    .toLowerCase();

  const rawInput = state?.input ?? part.input ?? part.args ?? part.arguments;
  const input = serializeArguments(rawInput);
  const { shell, workdir } = extractShellAndWorkdir(toolName, input);

  const stateMeta = state && isRecord(state.metadata) ? state.metadata : undefined;
  const partMeta = isRecord(part.metadata) ? part.metadata : undefined;
  const subagentId =
    (stateMeta ? asString(stateMeta.sessionId) ?? asString(stateMeta.session_id) : undefined) ??
    (partMeta ? asString(partMeta.sessionId) ?? asString(partMeta.session_id) : undefined);

  const subagentMeta = extractSubagentCallMeta(toolName, rawInput, input);
  const explicitlyInterrupted =
    statusStr === 'interrupted' || statusStr === 'aborted' || statusStr === 'cancelled';

  const callNode: RawNode = {
    id: ctx.nextNodeId(),
    kind: 'call',
    ...(partTime !== undefined ? { time: partTime } : {}),
    ...(toolName !== undefined ? { toolRaw: toolName } : {}),
    ...(input.length > 0 ? { input } : {}),
    ...(shell !== undefined ? { shell } : {}),
    ...(workdir !== undefined ? { workdir } : {}),
    callId,
    ...(subagentId !== undefined ? { subagentId } : {}),
    ...(explicitlyInterrupted ? { status: 'interrupted' as const } : {}),
    rawType: 'opencode:tool',
  };
  ctx.nodes.push(callNode);

  if (subagentMeta) {
    ctx.subagentCallMetaByNodeId.set(callNode.id, subagentMeta);
    ctx.subagentCallMetaByCallId.set(callId, subagentMeta);
  }

  const rawOutput = state?.output ?? part.output;
  const rawError = state?.error ?? part.error;
  const hasError =
    statusStr === 'error' ||
    (rawError !== undefined && rawError !== null && rawError !== '');
  const isPendingOrInterrupted =
    statusStr === 'pending' || statusStr === 'running' || explicitlyInterrupted;
  const isCompleted =
    !isPendingOrInterrupted &&
    (statusStr === 'completed' ||
      statusStr === 'done' ||
      statusStr === 'ok' ||
      rawOutput !== undefined);

  const resultTime =
    normalizeTimestamp(toIntNumber(partTimeObj?.completed)) ?? partTime;

  if (hasError) {
    ctx.nodes.push({
      id: ctx.nextNodeId(),
      kind: 'result',
      ...(resultTime !== undefined ? { time: resultTime } : {}),
      callId,
      result: stringifyOutput(rawError ?? rawOutput),
      isError: true,
      rawType: 'opencode:toolResult',
    });
  } else if (isCompleted) {
    ctx.nodes.push({
      id: ctx.nextNodeId(),
      kind: 'result',
      ...(resultTime !== undefined ? { time: resultTime } : {}),
      callId,
      result: stringifyOutput(rawOutput),
      isError: false,
      rawType: 'opencode:toolResult',
    });
  }
}

function buildMalformedJsonLosses(malformedCount: number): LossEntry[] {
  if (malformedCount <= 0) {
    return [];
  }
  return [
    {
      stage: 'parse',
      code: 'MALFORMED_JSON',
      message: `Skipped ${malformedCount} malformed OpenCode JSON record(s)`,
      count: malformedCount,
    },
  ];
}

function finalizeParsedSession(
  header: OpencodeSessionHeader,
  cwd: string,
  firstUserText: string | undefined,
  hasCompaction: boolean,
  latestMs: number,
  usageBuckets: OpencodeUsageBucket[],
  malformedCount: number,
  ctx: ParseContext,
): ParsedOpencodeSession {
  const startedAtMs = header.timeCreatedMs;
  const startedAt = normalizeTimestamp(startedAtMs);
  const resolvedUpdatedMs = Math.max(
    header.timeUpdatedMs ?? 0,
    header.mtimeMs ?? 0,
    latestMs,
    startedAtMs ?? 0,
  );
  const mtimeMs = resolvedUpdatedMs > 0 ? resolvedUpdatedMs : Date.now();
  const updatedAt = normalizeTimestamp(resolvedUpdatedMs) ?? startedAt ?? new Date(mtimeMs).toISOString();

  const trimmedCwd = cwd.trim();
  const projFields =
    header.parentId === '' && trimmedCwd.length > 0 && !isTempWorkspacePath(trimmedCwd)
      ? projectFieldsFromCwd(trimmedCwd)
      : {};

  const usage = summarizeUsage(usageBuckets);
  const losses = buildMalformedJsonLosses(malformedCount);

  return {
    sessionId: header.id,
    parentId: header.parentId,
    cwd: trimmedCwd,
    ...(projFields.projectId !== undefined ? { projectId: projFields.projectId } : {}),
    ...(projFields.projectName !== undefined ? { projectName: projFields.projectName } : {}),
    title: resolveOpencodeTitle(header.title, firstUserText, header.id),
    ...(firstUserText !== undefined ? { firstUserText } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    updatedAt,
    mtimeMs,
    fileSize: header.fileSize,
    sourcePath: header.sourcePath,
    hasCompaction,
    nodes: ctx.nodes,
    subagentCallMetaByNodeId: ctx.subagentCallMetaByNodeId,
    subagentCallMetaByCallId: ctx.subagentCallMetaByCallId,
    ...(usage !== undefined ? { usage } : {}),
    losses,
  };
}

interface V2MessageRow {
  id: string;
  type: string;
  seq: number;
  data: Record<string, unknown>;
  timeCreatedMs?: number;
  timeUpdatedMs?: number;
}

function parseV2Session(
  header: OpencodeSessionHeader,
  rows: V2MessageRow[],
  malformedRows: number,
): ParsedOpencodeSession {
  const ctx = createParseContext();
  const usageBuckets: OpencodeUsageBucket[] = [];
  let cwd = header.directory;
  let firstUserText: string | undefined;
  let hasCompaction = false;
  let malformedCount = malformedRows;
  let latestMs = Math.max(header.timeUpdatedMs ?? 0, header.timeCreatedMs ?? 0);

  const sorted = [...rows].sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    return a.id.localeCompare(b.id);
  });

  for (const row of sorted) {
    const data = row.data;
    const timeObj = isRecord(data.time) ? data.time : undefined;
    const createdMs = toIntNumber(timeObj?.created) ?? row.timeCreatedMs;
    const completedMs = toIntNumber(timeObj?.completed) ?? row.timeUpdatedMs;
    if (createdMs !== undefined && createdMs > latestMs) latestMs = createdMs;
    if (completedMs !== undefined && completedMs > latestMs) latestMs = completedMs;

    const msgTime = normalizeTimestamp(createdMs);

    if (!cwd && isRecord(data.path)) {
      const pathCwd = asString(data.path.cwd);
      if (pathCwd) cwd = pathCwd;
    }

    accumulateTokens(data.tokens, usageBuckets);

    const typ = row.type.trim().toLowerCase();

    if (typ === 'system') {
      const text = (asString(data.text) ?? extractTextFromValue(data.content)).trim();
      if (text) {
        ctx.nodes.push({
          id: ctx.nextNodeId(),
          kind: 'notice',
          ...(msgTime !== undefined ? { time: msgTime } : {}),
          text: `[系统提示词 · system]\n${text}`,
          rawType: 'opencode:system',
        });
      }
      continue;
    }

    if (typ === 'synthetic') {
      const text = (asString(data.text) ?? extractTextFromValue(data.content)).trim();
      if (text) {
        ctx.nodes.push({
          id: ctx.nextNodeId(),
          kind: 'notice',
          ...(msgTime !== undefined ? { time: msgTime } : {}),
          text: `[上下文注入 · synthetic]\n${text}`,
          rawType: 'opencode:synthetic',
        });
      }
      continue;
    }

    if (typ === 'skill') {
      const skillName = asString(data.skill) ?? asString(data.name) ?? 'skill';
      const body = (asString(data.text) ?? '').trim();
      ctx.nodes.push({
        id: ctx.nextNodeId(),
        kind: 'notice',
        ...(msgTime !== undefined ? { time: msgTime } : {}),
        text: body ? `[技能调用 · ${skillName}]\n${body}` : `[技能调用 · ${skillName}]`,
        rawType: 'opencode:skill',
      });
      continue;
    }

    if (typ === 'user') {
      const text = (asString(data.text) ?? extractTextFromValue(data.content)).trim();
      if (!text) continue;
      if (firstUserText === undefined && !text.startsWith('<')) {
        firstUserText = text;
      }
      ctx.nodes.push({
        id: ctx.nextNodeId(),
        kind: 'user',
        ...(msgTime !== undefined ? { time: msgTime } : {}),
        text,
        rawType: 'opencode:user',
      });
      continue;
    }

    if (typ === 'compaction') {
      hasCompaction = true;
      const summary = (asString(data.summary) ?? asString(data.text) ?? '').trim();
      ctx.nodes.push({
        id: ctx.nextNodeId(),
        kind: 'compact',
        ...(msgTime !== undefined ? { time: msgTime } : {}),
        text: summary,
        compactSummary: summary,
        rawType: 'opencode:compaction',
      });
      continue;
    }

    if (typ === 'assistant') {
      if (Array.isArray(data.content)) {
        for (const item of data.content) {
          if (!isRecord(item)) {
            malformedCount++;
            continue;
          }
          const partType = asString(item.type)?.trim().toLowerCase();
          if (partType === 'reasoning' || partType === 'thinking') {
            const thinkingText = (asString(item.text) ?? asString(item.thinking) ?? '').trim();
            if (thinkingText) {
              ctx.pendingThinking.push(thinkingText);
            }
          } else if (partType === 'text') {
            const text = (asStringAllowEmpty(item.text) ?? '').trim();
            const thinking =
              ctx.pendingThinking.length > 0
                ? ctx.pendingThinking.splice(0).join('\n\n').trim()
                : undefined;
            if (text || thinking) {
              ctx.nodes.push({
                id: ctx.nextNodeId(),
                kind: 'assistant',
                ...(msgTime !== undefined ? { time: msgTime } : {}),
                text,
                ...(thinking ? { thinking } : {}),
                rawType: 'opencode:assistant',
              });
            }
          } else if (partType === 'tool' || partType === 'tool-call' || partType === 'tool_use') {
            emitToolPart(item, msgTime, ctx);
          } else if (partType === 'compaction') {
            flushThinking(ctx, msgTime);
            hasCompaction = true;
            const summary = (asString(item.summary) ?? asString(item.text) ?? '').trim();
            ctx.nodes.push({
              id: ctx.nextNodeId(),
              kind: 'compact',
              ...(msgTime !== undefined ? { time: msgTime } : {}),
              text: summary,
              compactSummary: summary,
              rawType: 'opencode:compaction',
            });
          }
        }
        flushThinking(ctx, msgTime);
      } else {
        const text = (asString(data.text) ?? '').trim();
        if (text) {
          ctx.nodes.push({
            id: ctx.nextNodeId(),
            kind: 'assistant',
            ...(msgTime !== undefined ? { time: msgTime } : {}),
            text,
            rawType: 'opencode:assistant',
          });
        }
      }
    }
  }

  return finalizeParsedSession(
    header,
    cwd,
    firstUserText,
    hasCompaction,
    latestMs,
    usageBuckets,
    malformedCount,
    ctx,
  );
}

function parseV1Session(
  header: OpencodeSessionHeader,
  messages: V1MessageEntry[],
  partsByMessageId: ReadonlyMap<string, V1PartEntry[]>,
  malformedRows: number,
): ParsedOpencodeSession {
  const ctx = createParseContext();
  const usageBuckets: OpencodeUsageBucket[] = [];
  let cwd = header.directory;
  let firstUserText: string | undefined;
  let hasCompaction = false;
  let latestMs = Math.max(header.timeUpdatedMs ?? 0, header.timeCreatedMs ?? 0);

  const sortedMessages = [...messages].sort((a, b) => {
    const aTimeObj = isRecord(a.data.time) ? a.data.time : undefined;
    const bTimeObj = isRecord(b.data.time) ? b.data.time : undefined;
    const aTime = toIntNumber(aTimeObj?.created) ?? a.timeCreatedMs ?? 0;
    const bTime = toIntNumber(bTimeObj?.created) ?? b.timeCreatedMs ?? 0;
    if (aTime !== bTime) return aTime - bTime;
    return a.id.localeCompare(b.id);
  });

  for (const msg of sortedMessages) {
    const data = msg.data;
    const timeObj = isRecord(data.time) ? data.time : undefined;
    const createdMs = toIntNumber(timeObj?.created) ?? msg.timeCreatedMs;
    const completedMs = toIntNumber(timeObj?.completed) ?? msg.timeUpdatedMs;
    if (createdMs !== undefined && createdMs > latestMs) latestMs = createdMs;
    if (completedMs !== undefined && completedMs > latestMs) latestMs = completedMs;

    const msgTime = normalizeTimestamp(createdMs);
    const role = (asString(data.role) ?? '').trim().toLowerCase();

    if (!cwd && isRecord(data.path)) {
      const pathCwd = asString(data.path.cwd);
      if (pathCwd) cwd = pathCwd;
    }

    if (role === 'assistant' || role === 'compaction') {
      accumulateTokens(data.tokens, usageBuckets);
    }

    const parts = [...(partsByMessageId.get(msg.id) ?? [])].sort((a, b) =>
      a.id.localeCompare(b.id),
    );

    const hasCompactionPart = parts.some(
      (p) => asString(p.data.type)?.trim().toLowerCase() === 'compaction',
    );
    const summaryTextField =
      typeof data.summary === 'string'
        ? data.summary.trim()
        : isRecord(data.summary)
          ? (asString(data.summary.summary) ?? asString(data.summary.text) ?? '').trim()
          : undefined;
    const isSummaryMessage =
      role === 'compaction' || data.summary === true || (summaryTextField !== undefined && summaryTextField.length > 0);

    if (isSummaryMessage && !hasCompactionPart) {
      flushThinking(ctx, msgTime);
      hasCompaction = true;
      const partTexts = parts
        .filter((p) => {
          const t = asString(p.data.type)?.trim().toLowerCase();
          return (!t || t === 'text') && p.data.ignored !== true;
        })
        .map((p) => (asStringAllowEmpty(p.data.text) ?? '').trim())
        .filter(Boolean);
      const summary =
        (partTexts.length > 0 ? partTexts.join('\n\n') : summaryTextField) ||
        (asString(data.text) ?? '').trim();
      const prevNode = ctx.nodes[ctx.nodes.length - 1];
      if (
        prevNode &&
        prevNode.kind === 'compact' &&
        (!prevNode.compactSummary || prevNode.compactSummary.trim().length === 0)
      ) {
        prevNode.text = summary;
        prevNode.compactSummary = summary;
        if (msgTime !== undefined && prevNode.time === undefined) {
          prevNode.time = msgTime;
        }
      } else {
        ctx.nodes.push({
          id: ctx.nextNodeId(),
          kind: 'compact',
          ...(msgTime !== undefined ? { time: msgTime } : {}),
          text: summary,
          compactSummary: summary,
          rawType: 'opencode:compaction',
        });
      }
      continue;
    }

    if (parts.length === 0) {
      const inlineText = (asString(data.text) ?? extractTextFromValue(data.content)).trim();
      if (inlineText) {
        if (role === 'system') {
          ctx.nodes.push({
            id: ctx.nextNodeId(),
            kind: 'notice',
            ...(msgTime !== undefined ? { time: msgTime } : {}),
            text: `[系统提示词 · system]\n${inlineText}`,
            rawType: 'opencode:system',
          });
        } else if (role === 'user') {
          if (firstUserText === undefined && !inlineText.startsWith('<')) {
            firstUserText = inlineText;
          }
          ctx.nodes.push({
            id: ctx.nextNodeId(),
            kind: 'user',
            ...(msgTime !== undefined ? { time: msgTime } : {}),
            text: inlineText,
            rawType: 'opencode:user',
          });
        } else if (role === 'assistant') {
          ctx.nodes.push({
            id: ctx.nextNodeId(),
            kind: 'assistant',
            ...(msgTime !== undefined ? { time: msgTime } : {}),
            text: inlineText,
            rawType: 'opencode:assistant',
          });
        }
      }
      continue;
    }

    const userTexts: string[] = [];

    for (const partEntry of parts) {
      const part = partEntry.data;
      const partType = (asString(part.type) ?? '').trim().toLowerCase();

      if (partType === 'text') {
        if (part.ignored === true) continue;
        const text = (asStringAllowEmpty(part.text) ?? '').trim();
        if (!text) continue;

        if (role === 'system') {
          ctx.nodes.push({
            id: ctx.nextNodeId(),
            kind: 'notice',
            ...(msgTime !== undefined ? { time: msgTime } : {}),
            text: `[系统提示词 · system]\n${text}`,
            rawType: 'opencode:system',
          });
        } else if (role === 'user') {
          if (part.synthetic === true) {
            ctx.nodes.push({
              id: ctx.nextNodeId(),
              kind: 'notice',
              ...(msgTime !== undefined ? { time: msgTime } : {}),
              text: `[上下文注入 · synthetic]\n${text}`,
              rawType: 'opencode:synthetic',
            });
          } else {
            if (firstUserText === undefined && !text.startsWith('<')) {
              firstUserText = text;
            }
            userTexts.push(text);
          }
        } else {
          const thinking =
            ctx.pendingThinking.length > 0
              ? ctx.pendingThinking.splice(0).join('\n\n').trim()
              : undefined;
          ctx.nodes.push({
            id: ctx.nextNodeId(),
            kind: 'assistant',
            ...(msgTime !== undefined ? { time: msgTime } : {}),
            text,
            ...(thinking ? { thinking } : {}),
            rawType: 'opencode:assistant',
          });
        }
        continue;
      }

      if (partType === 'reasoning' || partType === 'thinking') {
        const thinkingText = (asString(part.text) ?? asString(part.thinking) ?? '').trim();
        if (thinkingText) {
          ctx.pendingThinking.push(thinkingText);
        }
        continue;
      }

      if (partType === 'tool' || partType === 'tool-call' || partType === 'tool_use') {
        emitToolPart(part, msgTime, ctx);
        continue;
      }

      if (partType === 'compaction') {
        flushThinking(ctx, msgTime);
        hasCompaction = true;
        const summary = (
          asString(part.summary) ??
          asString(part.text) ??
          summaryTextField ??
          ''
        ).trim();
        ctx.nodes.push({
          id: ctx.nextNodeId(),
          kind: 'compact',
          ...(msgTime !== undefined ? { time: msgTime } : {}),
          text: summary,
          compactSummary: summary,
          rawType: 'opencode:compaction',
        });
      }
    }

    if (role === 'user' && userTexts.length > 0) {
      ctx.nodes.push({
        id: ctx.nextNodeId(),
        kind: 'user',
        ...(msgTime !== undefined ? { time: msgTime } : {}),
        text: userTexts.join('\n\n'),
        rawType: 'opencode:user',
      });
    }

    if (role === 'assistant') {
      flushThinking(ctx, msgTime);
    }
  }

  return finalizeParsedSession(
    header,
    cwd,
    firstUserText,
    hasCompaction,
    latestMs,
    usageBuckets,
    malformedRows,
    ctx,
  );
}

async function getSqliteTableColumns(
  dbPath: string,
  tableName: 'session_v2' | 'session_message' | 'session' | 'message' | 'part',
): Promise<Set<string>> {
  const rows = await querySqliteReadOnly<Record<string, unknown>>(
    dbPath,
    `PRAGMA table_info(${tableName})`,
  );
  const cols = new Set<string>();
  for (const row of rows) {
    const name = asString(row.name);
    if (name) cols.add(name);
  }
  return cols;
}

async function isV1V2Migrated(dbPath: string): Promise<boolean> {
  const rows = await querySqliteReadOnly<Record<string, unknown>>(
    dbPath,
    "SELECT value FROM kv WHERE key = 'migration.v1-v2'",
  );
  if (rows.length === 0) return false;
  const parsed = decodeJsonRecord(rows[0].value);
  return parsed !== undefined && asString(parsed.phase) === 'completed';
}

async function loadSessionsFromSqlite(dbPath: string): Promise<ParsedOpencodeSession[]> {
  const tableRows = await querySqliteReadOnly<Record<string, unknown>>(
    dbPath,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session_message', 'session', 'message', 'part', 'kv')",
  );
  const tables = new Set<string>();
  for (const row of tableRows) {
    const name = asString(row.name);
    if (name) tables.add(name);
  }

  const hasV2 = tables.has('session_v2') && tables.has('session_message');
  const hasV1 = tables.has('session') && tables.has('message');
  const parsedSessions: ParsedOpencodeSession[] = [];
  const v2SessionIds = new Set<string>();

  if (hasV2) {
    const sCols = await getSqliteTableColumns(dbPath, 'session_v2');
    const mCols = await getSqliteTableColumns(dbPath, 'session_message');

    const sSql = `${[
      'SELECT id',
      sCols.has('directory') ? "COALESCE(directory, '') AS directory" : "'' AS directory",
      sCols.has('title') ? "COALESCE(title, '') AS title" : "'' AS title",
      sCols.has('parent_id') ? "COALESCE(parent_id, '') AS parent_id" : "'' AS parent_id",
      sCols.has('time_created') ? 'COALESCE(time_created, 0) AS time_created' : '0 AS time_created',
      sCols.has('time_updated') ? 'COALESCE(time_updated, 0) AS time_updated' : '0 AS time_updated',
    ].join(', ')} FROM session_v2`;

    const mSql = `${[
      'SELECT id, session_id',
      mCols.has('seq') ? 'COALESCE(seq, 0) AS seq' : '0 AS seq',
      mCols.has('type') ? "COALESCE(type, '') AS type" : "'' AS type",
      'data',
      mCols.has('time_created') ? 'COALESCE(time_created, 0) AS time_created' : '0 AS time_created',
      mCols.has('time_updated') ? 'COALESCE(time_updated, 0) AS time_updated' : '0 AS time_updated',
    ].join(', ')} FROM session_message ORDER BY seq ASC, id ASC`;

    const [sessionRows, msgRows] = await Promise.all([
      querySqliteReadOnly<Record<string, unknown>>(dbPath, sSql),
      querySqliteReadOnly<Record<string, unknown>>(dbPath, mSql),
    ]);

    const msgsBySid = new Map<string, V2MessageRow[]>();
    const malformedBySid = new Map<string, number>();

    for (const row of msgRows) {
      const sid = asString(row.session_id);
      const id = asString(row.id) ?? `${ID_PREFIX}-m-${msgsBySid.size}`;
      const type = asString(row.type) ?? '';
      if (!sid) continue;
      const data = decodeJsonRecord(row.data);
      if (!data) {
        malformedBySid.set(sid, (malformedBySid.get(sid) ?? 0) + 1);
        continue;
      }
      const list = msgsBySid.get(sid) ?? [];
      list.push({
        id,
        type,
        seq: toIntNumber(row.seq) ?? list.length,
        data,
        timeCreatedMs: toIntNumber(row.time_created),
        timeUpdatedMs: toIntNumber(row.time_updated),
      });
      msgsBySid.set(sid, list);
    }

    for (const row of sessionRows) {
      const id = asString(row.id);
      if (!id) continue;
      v2SessionIds.add(id);
      const rowsForSession = msgsBySid.get(id) ?? [];
      const header: OpencodeSessionHeader = {
        id,
        parentId: (asString(row.parent_id) ?? '').trim(),
        directory: asString(row.directory) ?? '',
        title: asString(row.title) ?? '',
        timeCreatedMs: toIntNumber(row.time_created),
        timeUpdatedMs: toIntNumber(row.time_updated),
        sourcePath: `${dbPath}#${id}`,
        fileSize: rowsForSession.length,
      };
      parsedSessions.push(parseV2Session(header, rowsForSession, malformedBySid.get(id) ?? 0));
    }
  }

  const shouldReadV1 =
    hasV1 && (!hasV2 || !(tables.has('kv') && (await isV1V2Migrated(dbPath))));

  if (shouldReadV1) {
    const sCols = await getSqliteTableColumns(dbPath, 'session');
    const mCols = await getSqliteTableColumns(dbPath, 'message');
    const hasPart = tables.has('part');

    const sSql = `${[
      'SELECT id',
      sCols.has('directory') ? "COALESCE(directory, '') AS directory" : "'' AS directory",
      sCols.has('title') ? "COALESCE(title, '') AS title" : "'' AS title",
      sCols.has('parent_id') ? "COALESCE(parent_id, '') AS parent_id" : "'' AS parent_id",
      sCols.has('time_created') ? 'COALESCE(time_created, 0) AS time_created' : '0 AS time_created',
      sCols.has('time_updated') ? 'COALESCE(time_updated, 0) AS time_updated' : '0 AS time_updated',
    ].join(', ')} FROM session`;

    const mSql = `${[
      'SELECT id, session_id, data',
      mCols.has('time_created') ? 'COALESCE(time_created, 0) AS time_created' : '0 AS time_created',
      mCols.has('time_updated') ? 'COALESCE(time_updated, 0) AS time_updated' : '0 AS time_updated',
    ].join(', ')} FROM message`;

    const [sessionRows, msgRows, partRows] = await Promise.all([
      querySqliteReadOnly<Record<string, unknown>>(dbPath, sSql),
      querySqliteReadOnly<Record<string, unknown>>(dbPath, mSql),
      hasPart
        ? querySqliteReadOnly<Record<string, unknown>>(
            dbPath,
            'SELECT id, message_id, data FROM part ORDER BY id ASC',
          )
        : Promise.resolve([]),
    ]);

    const partsByMid = new Map<string, V1PartEntry[]>();
    const malformedPartsByMid = new Map<string, number>();

    for (const row of partRows) {
      const mid = asString(row.message_id);
      const id = asString(row.id) ?? `${ID_PREFIX}-p-${partsByMid.size}`;
      if (!mid) continue;
      const data = decodeJsonRecord(row.data);
      if (!data) {
        malformedPartsByMid.set(mid, (malformedPartsByMid.get(mid) ?? 0) + 1);
        continue;
      }
      const list = partsByMid.get(mid) ?? [];
      list.push({ id, data });
      partsByMid.set(mid, list);
    }

    const msgsBySid = new Map<string, V1MessageEntry[]>();
    const malformedBySid = new Map<string, number>();

    for (const row of msgRows) {
      const sid = asString(row.session_id);
      const id = asString(row.id);
      if (!sid || !id) continue;
      const badParts = malformedPartsByMid.get(id) ?? 0;
      if (badParts > 0) {
        malformedBySid.set(sid, (malformedBySid.get(sid) ?? 0) + badParts);
      }
      const data = decodeJsonRecord(row.data);
      if (!data) {
        malformedBySid.set(sid, (malformedBySid.get(sid) ?? 0) + 1);
        continue;
      }
      const list = msgsBySid.get(sid) ?? [];
      list.push({
        id,
        data,
        timeCreatedMs: toIntNumber(row.time_created),
        timeUpdatedMs: toIntNumber(row.time_updated),
      });
      msgsBySid.set(sid, list);
    }

    for (const row of sessionRows) {
      const id = asString(row.id);
      if (!id || v2SessionIds.has(id)) continue;
      const msgs = msgsBySid.get(id) ?? [];
      const header: OpencodeSessionHeader = {
        id,
        parentId: (asString(row.parent_id) ?? '').trim(),
        directory: asString(row.directory) ?? '',
        title: asString(row.title) ?? '',
        timeCreatedMs: toIntNumber(row.time_created),
        timeUpdatedMs: toIntNumber(row.time_updated),
        sourcePath: `${dbPath}#${id}`,
        fileSize: msgs.length,
      };
      parsedSessions.push(parseV1Session(header, msgs, partsByMid, malformedBySid.get(id) ?? 0));
    }
  }

  return parsedSessions;
}

async function readJsonFileSafe(
  filePath: string,
): Promise<{ data?: Record<string, unknown>; size: number; mtimeMs: number; malformed: boolean }> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) {
      return { size: 0, mtimeMs: 0, malformed: false };
    }
    const raw = await readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return { size: st.size, mtimeMs: st.mtimeMs, malformed: true };
    }
    return { data: parsed, size: st.size, mtimeMs: st.mtimeMs, malformed: false };
  } catch {
    return { size: 0, mtimeMs: 0, malformed: true };
  }
}

async function listSortedJsonFiles(dirPath: string): Promise<string[]> {
  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    return entries
      .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith('.json'))
      .map((e) => path.join(dirPath, e.name))
      .sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function isSafeStorageSegment(segment: string): boolean {
  if (!segment || segment === '.' || segment === '..') {
    return false;
  }
  return (
    !segment.includes('/') &&
    !segment.includes('\\') &&
    !segment.includes('\0') &&
    !segment.includes('..')
  );
}

function resolveSafeStorageSubdir(baseDir: string, segment: string): string | undefined {
  if (!isSafeStorageSegment(segment)) {
    return undefined;
  }
  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, segment);
  const rel = path.relative(resolvedBase, candidate);
  if (
    !rel ||
    rel === '.' ||
    rel === '..' ||
    rel.startsWith(`..${path.sep}`) ||
    rel.includes('/') ||
    rel.includes('\\') ||
    path.isAbsolute(rel)
  ) {
    return undefined;
  }
  return candidate;
}

async function loadSessionsFromStorageJson(dataDir: string): Promise<ParsedOpencodeSession[]> {
  const storageDir = path.join(dataDir, 'storage');
  const sessionRoot = path.join(storageDir, 'session');
  const messageRoot = path.join(storageDir, 'message');
  const partRoot = path.join(storageDir, 'part');
  if (!(await dirExists(sessionRoot))) {
    return [];
  }

  let projectDirs;
  try {
    projectDirs = await readdir(sessionRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const sessionFiles: string[] = [];
  for (const entry of projectDirs) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const files = await listSortedJsonFiles(path.join(sessionRoot, entry.name));
    sessionFiles.push(...files);
  }

  const parsedSessions: ParsedOpencodeSession[] = [];

  for (const sessionFile of sessionFiles) {
    const sessionRes = await readJsonFileSafe(sessionFile);
    if (!sessionRes.data) continue;
    const info = sessionRes.data;
    const id = asString(info.id);
    if (!id) continue;
    const msgDir = resolveSafeStorageSubdir(messageRoot, id);
    if (!msgDir) continue;

    const timeObj = isRecord(info.time) ? info.time : undefined;
    let totalSize = sessionRes.size;
    let maxMtime = sessionRes.mtimeMs;
    let malformedCount = 0;

    const msgFiles = await listSortedJsonFiles(msgDir);
    const messages: V1MessageEntry[] = [];
    const partsByMid = new Map<string, V1PartEntry[]>();

    for (const msgFile of msgFiles) {
      const msgRes = await readJsonFileSafe(msgFile);
      totalSize += msgRes.size;
      if (msgRes.mtimeMs > maxMtime) maxMtime = msgRes.mtimeMs;
      if (msgRes.malformed || !msgRes.data) {
        if (msgRes.malformed) malformedCount++;
        continue;
      }

      const msgId = asString(msgRes.data.id) ?? path.basename(msgFile, '.json');
      const partDir = resolveSafeStorageSubdir(partRoot, msgId);
      if (!partDir) continue;
      messages.push({ id: msgId, data: msgRes.data });

      const partFiles = await listSortedJsonFiles(partDir);
      const parts: V1PartEntry[] = [];
      for (const partFile of partFiles) {
        const partRes = await readJsonFileSafe(partFile);
        totalSize += partRes.size;
        if (partRes.mtimeMs > maxMtime) maxMtime = partRes.mtimeMs;
        if (partRes.malformed || !partRes.data) {
          if (partRes.malformed) malformedCount++;
          continue;
        }
        const partId = asString(partRes.data.id) ?? path.basename(partFile, '.json');
        parts.push({ id: partId, data: partRes.data });
      }
      if (parts.length > 0) {
        partsByMid.set(msgId, parts);
      }
    }

    const header: OpencodeSessionHeader = {
      id,
      parentId: (asString(info.parentID) ?? asString(info.parent_id) ?? '').trim(),
      directory: asString(info.directory) ?? '',
      title: asString(info.title) ?? '',
      timeCreatedMs: toIntNumber(timeObj?.created),
      timeUpdatedMs: toIntNumber(timeObj?.updated),
      sourcePath: sessionFile,
      fileSize: totalSize,
      mtimeMs: maxMtime,
    };

    parsedSessions.push(parseV1Session(header, messages, partsByMid, malformedCount));
  }

  return parsedSessions;
}

function toRawGraph(
  parsed: ParsedOpencodeSession,
  subagents: RawSubagentRef[],
): RawSessionGraph {
  return {
    meta: {
      agent: 'opencode',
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
  parent: ParsedOpencodeSession,
  childrenByParentId: ReadonlyMap<string, ParsedOpencodeSession[]>,
  seenIds: ReadonlySet<string>,
): RawSubagentRef[] {
  const rawChildren = childrenByParentId.get(parent.sessionId) ?? [];
  if (rawChildren.length === 0) {
    return [];
  }

  const children = [...rawChildren].sort((a, b) => {
    const aMs = a.startedAtMs ?? 0;
    const bMs = b.startedAtMs ?? 0;
    if (aMs !== bMs) return aMs - bMs;
    return a.sessionId.localeCompare(b.sessionId);
  });

  // 1 & 2. Match via state.metadata.sessionId (already set on call.subagentId)
  // and output/input ID text match via linkParentCallsToChildren.
  const spawnCallIdByChildId = linkParentCallsToChildren(
    parent.nodes,
    children.map((c) => c.sessionId),
  );

  const linkedCallByChildId = new Map<string, RawNode>();
  for (const node of parent.nodes) {
    if (node.kind !== 'call') continue;
    const ids = [
      ...(node.subagentId ? [node.subagentId] : []),
      ...(node.subagentIds ?? []),
    ];
    for (const cid of ids) {
      if (!linkedCallByChildId.has(cid)) {
        linkedCallByChildId.set(cid, node);
      }
      if (node.callId && !spawnCallIdByChildId.has(cid)) {
        spawnCallIdByChildId.set(cid, node.callId);
      }
    }
  }

  // 3. Fallback: match remaining unlinked children to unlinked task/subagent calls
  // by prompt match first, then by tool call order.
  const unlinkedChildren = children.filter((c) => !linkedCallByChildId.has(c.sessionId));
  const unlinkedCalls = parent.nodes.filter(
    (node) =>
      node.kind === 'call' &&
      !node.subagentId &&
      isSubagentToolName(node.toolRaw),
  );

  if (unlinkedChildren.length > 0 && unlinkedCalls.length > 0) {
    const remainingCalls = [...unlinkedCalls];
    const stillUnlinkedChildren: ParsedOpencodeSession[] = [];

    const linkCallToChild = (call: RawNode, child: ParsedOpencodeSession) => {
      call.subagentId = child.sessionId;
      linkedCallByChildId.set(child.sessionId, call);
      if (call.callId && !spawnCallIdByChildId.has(child.sessionId)) {
        spawnCallIdByChildId.set(child.sessionId, call.callId);
      }
    };

    for (const child of unlinkedChildren) {
      const childPrompt = child.firstUserText?.trim();
      const matchIdx = childPrompt
        ? remainingCalls.findIndex((call) => {
            const meta = parent.subagentCallMetaByNodeId.get(call.id);
            return meta?.prompt === childPrompt || meta?.task === childPrompt;
          })
        : -1;
      if (matchIdx !== -1) {
        const [call] = remainingCalls.splice(matchIdx, 1);
        linkCallToChild(call, child);
      } else {
        stillUnlinkedChildren.push(child);
      }
    }

    const pairCount = Math.min(stillUnlinkedChildren.length, remainingCalls.length);
    for (let i = 0; i < pairCount; i++) {
      linkCallToChild(remainingCalls[i], stillUnlinkedChildren[i]);
    }
  }

  return children.map((child) => {
    const spawnCallId = spawnCallIdByChildId.get(child.sessionId);
    const linkedCall = linkedCallByChildId.get(child.sessionId);
    const callMeta =
      (linkedCall ? parent.subagentCallMetaByNodeId.get(linkedCall.id) : undefined) ??
      (spawnCallId ? parent.subagentCallMetaByCallId.get(spawnCallId) : undefined);

    const role = callMeta?.role ?? 'subagent';
    const task =
      callMeta?.task ??
      (child.title !== child.sessionId && !isDefaultOpencodeTitle(child.title)
        ? child.title
        : undefined);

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
    const nested = buildSubagentRefs(child, childrenByParentId, nextSeen);

    return {
      id: child.sessionId,
      role,
      ...(task !== undefined ? { task } : {}),
      ...(spawnCallId !== undefined ? { spawnCallId } : {}),
      mtimeMs: child.mtimeMs,
      graph: toRawGraph(child, nested),
    };
  });
}

/**
 * Creates the built-in OpenCode adapter plugin supporting v2 SQLite
 * (`session_v2` / `session_message`), v1 SQLite (`session` / `message` / `part`),
 * and legacy `storage/` JSON files.
 */
export function createOpencodePlugin(opts?: OpencodePluginOptions): AgentPlugin {
  const resolveLocations = () => {
    const dataDir = opts?.rootDir ?? defaultOpencodeDir();
    const dbPath = resolveOpencodeDbPath(dataDir, opts?.dbPath, opts?.rootDir === undefined);
    return { dataDir, dbPath };
  };

  async function loadAllParsed(): Promise<{
    mainSessions: ParsedOpencodeSession[];
    childrenByParentId: Map<string, ParsedOpencodeSession[]>;
  }> {
    const { dataDir, dbPath } = resolveLocations();
    const allSessions = (await fileExists(dbPath))
      ? await loadSessionsFromSqlite(dbPath)
      : await loadSessionsFromStorageJson(dataDir);

    const mainSessions: ParsedOpencodeSession[] = [];
    const childrenByParentId = new Map<string, ParsedOpencodeSession[]>();

    for (const session of allSessions) {
      if (session.parentId.length > 0) {
        const list = childrenByParentId.get(session.parentId) ?? [];
        list.push(session);
        childrenByParentId.set(session.parentId, list);
      } else {
        mainSessions.push(session);
      }
    }

    return { mainSessions, childrenByParentId };
  }

  return {
    id: 'opencode',
    displayName: 'OpenCode',
    version: PARSER_VERSION,

    async detect(): Promise<boolean> {
      const { dataDir, dbPath } = resolveLocations();
      if (await fileExists(dbPath)) {
        return true;
      }
      return dirExists(path.join(dataDir, 'storage'));
    },

    async listSessions(listOpts?: ListOptions): Promise<SessionSummary[]> {
      const { mainSessions, childrenByParentId } = await loadAllParsed();
      const summaries: SessionSummary[] = mainSessions.map((session) => {
        const children = childrenByParentId.get(session.sessionId) ?? [];
        return {
          id: session.sessionId,
          agent: 'opencode',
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
        'opencode',
        mainSessions.flatMap((s) =>
          s.projectId && s.cwd.trim().length > 0 ? [s.cwd] : [],
        ),
      );
    },

    async parseSession(sessionId: string): Promise<RawSessionGraph> {
      const { mainSessions, childrenByParentId } = await loadAllParsed();
      const root = mainSessions.find((s) => s.sessionId === sessionId);
      if (!root) {
        throw new Error(`OpenCode session "${sessionId}" not found`);
      }
      const subagents = buildSubagentRefs(
        root,
        childrenByParentId,
        new Set([root.sessionId]),
      );
      return toRawGraph(root, subagents);
    },
  };
}
