import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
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
import { parseJsonlText } from './shared/jsonl.js';
import {
  asNumber,
  asString,
  asStringAllowEmpty,
  buildMalformedLoss,
  collectReasoningText,
  countPendingCalls,
  cwdBasename,
  dirExists,
  extractShellAndWorkdir,
  filterAndSortSessions,
  isRecord,
  linkParentCallsToChildren,
  normalizeTimestamp,
  serializeArguments,
  stringifyOutput,
  truncateTitle,
} from './shared/utils.js';

const PARSER_VERSION = '1.0.0';
const DSH_FILENAME_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/;

export interface DshPluginOptions {
  rootDir?: string;
}

interface ParsedDshSession {
  sessionId: string;
  cwd: string;
  projectId?: string;
  projectName?: string;
  title: string;
  forkOf?: string;
  parentSession?: string;
  isSubagent: boolean;
  role?: string;
  explicitRole?: string;
  startedAt?: string;
  updatedAt?: string;
  mtimeMs: number;
  fileSize: number;
  sourcePath: string;
  hasCompaction: boolean;
  nodes: RawNode[];
  catalogByChildId: Map<string, { role?: string; task?: string }>;
  spawnCallIdByChildId: Map<string, string>;
  usage?: UsageStats;
  losses: LossEntry[];
}

function defaultDshRoot(): string {
  const dshHome = process.env.DSH_HOME?.trim();
  if (dshHome && dshHome.length > 0) {
    return path.join(dshHome, 'sessions');
  }
  return path.join(os.homedir(), '.dsh', 'sessions');
}

async function listSubdirs(parentDir: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(parentDir, { withFileTypes: true });
  } catch {
    return [];
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const dirs: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(parentDir, entry.name);
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try {
        isDir = (await stat(fullPath)).isDirectory();
      } catch {
        continue;
      }
    }
    if (isDir) {
      dirs.push(fullPath);
    }
  }
  return dirs;
}

interface SelectedSessionFile {
  filePath: string;
  mtimeMs: number;
  size: number;
  isZstd: boolean;
}

async function pickLatestSessionFile(sessionDir: string): Promise<SelectedSessionFile | undefined> {
  let entries;
  try {
    entries = await readdir(sessionDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  let best: SelectedSessionFile | undefined;
  let bestGen = -1;

  for (const entry of entries) {
    const match = entry.name.match(DSH_FILENAME_RE);
    if (!match) continue;

    const fullPath = path.join(sessionDir, entry.name);
    let st;
    try {
      st = await stat(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    const gen = match[1] ? Number.parseInt(match[1], 10) : 0;
    if (gen < bestGen || (gen === bestGen && best && st.mtimeMs <= best.mtimeMs)) {
      continue;
    }
    bestGen = gen;
    best = {
      filePath: fullPath,
      mtimeMs: st.mtimeMs,
      size: st.size,
      isZstd: Boolean(match[2]),
    };
  }

  return best;
}

function extractDshContentText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') {
        if (block.length > 0) parts.push(block);
        continue;
      }
      if (!isRecord(block)) continue;
      const bType = asString(block.type);
      if (bType === 'thinking' || bType === 'reasoning') {
        continue;
      }
      const text = asStringAllowEmpty(block.text);
      if (text !== undefined && text.length > 0) {
        parts.push(text);
      }
    }
    return parts.join('\n');
  }
  if (isRecord(content)) {
    return asStringAllowEmpty(content.text) ?? asStringAllowEmpty(content.content) ?? '';
  }
  return '';
}

function extractDshThinking(
  data: Record<string, unknown>,
  msg?: Record<string, unknown>,
): string {
  const blockReasonings: unknown[] = [];
  const collectFromBlocks = (content: unknown) => {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (!isRecord(block)) continue;
      const bType = asString(block.type);
      if (bType === 'thinking' || bType === 'reasoning') {
        blockReasonings.push(block.thinking ?? block.reasoning ?? block.text);
      }
    }
  };
  collectFromBlocks(data.content);
  if (msg) {
    collectFromBlocks(msg.content);
  }
  return collectReasoningText(
    data.thinking,
    data.reasoning,
    msg?.thinking,
    msg?.reasoning,
    ...blockReasonings,
  );
}

