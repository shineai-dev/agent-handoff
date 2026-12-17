import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentPlugin,
  AssetRef,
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
import {
  asNumber,
  asString,
  asStringAllowEmpty,
  buildMalformedLoss,
  collectFulfilled,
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
  resolveDistinctExistingDirs,
  serializeArguments,
  stringifyOutput,
  truncateTitle,
  walkJsonlFiles,
} from './shared/utils.js';

const PARSER_VERSION = '1.0.0';
const ID_PREFIX = 'pi';
const PI_SUBAGENT_TOOL_RE =
  /^(?:subagent|delegate|task|spawn_agent|invoke_subagent|run_subagent|call_agent)$/i;

export interface PiPluginOptions {
  rootDir?: string;
  sessionDir?: string;
}

interface PiUsageBucket {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface PiSubagentCallMeta {
  role?: string;
  task?: string;
  prompt?: string;
}

interface ParsedPiFile {
  sessionId: string;
  stemPath: string;
  isNamedSubagentFile: boolean;
  cwd: string;
  projectId?: string;
  projectName?: string;
  title: string;
  hasExplicitTitle: boolean;
  firstUserText?: string;
  parentSessionRaw?: string;
  forkOf?: string;
  startedAt?: string;
  updatedAt?: string;
  mtimeMs: number;
  fileSize: number;
  sourcePath: string;
  hasCompaction: boolean;
  nodes: RawNode[];
  subagentCallMetaByNodeId: Map<string, PiSubagentCallMeta>;
  subagentCallMetaByCallId: Map<string, PiSubagentCallMeta>;
  resultSessionFilesByCallId: Map<string, string[]>;
  usage?: UsageStats;
  losses: LossEntry[];
}

function expandHome(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(1));
  }
  return trimmed;
}

function defaultPiDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  if (envDir && envDir.length > 0) {
    return expandHome(envDir);
  }
  return path.join(os.homedir(), '.pi', 'agent');
}

function normalizePathKey(p: string): string {
  const cleaned = path.resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function parseJsoncObject(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    const stripped = raw
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    try {
      const parsed: unknown = JSON.parse(stripped);
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
}

async function readPiSettingsSessionDir(
  piDir: string,
  useEnv = true,
): Promise<string | undefined> {
  const envSessionDir = useEnv ? process.env.PI_CODING_AGENT_SESSION_DIR?.trim() : undefined;
  if (envSessionDir && envSessionDir.length > 0) {
    return expandHome(envSessionDir);
  }
  try {
    const raw = await readFile(path.join(piDir, 'settings.json'), 'utf8');
    const obj = parseJsoncObject(raw);
    const dir = obj ? asString(obj.sessionDir) : undefined;
    return dir ? expandHome(dir) : undefined;
  } catch {
    return undefined;
  }
}

async function readPiSubagentSessionDir(piDir: string): Promise<string | undefined> {
  try {
    const raw = await readFile(
      path.join(piDir, 'extensions', 'subagent', 'config.json'),
      'utf8',
    );
    const obj = parseJsoncObject(raw);
    const dir = obj ? asString(obj.defaultSessionDir) : undefined;
    if (!dir) return undefined;
    const expanded = expandHome(dir);
    return path.isAbsolute(expanded) ? path.normalize(expanded) : undefined;
  } catch {
    return undefined;
  }
}

function derivePiFileId(filePath: string): string | undefined {
  const base = path.basename(filePath);
  if (!base.toLowerCase().endsWith('.jsonl')) return undefined;
  const stem = base.slice(0, -'.jsonl'.length);
  if (stem === 'session') return undefined;
  const idx = stem.indexOf('_');
  if (idx === -1 || idx + 1 >= stem.length) {
    return undefined;
  }
  return stem.slice(idx + 1);
}

function extFromMimeType(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  return 'bin';
}

function extractPiText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return stringifyOutput(content);
  }
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === 'string') {
      if (item.length > 0) parts.push(item);
      continue;
    }
    if (!isRecord(item)) continue;
    const type = asString(item.type);
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      const text = asStringAllowEmpty(item.text);
      if (text !== undefined && text.length > 0) {
        parts.push(text);
      }
    }
  }
  return parts.join('\n');
}