function formatDshContextNotice(
  source: Record<string, unknown> | undefined,
  text: string,
): { text: string; rawType: string } {
  const sourceKind = source ? asString(source.kind) : undefined;
  const sourceName = source ? asString(source.name) : undefined;
  const kindLabel = sourceKind ?? 'system';
  const prefix =
    kindLabel === 'skill-invocation'
      ? sourceName
        ? `[技能调用 · ${sourceName}]`
        : '[技能调用]'
      : `[上下文注入 · ${kindLabel}]`;
  return {
    text: `${prefix}\n${text}`,
    rawType: sourceKind ? `user/message:${sourceKind}` : 'user/message:system',
  };
}

function extractDshMaxShadowedSeq(data: Record<string, unknown>): number | undefined {
  let maxSeq: number | undefined;
  if (Array.isArray(data.shadowedSeqs)) {
    for (const item of data.shadowedSeqs) {
      const n = asNumber(item);
      if (n !== undefined && (maxSeq === undefined || n > maxSeq)) {
        maxSeq = n;
      }
    }
  }
  if (Array.isArray(data.shadowedRange) && data.shadowedRange.length >= 2) {
    const end = asNumber(data.shadowedRange[1]);
    if (end !== undefined && (maxSeq === undefined || end > maxSeq)) {
      maxSeq = end;
    }
  } else if (isRecord(data.shadowedRange)) {
    const end =
      asNumber(data.shadowedRange.endSeq) ??
      asNumber(data.shadowedRange.toSeq) ??
      asNumber(data.shadowedRange.end) ??
      asNumber(data.shadowedRange.to);
    if (end !== undefined && (maxSeq === undefined || end > maxSeq)) {
      maxSeq = end;
    }
  }
  return maxSeq;
}

function extractDshCallId(
  data: Record<string, unknown>,
  msg?: Record<string, unknown>,
): string | undefined {
  const msgSource = msg && isRecord(msg.source) ? msg.source : undefined;
  return (
    asString(data.callId) ??
    asString(data.call_id) ??
    asString(data.toolCallId) ??
    (msg
      ? asString(msg.toolCallId) ??
        asString(msg.tool_call_id) ??
        asString(msg.callId) ??
        asString(msg.call_id)
      : undefined) ??
    (msgSource ? asString(msgSource.callId) ?? asString(msgSource.call_id) : undefined) ??
    asString(data.id)
  );
}

async function readDshText(
  selected: SelectedSessionFile,
): Promise<{ text?: string; zstdError?: string }> {
  if (!selected.isZstd) {
    const text = await readFile(selected.filePath, 'utf8');
    return { text };
  }

  const decompress = (zlib as unknown as { zstdDecompressSync?: (buf: Buffer) => Buffer })
    .zstdDecompressSync;
  if (typeof decompress !== 'function') {
    return { zstdError: 'Node zlib.zstdDecompressSync is unavailable in this runtime' };
  }

  try {
    const compressed = await readFile(selected.filePath);
    const plain = decompress(compressed);
    return { text: plain.toString('utf8') };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { zstdError: `Failed to decompress zstd session file: ${reason}` };
  }
}

async function parseDshSessionDir(sessionDir: string): Promise<ParsedDshSession | undefined> {
  const selected = await pickLatestSessionFile(sessionDir);
  if (!selected) {
    return undefined;
  }

  const fallbackId = path.basename(sessionDir);
  const { text, zstdError } = await readDshText(selected);
  if (zstdError !== undefined || text === undefined) {
    const isoMtime = new Date(selected.mtimeMs).toISOString();
    return {
      sessionId: fallbackId,
      cwd: '',
      title: fallbackId,
      isSubagent: false,
      updatedAt: isoMtime,
      mtimeMs: selected.mtimeMs,
      fileSize: selected.size,
      sourcePath: selected.filePath,
      hasCompaction: false,
      nodes: [],
      catalogByChildId: new Map(),
      spawnCallIdByChildId: new Map(),
      losses: [
        {
          stage: 'parse',
          code: 'ZSTD_UNSUPPORTED',
          message: zstdError ?? 'Unable to decompress .jsonl.zstd session file',
        },
      ],
    };
  }

  const { lines, malformedCount } = parseJsonlText(text);
  const nodes: RawNode[] = [];
  const emittedSeqNodes: { seq: number; id: string }[] = [];
  const callNodeByCallId = new Map<string, RawNode>();
  const catalogByChildId = new Map<string, { role?: string; task?: string }>();
  const spawnCallIdByChildId = new Map<string, string>();
  let lastSubagentCallNode: RawNode | undefined;
  let seq = 0;
  const nextId = () => `dsh-${++seq}`;
  const pushNode = (node: RawNode, seqVal: number | undefined) => {
    nodes.push(node);
    if (seqVal !== undefined) {
      emittedSeqNodes.push({ seq: seqVal, id: node.id });
    }
  };

  let sessionId = fallbackId;
  let cwd = '';
  let formatVersion = 1;
  let parentSession: string | undefined;
  let delegationDepth = 0;
  let seedLength = 0;
  let isSeeded = false;
  let isSubagent = false;
  let role: string | undefined;
  let forkOf: string | undefined;

  let namedTitle = '';
  let firstUserTitle = '';
  let startedAt: string | undefined;
  let updatedAt: string | undefined;

  let hasCompaction = false;
  let hasUsage = false;
  let totalUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

  let startIndex = 0;
  if (lines.length > 0 && lines[0].value.type === 'session') {
    const head = lines[0].value;
    sessionId = asString(head.id) ?? fallbackId;
    cwd = asString(head.cwd) ?? '';
    formatVersion = asNumber(head.version) ?? 1;
    startedAt = normalizeTimestamp(head.createdAt);
    parentSession = asString(head.parentSession);
    delegationDepth = asNumber(head.delegationDepth) ?? 0;
    seedLength = asNumber(head.seedLength) ?? 0;
    isSeeded = head.isSeeded === true;
    role = asString(head.role);

    isSubagent = Boolean(parentSession && delegationDepth >= 1);
    if (!isSubagent && parentSession && (isSeeded || seedLength > 0)) {
      forkOf = parentSession;
    }
    startIndex = 1;
  }

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i].value;
    const eventType = asString(line.type) ?? '';
    const time = normalizeTimestamp(line.time);
    const seqNum = asNumber(line.seq);
    if (time) {
      if (!startedAt) startedAt = time;
      updatedAt = time;
    }

    const data = isRecord(line.data) ? line.data : {};

    if (eventType === 'session/title') {
      const candidate = asString(data.title);
      if (candidate) {
        namedTitle = truncateTitle(candidate);
      }
      continue;
    }

    if (eventType === 'session/end-seed') {
      if (!isSubagent && parentSession && !forkOf) {
        forkOf = parentSession;
      }
      if (data.inherited !== false) {
        // Inherited seed events before this marker belong to the source session.
        totalUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        hasUsage = false;
        pushNode(
          {
            id: nextId(),
            kind: 'notice',
            ...(time !== undefined ? { time } : {}),
            text: 'Inherited seed history boundary',
            rawType: 'session/end-seed',
          },
          seqNum,
        );
      }
      continue;
    }

    if (eventType === 'system/message') {
      const msg = isRecord(data.message) ? data.message : undefined;
      const sysText = extractDshContentText(
        msg?.content ?? msg?.text ?? data.content ?? data.text,
      ).trim();
      if (sysText) {
        const roleLabel =
          (msg ? asString(msg.role) : undefined) ?? asString(data.role) ?? 'system';
        pushNode(
          {
            id: nextId(),
            kind: 'notice',
            ...(time !== undefined ? { time } : {}),
            text: `[系统提示词 · ${roleLabel}]\n${sysText}`,
            rawType: 'system/message',
          },
          seqNum,
        );
      }
      continue;
    }

    if (eventType === 'user/message') {
      const msg = isRecord(data.message) ? data.message : undefined;
      const source = isRecord(data.source)
        ? data.source
        : msg && isRecord(msg.source)
          ? msg.source
          : undefined;
      const msgText = extractDshContentText(
        data.content ?? data.text ?? msg?.content ?? msg?.text,
      ).trim();
      if (!msgText) continue;

      const sourceKind = source ? asString(source.kind) : undefined;
      if (sourceKind === 'user') {
        if (!firstUserTitle) {
          firstUserTitle = truncateTitle(msgText);
        }
        pushNode(
          {
            id: nextId(),
            kind: 'user',
            ...(time !== undefined ? { time } : {}),
            text: msgText,
            rawType: 'user/message',
          },
          seqNum,
        );
      } else {
        const notice = formatDshContextNotice(source, msgText);
        pushNode(
          {
            id: nextId(),
            kind: 'notice',
            ...(time !== undefined ? { time } : {}),
            text: notice.text,
            rawType: notice.rawType,
          },
          seqNum,
        );
      }
      continue;
    }

    if (eventType === 'assistant/message') {
      const msg = isRecord(data.message) ? data.message : undefined;
      const msgText = extractDshContentText(
        msg?.content ?? msg?.text ?? data.content ?? data.text,
      ).trim();
      const thinking = extractDshThinking(data, msg);
      if (msgText || thinking) {
        pushNode(
          {
            id: nextId(),
            kind: 'assistant',
            ...(time !== undefined ? { time } : {}),
            text: msgText,
            ...(thinking ? { thinking } : {}),
            rawType: 'assistant/message',
          },
          seqNum,
        );
      }

      const rawUsage = isRecord(data.usage)
        ? data.usage
        : msg && isRecord(msg.usage)
          ? msg.usage
          : undefined;
      const isPreV2Seeded =
        formatVersion < 2 && seedLength > 0 && seqNum !== undefined && seqNum < seedLength;
      if (!isPreV2Seeded && rawUsage) {
        const u = rawUsage;
        const inTok = asNumber(u.inputTokens) ?? asNumber(u.input_tokens) ?? 0;
        const outTok = asNumber(u.outputTokens) ?? asNumber(u.output_tokens) ?? 0;
        const cacheReadTok =
          asNumber(u.cacheReadTokens) ?? asNumber(u.cache_read_tokens) ?? 0;
        const cacheWriteTok =
          asNumber(u.cacheWriteTokens) ?? asNumber(u.cache_write_tokens) ?? 0;
        totalUsage.input += inTok;
        totalUsage.output += outTok;
        totalUsage.cacheRead += cacheReadTok;
        totalUsage.cacheWrite += cacheWriteTok;
        hasUsage = true;
      }
      continue;
    }

    if (eventType === 'tool/call') {
      const msg = isRecord(data.message) ? data.message : undefined;
      const name = asString(data.name) ?? (msg ? asString(msg.name) : undefined);
      const callId = extractDshCallId(data, msg);
      const argsRaw = serializeArguments(
        data.arguments ?? data.args ?? msg?.arguments ?? msg?.args,
      );
      const { shell, workdir } = extractShellAndWorkdir(name, argsRaw);
      const callNode: RawNode = {
        id: nextId(),
        kind: 'call',
        ...(time !== undefined ? { time } : {}),
        ...(name !== undefined ? { toolRaw: name } : {}),
        ...(argsRaw.length > 0 ? { input: argsRaw } : {}),
        ...(shell !== undefined ? { shell } : {}),
        ...(workdir !== undefined ? { workdir } : {}),
        ...(callId !== undefined ? { callId } : {}),
        rawType: 'tool/call',
      };
      pushNode(callNode, seqNum);
      if (callId) {
        callNodeByCallId.set(callId, callNode);
      }
      if (
        name &&
        (/^(?:subagent|subagent_fork)$/i.test(name.trim()) ||
          /subagent|delegate|spawn/i.test(name))
      ) {
        lastSubagentCallNode = callNode;
      }
      continue;
    }

    if (eventType === 'subagent/catalog') {
      const childId = asString(data.childId) ?? asString(data.child_id);
      if (!childId) continue;

      const catalogRole = asString(data.name) ?? asString(data.role);
      const catalogTask = asString(data.label) ?? asString(data.task);
      const prevMeta = catalogByChildId.get(childId);
      catalogByChildId.set(childId, {
        ...(prevMeta?.role !== undefined || catalogRole !== undefined
          ? { role: catalogRole ?? prevMeta?.role }
          : {}),
        ...(prevMeta?.task !== undefined || catalogTask !== undefined
          ? { task: catalogTask ?? prevMeta?.task }
          : {}),
      });

      const explicitCallId =
        asString(data.callId) ?? asString(data.call_id) ?? asString(data.toolCallId);
      const targetCall =
        (explicitCallId ? callNodeByCallId.get(explicitCallId) : undefined) ??
        lastSubagentCallNode;
      if (targetCall) {
        targetCall.subagentId ??= childId;
        const nextIds = new Set(targetCall.subagentIds ?? []);
        if (targetCall.subagentId) nextIds.add(targetCall.subagentId);
        nextIds.add(childId);
        targetCall.subagentIds = [...nextIds];
        if (targetCall.callId && !spawnCallIdByChildId.has(childId)) {
          spawnCallIdByChildId.set(childId, targetCall.callId);
        }
      }
      continue;
    }

    if (eventType === 'tool/result') {
      const msg = isRecord(data.message) ? data.message : undefined;
      const callId = extractDshCallId(data, msg);
      const output = stringifyOutput(
        data.output ?? data.result ?? data.content ?? msg?.output ?? msg?.result ?? msg?.content,
      );
      const isError = Boolean(data.isError ?? data.is_error ?? msg?.isError ?? msg?.is_error);
      pushNode(
        {
          id: nextId(),
          kind: 'result',
          ...(time !== undefined ? { time } : {}),
          ...(callId !== undefined ? { callId } : {}),
          result: output,
          isError,
          rawType: 'tool/result',
        },
        seqNum,
      );
      continue;
    }

    if (eventType === 'compaction/summary') {
      hasCompaction = true;
      const compactSummary =
        extractDshContentText(data.summary).trim() ||
        (typeof data.rawOutput === 'string'
          ? data.rawOutput.trim()
          : extractDshContentText(data.rawOutput).trim()) ||
        asString(data.text)?.trim() ||
        'Earlier conversation history was compacted.';

      const maxShadowedSeq = extractDshMaxShadowedSeq(data);
      let compactShadowUntilId: string | undefined;
      if (maxShadowedSeq !== undefined) {
        for (let j = emittedSeqNodes.length - 1; j >= 0; j--) {
          if (emittedSeqNodes[j].seq <= maxShadowedSeq) {
            compactShadowUntilId = emittedSeqNodes[j].id;
            break;
          }
        }
      }

      pushNode(
        {
          id: nextId(),
          kind: 'compact',
          ...(time !== undefined ? { time } : {}),
          compactSummary,
          ...(compactShadowUntilId !== undefined ? { compactShadowUntilId } : {}),
          rawType: 'compaction/summary',
        },
        seqNum,
      );
    }
  }

  return {
    sessionId,
    cwd,
    title: namedTitle || firstUserTitle || sessionId,
    ...(forkOf !== undefined ? { forkOf } : {}),
    ...(parentSession !== undefined ? { parentSession } : {}),
    isSubagent,
    ...(role !== undefined ? { role, explicitRole: role } : isSubagent ? { role: 'subagent' } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    updatedAt: updatedAt ?? startedAt ?? new Date(selected.mtimeMs).toISOString(),
    mtimeMs: selected.mtimeMs,
    fileSize: selected.size,
    sourcePath: selected.filePath,
    hasCompaction,
    nodes,
    catalogByChildId,
    spawnCallIdByChildId,
    ...(hasUsage ? { usage: { total: totalUsage } } : {}),
    losses: buildMalformedLoss(malformedCount),
  };
}