function parsePiUsage(raw: Record<string, unknown>): PiUsageBucket {
  return {
    input: asNumber(raw.input) ?? asNumber(raw.input_tokens) ?? 0,
    output: asNumber(raw.output) ?? asNumber(raw.output_tokens) ?? 0,
    cacheRead: asNumber(raw.cacheRead) ?? asNumber(raw.cache_read_input_tokens) ?? 0,
    cacheWrite: asNumber(raw.cacheWrite) ?? asNumber(raw.cache_creation_input_tokens) ?? 0,
  };
}

function extractPiSubagentCallMeta(
  toolName: string | undefined,
  rawArgs: unknown,
  serializedInput: string,
): PiSubagentCallMeta | undefined {
  const trimmedName = toolName?.trim() ?? '';
  if (!PI_SUBAGENT_TOOL_RE.test(trimmedName) && !/subagent|delegate/i.test(trimmedName)) {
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

  const role =
    asString(argsObj.agent)?.trim() ||
    asString(argsObj.role)?.trim() ||
    asString(argsObj.subagent_type)?.trim() ||
    asString(argsObj.description)?.trim() ||
    undefined;
  const prompt =
    asString(argsObj.task)?.trim() ||
    asString(argsObj.prompt)?.trim() ||
    asString(argsObj.description)?.trim() ||
    undefined;
  const task =
    asString(argsObj.task)?.trim() ||
    asString(argsObj.description)?.trim() ||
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

function extractResultSessionFiles(msg: Record<string, unknown>): string[] {
  const details = isRecord(msg.details) ? msg.details : undefined;
  if (!details || !Array.isArray(details.results)) {
    return [];
  }
  const files: string[] = [];
  for (const item of details.results) {
    if (!isRecord(item)) continue;
    const sf = asString(item.sessionFile)?.trim();
    if (sf) {
      files.push(sf);
    }
  }
  return files;
}

async function parsePiFile(
  filePath: string,
  subagentDirKeys: ReadonlySet<string>,
): Promise<ParsedPiFile> {
  const st = await stat(filePath);
  const stemPath = filePath.replace(/\.jsonl$/i, '');
  const isNamedSubagentFile = path.basename(filePath) === 'session.jsonl';
  const fallbackId = derivePiFileId(filePath) ?? path.basename(stemPath);

  const { lines, malformedCount } = await readJsonlSafe(filePath);

  let sessionId = fallbackId;
  let cwd = '';
  let parentSessionRaw: string | undefined;
  let namedTitle = '';
  let headerTitle = '';
  let firstUserTitle = '';
  let firstUserText: string | undefined;
  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  let hasCompaction = false;

  const nodes: RawNode[] = [];
  let seq = 0;
  let imgSeq = 0;
  const nextId = () => String(++seq);

  const hasAnyRawParentId = lines.some(
    ({ value }) => asString(value.type) !== 'session' && asString(value.parentId) !== undefined,
  );
  const rawParentById = new Map<string, string | undefined>();
  const emittedNodeIdByRawId = new Map<string, string>();
  const firstEmittedNodeIdByRawId = new Map<string, string>();
  const rawLineIdxById = new Map<string, number>();
  const firstEmittedLineIdx: { nodeId: string; lineIdx: number }[] = [];
  const usedNodeIds = new Set<string>();
  const nodeById = new Map<string, RawNode>();
  const subagentCallMetaByNodeId = new Map<string, PiSubagentCallMeta>();
  const subagentCallMetaByCallId = new Map<string, PiSubagentCallMeta>();
  const resultSessionFilesByCallId = new Map<string, string[]>();

  let lastEmittedNodeId: string | undefined;
  const usageBuckets: PiUsageBucket[] = [];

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

  const resolveShadowUntilId = (firstKeptEntryId: string): string | undefined => {
    let keptNodeId = firstEmittedNodeIdByRawId.get(firstKeptEntryId);
    if (!keptNodeId) {
      const targetLineIdx = rawLineIdxById.get(firstKeptEntryId);
      if (targetLineIdx !== undefined) {
        const entry = firstEmittedLineIdx.find((e) => e.lineIdx >= targetLineIdx);
        keptNodeId = entry?.nodeId;
      }
    }
    if (!keptNodeId) {
      return undefined;
    }

    const idx = nodes.findIndex((n) => n.id === keptNodeId);
    if (idx === -1) {
      return undefined;
    }
    if (hasAnyRawParentId && nodes[idx].parentId !== undefined) {
      let candidateId: string | undefined = nodes[idx].parentId;
      const visited = new Set<string>();
      while (candidateId !== undefined) {
        if (visited.has(candidateId)) {
          return undefined;
        }
        visited.add(candidateId);
        const candidate = nodeById.get(candidateId);
        if (
          candidate &&
          candidate.kind === 'compact' &&
          candidate.compactShadowUntilId !== undefined
        ) {
          candidateId = candidate.parentId;
          continue;
        }
        return candidateId;
      }
      return undefined;
    }
    return idx > 0 ? nodes[idx - 1].id : undefined;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const { value: line } = lines[lineIdx];
    const lineType = asString(line.type) ?? '';

    if (lineType === 'session') {
      const hdrId = asString(line.id);
      if (hdrId) {
        sessionId = hdrId;
      }
      const hdrCwd = asString(line.cwd);
      if (hdrCwd && !cwd) {
        cwd = hdrCwd;
      }
      const hdrParent = asString(line.parentSession);
      if (hdrParent) {
        parentSessionRaw = hdrParent;
      }
      const hdrTitle = asString(line.title);
      if (hdrTitle) {
        headerTitle = truncateTitle(hdrTitle);
      }
      const hdrTime = normalizeTimestamp(line.timestamp);
      if (hdrTime && !startedAt) {
        startedAt = hdrTime;
      }
      continue;
    }

    const time = normalizeTimestamp(line.timestamp);
    if (time) {
      if (!startedAt) startedAt = time;
      updatedAt = time;
    }

    const rawId = asString(line.id);
    const rawParentId = asString(line.parentId);
    if (rawId !== undefined) {
      if (!rawParentById.has(rawId)) {
        rawParentById.set(rawId, rawParentId);
      }
      if (!rawLineIdxById.has(rawId)) {
        rawLineIdxById.set(rawId, lineIdx);
      }
    }

    if (lineType === 'title_change') {
      const candidate = asString(line.title);
      if (candidate) {
        namedTitle = truncateTitle(candidate);
      }
      continue;
    }

    if (lineType === 'session_info') {
      const candidate = asString(line.name);
      if (candidate) {
        namedTitle = truncateTitle(candidate);
      }
      continue;
    }

    if (lineType === 'usage' || lineType === 'model_usage') {
      if (isRecord(line.usage)) {
        usageBuckets.push(parsePiUsage(line.usage));
      }
      continue;
    }

    let linePrevNodeId: string | undefined;
    const emitNodeForLine = (fields: Omit<RawNode, 'id' | 'parentId'>): RawNode => {
      let nodeId: string;
      if (linePrevNodeId === undefined && rawId !== undefined && !usedNodeIds.has(rawId)) {
        nodeId = rawId;
      } else {
        do {
          nodeId = `${ID_PREFIX}-${nextId()}`;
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
      nodeById.set(node.id, node);

      linePrevNodeId = node.id;
      if (rawId !== undefined) {
        if (!firstEmittedNodeIdByRawId.has(rawId)) {
          firstEmittedNodeIdByRawId.set(rawId, node.id);
        }
        emittedNodeIdByRawId.set(rawId, node.id);
      }
      firstEmittedLineIdx.push({ nodeId: node.id, lineIdx });
      lastEmittedNodeId = node.id;
      return node;
    };

    if (lineType === 'compaction' || lineType === 'branch_summary') {
      hasCompaction = true;
      if (isRecord(line.usage)) {
        usageBuckets.push(parsePiUsage(line.usage));
      }
      const compactSummary =
        asString(line.summary)?.trim() ||
        extractPiText(line.content).trim() ||
        'Earlier conversation history was compacted.';
      const firstKeptEntryId = asString(line.firstKeptEntryId);
      const compactShadowUntilId = firstKeptEntryId
        ? resolveShadowUntilId(firstKeptEntryId)
        : undefined;

      emitNodeForLine({
        kind: 'compact',
        ...(time !== undefined ? { time } : {}),
        compactSummary,
        ...(compactShadowUntilId !== undefined ? { compactShadowUntilId } : {}),
        rawType: `pi:${lineType}`,
      });
      continue;
    }

    if (lineType !== 'message') {
      continue;
    }

    const msg = isRecord(line.message) ? line.message : undefined;
    if (!msg) continue;
    const role = asString(msg.role);
    const msgTime = time ?? normalizeTimestamp(msg.timestamp);

    if (role === 'system' || role === 'developer') {
      const sysText = extractPiText(msg.content).trim();
      if (sysText) {
        emitNodeForLine({
          kind: 'notice',
          ...(msgTime !== undefined ? { time: msgTime } : {}),
          text: `[系统提示词 · ${role}]\n${sysText}`,
          rawType: `message:${role}`,
        });
      }
      continue;
    }

    if (role === 'user') {
      const content = msg.content;
      const images: AssetRef[] = [];
      if (Array.isArray(content)) {
        for (const item of content) {
          if (!isRecord(item) || asString(item.type) !== 'image') continue;
          const src = isRecord(item.source) ? item.source : undefined;
          const dataB64 = asString(item.data) ?? (src ? asString(src.data) : undefined);
          const mimeType =
            asString(item.mimeType) ??
            (src ? asString(src.media_type) : undefined) ??
            'image/png';
          if (dataB64) {
            const idx = ++imgSeq;
            images.push({
              id: `${ID_PREFIX}-img-${idx}`,
              filename: `image-${idx}.${extFromMimeType(mimeType)}`,
              mimeType,
              data: Uint8Array.from(Buffer.from(dataB64, 'base64')),
            });
          }
        }
      }

      const userText = extractPiText(content).trim();
      if (!userText && images.length === 0) {
        continue;
      }

      if (userText && !userText.startsWith('<')) {
        if (!firstUserTitle) {
          firstUserTitle = truncateTitle(userText);
        }
        if (firstUserText === undefined) {
          firstUserText = userText;
        }
      }

      emitNodeForLine({
        kind: 'user',
        ...(msgTime !== undefined ? { time: msgTime } : {}),
        text: userText,
        ...(images.length > 0 ? { images } : {}),
        rawType: 'message:user',
      });
      continue;
    }

    if (role === 'assistant') {
      if (isRecord(msg.usage)) {
        usageBuckets.push(parsePiUsage(msg.usage));
      }

      const content = msg.content;
      if (typeof content === 'string') {
        const trimmed = content.trim();
        if (trimmed) {
          emitNodeForLine({
            kind: 'assistant',
            ...(msgTime !== undefined ? { time: msgTime } : {}),
            text: trimmed,
            rawType: 'message:assistant',
          });
        }
        continue;
      }

      if (!Array.isArray(content)) {
        continue;
      }

      const thinkingParts: string[] = [];
      const textParts: string[] = [];
      const toolCalls: {
        callId?: string;
        name?: string;
        input: string;
        shell?: string;
        workdir?: string;
        subagentMeta?: PiSubagentCallMeta;
      }[] = [];

      for (const part of content) {
        if (!isRecord(part)) continue;
        const partType = asString(part.type);
        if (partType === 'thinking' || partType === 'reasoning') {
          const thinkingText = asString(part.thinking) ?? asString(part.text);
          if (thinkingText && thinkingText.trim().length > 0) {
            thinkingParts.push(thinkingText.trim());
          }
        } else if (partType === 'text') {
          const text = asStringAllowEmpty(part.text)?.trim() ?? '';
          if (text.length > 0) {
            textParts.push(text);
          }
        } else if (partType === 'toolCall' || partType === 'tool_use') {
          const name = asString(part.name);
          const callId = asString(part.id);
          const rawArgs = part.arguments ?? part.input;
          const input = serializeArguments(rawArgs);
          const { shell, workdir } = extractShellAndWorkdir(name, input);
          const subagentMeta = extractPiSubagentCallMeta(name, rawArgs, input);
          toolCalls.push({
            ...(callId !== undefined ? { callId } : {}),
            ...(name !== undefined ? { name } : {}),
            input,
            ...(shell !== undefined ? { shell } : {}),
            ...(workdir !== undefined ? { workdir } : {}),
            ...(subagentMeta !== undefined ? { subagentMeta } : {}),
          });
        }
      }

      const thinking = thinkingParts.join('\n\n').trim();
      const text = textParts.join('\n\n').trim();
      if (text || thinking) {
        emitNodeForLine({
          kind: 'assistant',
          ...(msgTime !== undefined ? { time: msgTime } : {}),
          text,
          ...(thinking ? { thinking } : {}),
          rawType: 'message:assistant',
        });
      }

      for (const tc of toolCalls) {
        const node = emitNodeForLine({
          kind: 'call',
          ...(msgTime !== undefined ? { time: msgTime } : {}),
          ...(tc.name !== undefined ? { toolRaw: tc.name } : {}),
          ...(tc.input.length > 0 ? { input: tc.input } : {}),
          ...(tc.shell !== undefined ? { shell: tc.shell } : {}),
          ...(tc.workdir !== undefined ? { workdir: tc.workdir } : {}),
          ...(tc.callId !== undefined ? { callId: tc.callId } : {}),
          rawType: 'message:toolCall',
        });
        if (tc.subagentMeta) {
          subagentCallMetaByNodeId.set(node.id, tc.subagentMeta);
          if (tc.callId !== undefined) {
            subagentCallMetaByCallId.set(tc.callId, tc.subagentMeta);
          }
        }
      }
      continue;
    }

    if (role === 'toolResult') {
      const callId =
        asString(msg.toolCallId) ?? asString(msg.callId) ?? asString(msg.tool_use_id);
      const isError = Boolean(msg.isError ?? msg.is_error);
      const result = stringifyOutput(msg.content);
      const sessionFiles = extractResultSessionFiles(msg);
      if (callId && sessionFiles.length > 0) {
        resultSessionFilesByCallId.set(callId, sessionFiles);
      }

      const subagentsAlreadyParsed =
        sessionFiles.length > 0 &&
        sessionFiles.every((sf) => {
          const norm = normalizePathKey(sf);
          if (norm.includes(`_${sessionId}/`)) return true;
          for (const dirKey of subagentDirKeys) {
            if (norm.startsWith(`${dirKey}/`)) return true;
          }
          return false;
        });

      if (isRecord(msg.usage) && !subagentsAlreadyParsed) {
        usageBuckets.push(parsePiUsage(msg.usage));
      }

      emitNodeForLine({
        kind: 'result',
        ...(msgTime !== undefined ? { time: msgTime } : {}),
        ...(callId !== undefined ? { callId } : {}),
        result,
        isError,
        rawType: 'message:toolResult',
      });
    }
  }

  let usage: UsageStats | undefined;
  if (usageBuckets.length > 0) {
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const b of usageBuckets) {
      total.input += b.input;
      total.output += b.output;
      total.cacheRead += b.cacheRead;
      total.cacheWrite += b.cacheWrite;
    }
    usage = { total };
  }

  const explicitTitle = namedTitle || headerTitle || firstUserTitle;

  return {
    sessionId,
    stemPath,
    isNamedSubagentFile,
    cwd,
    title: explicitTitle || sessionId,
    hasExplicitTitle: explicitTitle.length > 0,
    ...(firstUserText !== undefined ? { firstUserText } : {}),
    ...(parentSessionRaw !== undefined ? { parentSessionRaw } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    updatedAt: updatedAt ?? startedAt ?? new Date(st.mtimeMs).toISOString(),
    mtimeMs: st.mtimeMs,
    fileSize: st.size,
    sourcePath: filePath,
    hasCompaction,
    nodes,
    subagentCallMetaByNodeId,
    subagentCallMetaByCallId,
    resultSessionFilesByCallId,
    ...(usage !== undefined ? { usage } : {}),
    losses: buildMalformedLoss(malformedCount),
  };
}

function toRawGraph(parsed: ParsedPiFile, subagents: RawSubagentRef[]): RawSessionGraph {
  return {
    meta: {
      agent: 'pi',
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
  parent: ParsedPiFile,
  childrenByParentKey: ReadonlyMap<string, ParsedPiFile[]>,
  seenIds: ReadonlySet<string>,
): RawSubagentRef[] {
  const children = childrenByParentKey.get(parent.sessionId) ?? [];
  if (children.length === 0) {
    return [];
  }

  const childBySourceKey = new Map<string, ParsedPiFile>();
  for (const child of children) {
    childBySourceKey.set(normalizePathKey(child.sourcePath), child);
  }

  // 1. Direct match via toolResult.details.results[].sessionFile
  for (const node of parent.nodes) {
    if (node.kind !== 'call' || !node.callId) continue;
    const sessionFiles = parent.resultSessionFilesByCallId.get(node.callId);
    if (!sessionFiles || sessionFiles.length === 0) continue;

    const matchedIds: string[] = [];
    for (const sf of sessionFiles) {
      const matched = childBySourceKey.get(normalizePathKey(sf));
      if (matched) {
        matchedIds.push(matched.sessionId);
      }
    }
    if (matchedIds.length > 0) {
      node.subagentId ??= matchedIds[0];
      if (matchedIds.length > 1) {
        node.subagentIds = [...new Set([...(node.subagentIds ?? []), ...matchedIds])];
      }
    }
  }

  // 2. Match via linkParentCallsToChildren (ID mentioned in tool input / result)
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

  // 3. Fallback match by task/prompt or 1-to-1 remaining order
  const unlinkedChildren = children.filter((c) => !linkedCallByChildId.has(c.sessionId));
  const unlinkedCalls = parent.nodes.filter(
    (node) =>
      node.kind === 'call' &&
      !node.subagentId &&
      parent.subagentCallMetaByNodeId.has(node.id),
  );

  if (unlinkedChildren.length > 0 && unlinkedCalls.length > 0) {
    const remainingCalls = [...unlinkedCalls];
    const stillUnlinkedChildren: ParsedPiFile[] = [];
    const linkCallToChild = (call: RawNode, child: ParsedPiFile) => {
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
    const nested = buildSubagentRefs(child, childrenByParentKey, nextSeen);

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
 * Creates the Pi coding agent `AgentPlugin` adapter (`~/.pi/agent/sessions`).
 */
export function createPiPlugin(opts?: PiPluginOptions): AgentPlugin {
  async function resolveSearchDirs(): Promise<{
    scanDirs: string[];
    subagentDirKeys: Set<string>;
  }> {
    const piDir = opts?.rootDir ?? defaultPiDir();
    const sessionsSubdir = path.join(piDir, 'sessions');
    const customSessionDir =
      opts?.sessionDir ?? (await readPiSettingsSessionDir(piDir, opts?.rootDir === undefined));
    const subagentDir = await readPiSubagentSessionDir(piDir);

    const candidates: string[] = [];
    if (await dirExists(sessionsSubdir)) {
      candidates.push(sessionsSubdir);
    } else if (opts?.rootDir !== undefined && (await dirExists(piDir))) {
      candidates.push(piDir);
    }
    if (customSessionDir) {
      candidates.push(customSessionDir);
    }
    if (subagentDir) {
      candidates.push(subagentDir);
    }

    const scanDirs = await resolveDistinctExistingDirs(candidates);
    const subagentDirKeys = new Set<string>();
    if (subagentDir && (await dirExists(subagentDir))) {
      subagentDirKeys.add(normalizePathKey(subagentDir));
    }
    return { scanDirs, subagentDirKeys };
  }

  async function loadAllParsed(): Promise<{
    mainSessions: ParsedPiFile[];
    childrenByParentId: Map<string, ParsedPiFile[]>;
  }> {
    const { scanDirs, subagentDirKeys } = await resolveSearchDirs();
    if (scanDirs.length === 0) {
      return { mainSessions: [], childrenByParentId: new Map() };
    }

    const fileMap = new Map<string, string>();
    for (const dir of scanDirs) {
      const files = await walkJsonlFiles(dir);
      for (const fp of files) {
        const key = normalizePathKey(fp);
        if (!fileMap.has(key)) {
          fileMap.set(key, fp);
        }
      }
    }

    const parsedFiles = collectFulfilled(
      await Promise.allSettled(
        [...fileMap.values()].map((fp) => parsePiFile(fp, subagentDirKeys)),
      ),
    );

    const validFiles = parsedFiles.filter(
      (pf) => pf.fileSize > 0 && (pf.nodes.length > 0 || pf.hasExplicitTitle),
    );

    const bySourceKey = new Map<string, ParsedPiFile>();
    const bySessionId = new Map<string, ParsedPiFile>();
    const byStemKey = new Map<string, ParsedPiFile>();
    for (const pf of validFiles) {
      bySourceKey.set(normalizePathKey(pf.sourcePath), pf);
      if (!bySessionId.has(pf.sessionId)) {
        bySessionId.set(pf.sessionId, pf);
      }
      if (!pf.isNamedSubagentFile) {
        byStemKey.set(normalizePathKey(pf.stemPath), pf);
      }
    }

    const findEnclosingParent = (filePath: string): ParsedPiFile | undefined => {
      let dir = path.dirname(filePath);
      for (let depth = 0; depth < 8; depth++) {
        const stemParent = byStemKey.get(normalizePathKey(dir));
        if (stemParent && stemParent.sourcePath !== filePath) {
          return stemParent;
        }
        const parentDir = path.dirname(dir);
        if (parentDir === dir) break;
        dir = parentDir;
      }
      return undefined;
    };

    const resolveParentRef = (rawRef: string): ParsedPiFile | undefined => {
      const byPath = bySourceKey.get(normalizePathKey(rawRef));
      if (byPath) return byPath;
      const byId = bySessionId.get(rawRef);
      if (byId) return byId;
      const fileId = derivePiFileId(rawRef);
      return fileId ? bySessionId.get(fileId) : undefined;
    };

    const mainSessions: ParsedPiFile[] = [];
    const childrenByParentId = new Map<string, ParsedPiFile[]>();

    for (const pf of validFiles) {
      const enclosingParent = findEnclosingParent(pf.sourcePath);
      const explicitParent = pf.parentSessionRaw
        ? resolveParentRef(pf.parentSessionRaw)
        : undefined;

      const isSubagent =
        pf.isNamedSubagentFile ||
        enclosingParent !== undefined ||
        (pf.parentSessionRaw !== undefined &&
          explicitParent !== undefined &&
          subagentDirKeys.size > 0 &&
          [...subagentDirKeys].some((dk) => normalizePathKey(pf.sourcePath).startsWith(`${dk}/`)));

      if (isSubagent) {
        const parent = explicitParent ?? enclosingParent;
        if (parent && parent.sessionId !== pf.sessionId) {
          const list = childrenByParentId.get(parent.sessionId) ?? [];
          list.push(pf);
          childrenByParentId.set(parent.sessionId, list);
          continue;
        }
        if (pf.isNamedSubagentFile && !parent) {
          // Orphaned subagent session.jsonl without discoverable parent: skip from top-level
          continue;
        }
      }

      if (pf.parentSessionRaw) {
        pf.forkOf = explicitParent?.sessionId ?? derivePiFileId(pf.parentSessionRaw) ?? pf.parentSessionRaw;
      }

      const trimmedCwd = pf.cwd.trim();
      if (trimmedCwd && !isTempWorkspacePath(trimmedCwd)) {
        const fields = projectFieldsFromCwd(trimmedCwd);
        if (fields.projectId && fields.projectName) {
          pf.projectId = fields.projectId;
          pf.projectName = fields.projectName;
        }
      }
      mainSessions.push(pf);
    }

    return { mainSessions, childrenByParentId };
  }

  return {
    id: 'pi',
    displayName: 'Pi',
    version: PARSER_VERSION,

    async detect(): Promise<boolean> {
      const { scanDirs } = await resolveSearchDirs();
      return scanDirs.length > 0;
    },

    async listSessions(listOpts?: ListOptions): Promise<SessionSummary[]> {
      const { mainSessions, childrenByParentId } = await loadAllParsed();
      const summaries: SessionSummary[] = mainSessions.map((session) => {
        const children = childrenByParentId.get(session.sessionId) ?? [];
        return {
          id: session.sessionId,
          agent: 'pi',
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
        };
      });

      return filterAndSortSessions(summaries, listOpts);
    },

    async listProjects(): Promise<ProjectInfo[]> {
      const { mainSessions } = await loadAllParsed();
      return collectProjectsFromCwds(
        'pi',
        mainSessions.flatMap((s) =>
          s.projectId && s.cwd.trim().length > 0 ? [s.cwd] : [],
        ),
      );
    },

    async parseSession(sessionId: string): Promise<RawSessionGraph> {
      const { mainSessions, childrenByParentId } = await loadAllParsed();
      const root = mainSessions.find((s) => s.sessionId === sessionId);
      if (!root) {
        throw new Error(`Pi session "${sessionId}" not found`);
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