interface DshWorkspaceState {
  projects: ProjectInfo[];
  projectBySessionId: Map<string, { projectId: string; projectName: string }>;
}

async function readDshWorkspaceState(rootDir: string): Promise<DshWorkspaceState> {
  const cleanRoot = rootDir.replace(/[\\/]+$/, '') || rootDir;
  const dshHome = path.basename(cleanRoot) === 'sessions' ? path.dirname(cleanRoot) : cleanRoot;
  const workspacePath = path.join(dshHome, 'storages', 'workspace.json');

  const projects: ProjectInfo[] = [];
  const projectBySessionId = new Map<string, { projectId: string; projectName: string }>();

  let parsed: unknown;
  try {
    const raw = await readFile(workspacePath, 'utf8');
    parsed = JSON.parse(raw);
  } catch {
    return { projects, projectBySessionId };
  }

  if (!isRecord(parsed)) {
    return { projects, projectBySessionId };
  }

  const orderById = new Map<string, number>();
  const globalObj = isRecord(parsed.global) ? parsed.global : undefined;
  if (globalObj && Array.isArray(globalObj.workspaceIds)) {
    for (const entry of globalObj.workspaceIds) {
      if (typeof entry === 'string' && entry.length > 0 && !orderById.has(entry)) {
        orderById.set(entry, orderById.size);
      }
    }
  }

  const tablesObj = isRecord(parsed.tables) ? parsed.tables : undefined;
  const workspacesObj =
    tablesObj && isRecord(tablesObj.workspaces) ? tablesObj.workspaces : undefined;
  if (!workspacesObj) {
    return { projects, projectBySessionId };
  }

  const entries: { info: ProjectInfo; sessionIds: unknown[] }[] = [];
  for (const [wsId, wsVal] of Object.entries(workspacesObj)) {
    if (!isRecord(wsVal)) continue;
    const wsPath = asString(wsVal.path)?.trim() ?? '';
    const title = asString(wsVal.title)?.trim() ?? '';
    const name = title || (wsPath ? cwdBasename(wsPath) : '') || wsId;
    const order = orderById.get(wsId);
    const info: ProjectInfo = {
      id: wsId,
      agent: 'dsh',
      name,
      ...(wsPath ? { rootPaths: [wsPath] } : {}),
      ...(order !== undefined ? { order } : {}),
    };
    entries.push({
      info,
      sessionIds: Array.isArray(wsVal.sessionIds) ? wsVal.sessionIds : [],
    });
  }

  entries.sort((a, b) => {
    const oa = a.info.order ?? Number.POSITIVE_INFINITY;
    const ob = b.info.order ?? Number.POSITIVE_INFINITY;
    if (oa !== ob) return oa - ob;
    return a.info.name.localeCompare(b.info.name);
  });

  for (const { info, sessionIds } of entries) {
    projects.push(info);
    for (const sid of sessionIds) {
      if (typeof sid === 'string' && sid.length > 0 && !projectBySessionId.has(sid)) {
        projectBySessionId.set(sid, { projectId: info.id, projectName: info.name });
      }
    }
  }

  return { projects, projectBySessionId };
}

function toRawGraph(parsed: ParsedDshSession, subagents: RawSubagentRef[]): RawSessionGraph {
  return {
    meta: {
      agent: 'dsh',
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

function buildSubagentRefs(
  parentId: string,
  byId: ReadonlyMap<string, ParsedDshSession>,
  childrenByParent: ReadonlyMap<string, ParsedDshSession[]>,
  seenIds: ReadonlySet<string>,
): RawSubagentRef[] {
  const children = childrenByParent.get(parentId) ?? [];
  const parent = byId.get(parentId);
  const spawnCallIdByChildId = parent
    ? linkParentCallsToChildren(
        parent.nodes,
        children.map((c) => c.sessionId),
      )
    : new Map<string, string>();
  if (parent) {
    for (const [childId, callId] of parent.spawnCallIdByChildId) {
      if (!spawnCallIdByChildId.has(childId)) {
        spawnCallIdByChildId.set(childId, callId);
      }
    }
  }
  return children.map((child) => {
    const catalogMeta = parent?.catalogByChildId.get(child.sessionId);
    const resolvedRole = child.explicitRole ?? catalogMeta?.role ?? child.role;
    const task =
      catalogMeta?.task ?? (child.title !== child.sessionId ? child.title : undefined);
    const spawnCallId = spawnCallIdByChildId.get(child.sessionId);

    if (seenIds.has(child.sessionId)) {
      return {
        id: child.sessionId,
        ...(resolvedRole !== undefined ? { role: resolvedRole } : {}),
        ...(task !== undefined ? { task } : {}),
        ...(spawnCallId !== undefined ? { spawnCallId } : {}),
        mtimeMs: child.mtimeMs,
        parseError: `Cyclic parent reference detected for session ${child.sessionId}`,
      };
    }

    const nextSeen = new Set(seenIds);
    nextSeen.add(child.sessionId);
    const nested = buildSubagentRefs(child.sessionId, byId, childrenByParent, nextSeen);

    return {
      id: child.sessionId,
      ...(resolvedRole !== undefined ? { role: resolvedRole } : {}),
      ...(task !== undefined ? { task } : {}),
      ...(spawnCallId !== undefined ? { spawnCallId } : {}),
      mtimeMs: child.mtimeMs,
      graph: toRawGraph(child, nested),
    };
  });
}

/**
 * Creates the built-in DeepSeek Harness (`dsh`) adapter plugin.
 */
export function createDshPlugin(opts?: DshPluginOptions): AgentPlugin {
  const rootDir = opts?.rootDir ?? defaultDshRoot();

  async function loadAllParsed(): Promise<{
    byId: Map<string, ParsedDshSession>;
    childrenByParent: Map<string, ParsedDshSession[]>;
  }> {
    if (!(await dirExists(rootDir))) {
      return { byId: new Map(), childrenByParent: new Map() };
    }

    const [projectDirs, wsState] = await Promise.all([
      listSubdirs(rootDir),
      readDshWorkspaceState(rootDir),
    ]);
    const sessionDirsNested = await Promise.all(projectDirs.map((p) => listSubdirs(p)));
    const sessionDirs = sessionDirsNested.flat();

    const parsedList = await Promise.all(sessionDirs.map((dir) => parseDshSessionDir(dir)));
    const byId = new Map<string, ParsedDshSession>();

    for (const parsed of parsedList) {
      if (!parsed) continue;
      const existing = byId.get(parsed.sessionId);
      if (!existing || parsed.mtimeMs > existing.mtimeMs) {
        byId.set(parsed.sessionId, parsed);
      }
    }

    for (const session of byId.values()) {
      const assigned = wsState.projectBySessionId.get(session.sessionId);
      if (assigned) {
        session.projectId = assigned.projectId;
        session.projectName = assigned.projectName;
      }
    }

    const childrenByParent = new Map<string, ParsedDshSession[]>();
    for (const session of byId.values()) {
      if (session.isSubagent && session.parentSession) {
        const list = childrenByParent.get(session.parentSession) ?? [];
        list.push(session);
        childrenByParent.set(session.parentSession, list);
      }
    }

    return { byId, childrenByParent };
  }

  return {
    id: 'dsh',
    displayName: 'DeepSeek Harness',
    version: PARSER_VERSION,

    async detect(): Promise<boolean> {
      return dirExists(rootDir);
    },

    async listSessions(listOpts?: ListOptions): Promise<SessionSummary[]> {
      const { byId, childrenByParent } = await loadAllParsed();
      const summaries: SessionSummary[] = [];

      for (const session of byId.values()) {
        if (session.isSubagent) {
          continue;
        }
        const children = childrenByParent.get(session.sessionId) ?? [];
        summaries.push({
          id: session.sessionId,
          agent: 'dsh',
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
      const { projects } = await readDshWorkspaceState(rootDir);
      return projects;
    },

    async parseSession(sessionId: string): Promise<RawSessionGraph> {
      const { byId, childrenByParent } = await loadAllParsed();
      const root = byId.get(sessionId);
      if (!root) {
        throw new Error(`DSH session "${sessionId}" not found under ${rootDir}`);
      }
      const subagents = buildSubagentRefs(
        root.sessionId,
        byId,
        childrenByParent,
        new Set([root.sessionId]),
      );
      return toRawGraph(root, subagents);
    },
  };
}
