import { stat } from 'node:fs/promises';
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
  flushPendingThinking,
  isRecord,
  isTempWorkspacePath,
  linkParentCallsToChildren,
  normalizeTimestamp,
  projectFieldsFromCwd,
  serializeArguments,
  stringifyOutput,
  textMentionsId,
  truncateTitle,
  walkJsonlFiles,
} from './shared/utils.js';

const PARSER_VERSION = '1.0.0';
const ID_PREFIX = 'cc';

export interface ClaudePluginOptions {
  rootDir?: string;
}

interface ClaudeUsageBucket {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

interface SubagentCallMeta {
  role?: string;
  task?: string;
  description?: string;
  prompt?: string;
}

interface PendingCompactBoundary {
  rawId?: string;
  rawParentId?: string;
  time?: string;
  fallbackSummary: string;
}

interface ParsedClaudeFile {
  sessionId: string;
  stemPath: string;
  projectDir: string;
  parentStemPath?: string;
  isSubagent: boolean;
  cwd: string;
  gitBranch?: string;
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
  rootUuid?: string;
  leafUuid?: string;
  messageUuids: Set<string>;
  compactUuids: Set<string>;
  forkedFromId?: string;
  forkOf?: string;
  branchOf?: string;
  isDuplicateCopy?: boolean;
  subagentCallMetaByNodeId: Map<string, SubagentCallMeta>;
  subagentCallMetaByCallId: Map<string, SubagentCallMeta>;
  agentIdByCallId: Map<string, string>;
  usage?: UsageStats;
  losses: LossEntry[];
}

function defaultClaudeRoot(): string {
  const envDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (envDir && envDir.length > 0) {
    return path.join(envDir, 'projects');
  }
  return path.join(os.homedir(), '.claude', 'projects');
}

function extFromMimeType(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('svg')) return 'svg';
  return 'bin';
}

function isClaudeHarnessText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return (
    trimmed.startsWith('<system-reminder>') ||
    trimmed.includes('<system-reminder>') ||
    trimmed.startsWith('<command-name>') ||
    trimmed.startsWith('<command-message>') ||
    trimmed.startsWith('<command-args>') ||
    trimmed.startsWith('<local-command-') ||
    /^Caveat:/i.test(trimmed)
  );
}

function detectClaudeNoticeLabel(text: string, isMeta: boolean): string {
  const trimmed = text.trim();
  const tagMatch = trimmed.match(/^<([a-zA-Z0-9_.-]+)/);
  if (tagMatch?.[1]) {
    return tagMatch[1];
  }
  if (trimmed.includes('<system-reminder>')) {
    return 'system-reminder';
  }
  if (trimmed.includes('<command-name>')) {
    return 'command-name';
  }
  if (/^Caveat:/i.test(trimmed)) {
    return 'caveat';
  }
  return isMeta ? 'meta' : 'context';
}

function formatClaudeNotice(text: string, isMeta: boolean): string {
  const trimmed = text.trim();
  const label = detectClaudeNoticeLabel(trimmed, isMeta);
  return `[上下文注入 · ${label}]\n${trimmed}`;
}

function extractAnthropicText(content: unknown): string {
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
  return parts.length > 0 ? parts.join('\n') : stringifyOutput(content);
}

function extractSubagentCallMeta(
  toolName: string | undefined,
  rawInput: unknown,
  serializedInput: string,
): SubagentCallMeta | undefined {
  const lower = toolName?.trim().toLowerCase();
  if (lower !== 'agent' && lower !== 'task') {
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
    ...(description !== undefined ? { description } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

function parseClaudeUsage(raw: Record<string, unknown>): ClaudeUsageBucket {
  return {
    input: asNumber(raw.input_tokens) ?? 0,
    output: asNumber(raw.output_tokens) ?? 0,
    cacheRead: asNumber(raw.cache_read_input_tokens) ?? 0,
    cacheWrite: asNumber(raw.cache_creation_input_tokens) ?? 0,
  };
}

function extractForkedFromSessionId(line: Record<string, unknown>): string | undefined {
  if (isRecord(line.forkedFrom)) {
    return asString(line.forkedFrom.sessionId) ?? asString(line.forkedFrom.id);
  }
  return asString(line.forkedFrom);
}

async function parseClaudeFile(filePath: string): Promise<ParsedClaudeFile> {
  const st = await stat(filePath);
  const stemPath = filePath.replace(/\.jsonl$/i, '');
  const sessionId = path.basename(stemPath);
  const parentDir = path.dirname(filePath);
  const isSubagent = path.basename(parentDir) === 'subagents';
  const parentStemPath = isSubagent ? path.dirname(parentDir) : undefined;
  const projectDir = isSubagent ? path.dirname(path.dirname(parentDir)) : parentDir;

  const { lines, malformedCount } = await readJsonlSafe(filePath);

  let cwd = '';
  let gitBranch: string | undefined;
  let customTitle = '';
  let aiTitle = '';
  let summaryTitle = '';
  let firstUserTitle = '';
  let firstUserText: string | undefined;
  let startedAt: string | undefined;
  let updatedAt: string | undefined;
  let hasCompaction = false;
  let forkedFromId: string | undefined;

  let rootUuid: string | undefined;
  let leafUuid: string | undefined;
  const messageUuids = new Set<string>();
  const compactUuids = new Set<string>();

  const nodes: RawNode[] = [];
  let seq = 0;
  let imgSeq = 0;
  const nextId = () => String(++seq);
  const pendingThinking: string[] = [];
  const pendingThinkingRawIds: string[] = [];
  let pendingThinkingParentRawId: string | undefined;
  let pendingCompactBoundary: PendingCompactBoundary | undefined;

  const hasAnyRawParentId = lines.some(({ value }) => asString(value.parentUuid) !== undefined);
  const rawParentById = new Map<string, string | undefined>();
  const emittedNodeIdByRawId = new Map<string, string>();
  const usedNodeIds = new Set<string>();
  const subagentCallMetaByNodeId = new Map<string, SubagentCallMeta>();
  const subagentCallMetaByCallId = new Map<string, SubagentCallMeta>();
  const agentIdByCallId = new Map<string, string>();

  let lastEmittedNodeId: string | undefined;
  let lastEmittedRawId: string | undefined;
  let lastEmittedKind: RawNode['kind'] | undefined;

  const usageByMessageId = new Map<string, ClaudeUsageBucket>();
  const anonymousUsages: ClaudeUsageBucket[] = [];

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
    flushPendingThinking(nodes, pendingThinking, ID_PREFIX, nextId, flushTime);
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

  const allocateNodeId = (preferredId?: string): string => {
    if (preferredId !== undefined && !usedNodeIds.has(preferredId)) {
      usedNodeIds.add(preferredId);
      return preferredId;
    }
    let candidate: string;
    do {
      candidate = `${ID_PREFIX}-${nextId()}`;
    } while (usedNodeIds.has(candidate));
    usedNodeIds.add(candidate);
    return candidate;
  };

  const flushPendingCompactBoundary = () => {
    if (!pendingCompactBoundary) return;
    const boundary = pendingCompactBoundary;
    pendingCompactBoundary = undefined;
    hasCompaction = true;

    const nodeId = allocateNodeId(boundary.rawId);
    const parentId = hasAnyRawParentId
      ? resolveEmittedParent(boundary.rawParentId) ?? lastEmittedNodeId
      : undefined;

    const node: RawNode = {
      id: nodeId,
      ...(parentId !== undefined ? { parentId } : {}),
      kind: 'compact',
      ...(boundary.time !== undefined ? { time: boundary.time } : {}),
      compactSummary: boundary.fallbackSummary,
      rawType: 'claude:compaction',
    };
    nodes.push(node);
    if (boundary.rawId !== undefined) {
      emittedNodeIdByRawId.set(boundary.rawId, node.id);
    }
    lastEmittedNodeId = node.id;
    lastEmittedRawId = boundary.rawId;
    lastEmittedKind = node.kind;
  };

  for (const { value: line } of lines) {
    const time = normalizeTimestamp(line.timestamp);
    if (time) {
      if (!startedAt) startedAt = time;
      updatedAt = time;
    }

    const lineType = asString(line.type);
    const subtype = asString(line.subtype);
    const rawId = asString(line.uuid);
    const rawParentId = asString(line.parentUuid);
    const logicalParentId = asString(line.logicalParentUuid);
    if (rawId !== undefined && !rawParentById.has(rawId)) {
      rawParentById.set(rawId, rawParentId ?? logicalParentId);
    }

    const lineCwd = asString(line.cwd);
    if (lineCwd && !cwd) {
      cwd = lineCwd;
    }
    const lineBranch = asString(line.gitBranch);
    if (lineBranch && !gitBranch) {
      gitBranch = lineBranch;
    }
    if (!forkedFromId) {
      const fId = extractForkedFromSessionId(line);
      if (fId) {
        forkedFromId = fId;
      }
    }

    if (lineType === 'relocated') {
      const relocatedCwd = asString(line.relocatedCwd);
      if (relocatedCwd) {
        cwd = relocatedCwd;
      }
      continue;
    }

    if (lineType === 'custom-title') {
      const candidate = asString(line.customTitle) ?? asString(line.title);
      if (candidate) {
        customTitle = truncateTitle(candidate);
      }
      continue;
    }

    if (lineType === 'ai-title') {
      const candidate = asString(line.aiTitle) ?? asString(line.title);
      if (candidate) {
        aiTitle = truncateTitle(candidate);
      }
      continue;
    }

    if (lineType === 'summary') {
      const candidate = asString(line.summary);
      if (candidate) {
        summaryTitle = truncateTitle(candidate);
      }
      continue;
    }

    if (!isSubagent && line.isSidechain === true) {
      continue;
    }

    if (!isSubagent && (lineType === 'user' || lineType === 'assistant') && rawId) {
      if (!rootUuid) {
        rootUuid = rawId;
      }
      leafUuid = rawId;
      messageUuids.add(rawId);
      if (line.isCompactSummary === true) {
        compactUuids.add(rawId);
      }
    }

    if (lineType === 'system' && subtype === 'compact_boundary') {
      flushPendingCompactBoundary();
      flushThinkingWithTree(time);
      if (rawId) {
        compactUuids.add(rawId);
      }
      pendingCompactBoundary = {
        ...(rawId !== undefined ? { rawId } : {}),
        ...(logicalParentId !== undefined
          ? { rawParentId: logicalParentId }
          : rawParentId !== undefined
            ? { rawParentId }
            : {}),
        ...(time !== undefined ? { time } : {}),
        fallbackSummary:
          asString(line.content)?.trim() || 'Earlier conversation history was compacted.',
      };
      continue;
    }

    if (lineType !== 'user' && lineType !== 'assistant') {
      continue;
    }

    if (lineType === 'user' && line.isCompactSummary === true) {
      flushThinkingWithTree(time);
      hasCompaction = true;
      const boundary = pendingCompactBoundary;
      pendingCompactBoundary = undefined;

      const msg = isRecord(line.message) ? line.message : undefined;
      const summaryText =
        extractAnthropicText(msg?.content ?? line.content).trim() ||
        boundary?.fallbackSummary ||
        'Earlier conversation history was compacted.';

      const nodeId = allocateNodeId(rawId ?? boundary?.rawId);
      let parentId: string | undefined;
      if (hasAnyRawParentId) {
        const candidateParent = boundary?.rawParentId ?? logicalParentId ?? rawParentId;
        parentId = resolveEmittedParent(candidateParent) ?? lastEmittedNodeId;
      }

      const node: RawNode = {
        id: nodeId,
        ...(parentId !== undefined ? { parentId } : {}),
        kind: 'compact',
        ...(time !== undefined ? { time } : {}),
        compactSummary: summaryText,
        rawType: 'claude:compaction',
      };
      nodes.push(node);
      if (boundary?.rawId !== undefined) {
        emittedNodeIdByRawId.set(boundary.rawId, node.id);
      }
      if (rawId !== undefined) {
        emittedNodeIdByRawId.set(rawId, node.id);
      }
      lastEmittedNodeId = node.id;
      lastEmittedRawId = rawId;
      lastEmittedKind = node.kind;
      continue;
    }

    flushPendingCompactBoundary();

    let linePrevNodeId: string | undefined;
    const emitNodeForLine = (fields: Omit<RawNode, 'id' | 'parentId'>): RawNode => {
      const nodeId = allocateNodeId(linePrevNodeId === undefined ? rawId : undefined);
      let parentId: string | undefined;
      if (hasAnyRawParentId) {
        if (linePrevNodeId !== undefined) {
          parentId = linePrevNodeId;
        } else if (rawParentId !== undefined) {
          parentId = resolveEmittedParent(rawParentId);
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

    const msg = isRecord(line.message) ? line.message : undefined;
    if (!msg) {
      continue;
    }

    if (lineType === 'user') {
      const isMeta = line.isMeta === true;
      const content = msg.content;
      const toolUseResultAgentId = isRecord(line.toolUseResult)
        ? asString(line.toolUseResult.agentId)?.trim()
        : undefined;

      if (typeof content === 'string') {
        const trimmed = content.trim();
        if (!trimmed) continue;
        flushThinkingWithTree(time);
        if (isMeta || isClaudeHarnessText(trimmed)) {
          emitNodeForLine({
            kind: 'notice',
            ...(time !== undefined ? { time } : {}),
            text: formatClaudeNotice(trimmed, isMeta),
            rawType: 'user:notice',
          });
        } else {
          if (!firstUserTitle && !trimmed.startsWith('[Request interrupted')) {
            firstUserTitle = truncateTitle(trimmed);
          }
          if (firstUserText === undefined && !trimmed.startsWith('[Request interrupted')) {
            firstUserText = trimmed;
          }
          emitNodeForLine({
            kind: 'user',
            ...(time !== undefined ? { time } : {}),
            text: trimmed,
            rawType: 'user',
          });
        }
        continue;
      }

      if (!Array.isArray(content)) {
        continue;
      }

      const userTexts: string[] = [];
      const userImages: AssetRef[] = [];
      const noticeTexts: string[] = [];
      const toolResults: { callId?: string; isError: boolean; result: string }[] = [];

      for (const block of content) {
        if (typeof block === 'string') {
          const trimmed = block.trim();
          if (!trimmed) continue;
          if (isMeta || isClaudeHarnessText(trimmed)) {
            noticeTexts.push(trimmed);
          } else {
            userTexts.push(trimmed);
          }
          continue;
        }
        if (!isRecord(block)) continue;

        const blockType = asString(block.type);
        if (blockType === 'tool_result') {
          const callId = asString(block.tool_use_id) ?? asString(block.callId);
          const result = extractAnthropicText(block.content);
          const isError = Boolean(block.is_error ?? block.isError);
          toolResults.push({
            ...(callId !== undefined ? { callId } : {}),
            isError,
            result,
          });
          continue;
        }

        if (blockType === 'text') {
          const text = asStringAllowEmpty(block.text)?.trim() ?? '';
          if (!text) continue;
          if (isMeta || isClaudeHarnessText(text)) {
            noticeTexts.push(text);
          } else {
            userTexts.push(text);
          }
          continue;
        }

        if (blockType === 'image' && isRecord(block.source)) {
          const srcType = asString(block.source.type);
          const dataB64 = asString(block.source.data);
          const mediaType = asString(block.source.media_type) ?? 'image/png';
          if (srcType === 'base64' && dataB64) {
            const idx = ++imgSeq;
            userImages.push({
              id: `${ID_PREFIX}-img-${idx}`,
              filename: `image-${idx}.${extFromMimeType(mediaType)}`,
              mimeType: mediaType,
              data: Uint8Array.from(Buffer.from(dataB64, 'base64')),
            });
          }
        }
      }

      if (toolUseResultAgentId && toolResults.length > 0) {
        const matchingResult =
          toolResults.length === 1
            ? toolResults[0]
            : toolResults.find((tr) => textMentionsId(tr.result, toolUseResultAgentId));
        if (matchingResult?.callId) {
          agentIdByCallId.set(matchingResult.callId, toolUseResultAgentId);
        }
      }

      if (userTexts.length > 0 || userImages.length > 0 || noticeTexts.length > 0) {
        flushThinkingWithTree(time);
      }

      for (const tr of toolResults) {
        emitNodeForLine({
          kind: 'result',
          ...(time !== undefined ? { time } : {}),
          ...(tr.callId !== undefined ? { callId: tr.callId } : {}),
          result: tr.result,
          isError: tr.isError,
          rawType: 'user:tool_result',
        });
      }

      for (const nt of noticeTexts) {
        emitNodeForLine({
          kind: 'notice',
          ...(time !== undefined ? { time } : {}),
          text: formatClaudeNotice(nt, isMeta),
          rawType: 'user:notice',
        });
      }

      if (userTexts.length > 0 || userImages.length > 0) {
        const joined = userTexts.join('\n\n').trim();
        if (joined && !firstUserTitle && !joined.startsWith('[Request interrupted')) {
          firstUserTitle = truncateTitle(joined);
        }
        if (joined && firstUserText === undefined && !joined.startsWith('[Request interrupted')) {
          firstUserText = joined;
        }
        emitNodeForLine({
          kind: 'user',
          ...(time !== undefined ? { time } : {}),
          text: joined,
          ...(userImages.length > 0 ? { images: userImages } : {}),
          rawType: 'user',
        });
      }
      continue;
    }

    // lineType === 'assistant'
    const model = asString(msg.model);
    const msgId = asString(msg.id);
    if (isRecord(msg.usage) && model !== '<synthetic>') {
      const bucket = parseClaudeUsage(msg.usage);
      if (msgId) {
        usageByMessageId.set(msgId, bucket);
      } else {
        anonymousUsages.push(bucket);
      }
    }

    const content = msg.content;
    if (typeof content === 'string') {
      const trimmed = content.trim();
      const thinking =
        pendingThinking.length > 0 ? pendingThinking.splice(0).join('\n\n') : undefined;
      pendingThinkingRawIds.length = 0;
      pendingThinkingParentRawId = undefined;
      if (trimmed || thinking) {
        emitNodeForLine({
          kind: 'assistant',
          ...(time !== undefined ? { time } : {}),
          text: trimmed,
          ...(thinking !== undefined ? { thinking } : {}),
          rawType: 'assistant',
        });
      }
      continue;
    }

    if (!Array.isArray(content)) {
      continue;
    }

    const lineThinkingParts: string[] = [];
    const lineTextParts: string[] = [];
    const lineCalls: {
      callId?: string;
      name?: string;
      input: string;
      shell?: string;
      workdir?: string;
      subagentMeta?: SubagentCallMeta;
    }[] = [];

    for (const block of content) {
      if (!isRecord(block)) continue;
      const blockType = asString(block.type);
      if (blockType === 'thinking') {
        const thinkingText = asString(block.thinking) ?? asString(block.text);
        if (thinkingText && thinkingText.trim().length > 0) {
          lineThinkingParts.push(thinkingText.trim());
        }
      } else if (blockType === 'text') {
        const text = asStringAllowEmpty(block.text)?.trim() ?? '';
        if (text.length > 0) {
          lineTextParts.push(text);
        }
      } else if (blockType === 'tool_use') {
        const name = asString(block.name);
        const callId = asString(block.id);
        const input = serializeArguments(block.input);
        const { shell, workdir } = extractShellAndWorkdir(name, input);
        const subagentMeta = extractSubagentCallMeta(name, block.input, input);
        lineCalls.push({
          ...(callId !== undefined ? { callId } : {}),
          ...(name !== undefined ? { name } : {}),
          input,
          ...(shell !== undefined ? { shell } : {}),
          ...(workdir !== undefined ? { workdir } : {}),
          ...(subagentMeta !== undefined ? { subagentMeta } : {}),
        });
      }
    }

    if (lineTextParts.length > 0) {
      const combinedThinking = [
        ...(pendingThinking.length > 0 ? [pendingThinking.splice(0).join('\n\n')] : []),
        ...lineThinkingParts,
      ]
        .filter(Boolean)
        .join('\n\n')
        .trim();
      pendingThinkingRawIds.length = 0;
      pendingThinkingParentRawId = undefined;

      emitNodeForLine({
        kind: 'assistant',
        ...(time !== undefined ? { time } : {}),
        text: lineTextParts.join('\n\n').trim(),
        ...(combinedThinking ? { thinking: combinedThinking } : {}),
        rawType: 'assistant',
      });
    } else if (lineThinkingParts.length > 0) {
      if (pendingThinking.length === 0) {
        pendingThinkingParentRawId = rawParentId;
      }
      if (rawId !== undefined) {
        pendingThinkingRawIds.push(rawId);
      }
      pendingThinking.push(lineThinkingParts.join('\n\n').trim());
    }

    for (const c of lineCalls) {
      const node = emitNodeForLine({
        kind: 'call',
        ...(time !== undefined ? { time } : {}),
        ...(c.name !== undefined ? { toolRaw: c.name } : {}),
        ...(c.input.length > 0 ? { input: c.input } : {}),
        ...(c.shell !== undefined ? { shell: c.shell } : {}),
        ...(c.workdir !== undefined ? { workdir: c.workdir } : {}),
        ...(c.callId !== undefined ? { callId: c.callId } : {}),
        rawType: 'assistant:tool_use',
      });
      if (c.subagentMeta) {
        subagentCallMetaByNodeId.set(node.id, c.subagentMeta);
        if (c.callId !== undefined) {
          subagentCallMetaByCallId.set(c.callId, c.subagentMeta);
        }
      }
    }
  }

  flushPendingCompactBoundary();
  flushThinkingWithTree(updatedAt);

  const buckets = [...usageByMessageId.values(), ...anonymousUsages];
  let usage: UsageStats | undefined;
  if (buckets.length > 0) {
    const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    for (const b of buckets) {
      total.input += b.input;
      total.output += b.output;
      total.cacheRead += b.cacheRead;
      total.cacheWrite += b.cacheWrite;
    }
    usage = { total };
  }

  const explicitTitle = customTitle || aiTitle || summaryTitle || firstUserTitle;

  return {
    sessionId,
    stemPath,
    projectDir,
    ...(parentStemPath !== undefined ? { parentStemPath } : {}),
    isSubagent,
    cwd,
    ...(gitBranch !== undefined ? { gitBranch } : {}),
    title: explicitTitle || sessionId,
    hasExplicitTitle: explicitTitle.length > 0,
    ...(firstUserText !== undefined ? { firstUserText } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    updatedAt: updatedAt ?? startedAt ?? new Date(st.mtimeMs).toISOString(),
    mtimeMs: st.mtimeMs,
    fileSize: st.size,
    sourcePath: filePath,
    hasCompaction,
    nodes,
    ...(rootUuid !== undefined ? { rootUuid } : {}),
    ...(leafUuid !== undefined ? { leafUuid } : {}),
    messageUuids,
    compactUuids,
    ...(forkedFromId !== undefined ? { forkedFromId } : {}),
    subagentCallMetaByNodeId,
    subagentCallMetaByCallId,
    agentIdByCallId,
    ...(usage !== undefined ? { usage } : {}),
    losses: buildMalformedLoss(malformedCount),
  };
}

function compareStartOrder(a: ParsedClaudeFile, b: ParsedClaudeFile): number {
  const ta = a.startedAt ? Date.parse(a.startedAt) : Number.NaN;
  const tb = b.startedAt ? Date.parse(b.startedAt) : Number.NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
    return ta - tb;
  }
  if (a.mtimeMs !== b.mtimeMs) {
    return a.mtimeMs - b.mtimeMs;
  }
  return a.sessionId.localeCompare(b.sessionId);
}

function preferCopyKeeper(b: ParsedClaudeFile, a: ParsedClaudeFile): boolean {
  const aHoldsBRoot = b.rootUuid !== undefined && a.messageUuids.has(b.rootUuid);
  const bHoldsARoot = a.rootUuid !== undefined && b.messageUuids.has(a.rootUuid);
  if (aHoldsBRoot !== bHoldsARoot) {
    return bHoldsARoot;
  }
  if ((a.forkedFromId === b.sessionId) !== (b.forkedFromId === a.sessionId)) {
    return a.forkedFromId === b.sessionId;
  }
  return compareStartOrder(b, a) < 0;
}

function preferFamilyHead(a: ParsedClaudeFile, b: ParsedClaudeFile): boolean {
  const aHoldsBRoot = b.rootUuid !== undefined && a.messageUuids.has(b.rootUuid);
  const bHoldsARoot = a.rootUuid !== undefined && b.messageUuids.has(a.rootUuid);
  if (aHoldsBRoot !== bHoldsARoot) {
    return aHoldsBRoot;
  }
  if ((b.forkedFromId === a.sessionId) !== (a.forkedFromId === b.sessionId)) {
    return b.forkedFromId === a.sessionId;
  }
  return compareStartOrder(a, b) < 0;
}

/**
 * Deduplicates `--fork-session` / `/branch` exact file copies within each project
 * directory and sets `branchOf` / `forkOf` on diverged branches sharing prefix UUIDs.
 */
function classifyCopiesAndBranches(sessions: ParsedClaudeFile[]): void {
  const byProject = new Map<string, ParsedClaudeFile[]>();
  for (const s of sessions) {
    const list = byProject.get(s.projectDir) ?? [];
    list.push(s);
    byProject.set(s.projectDir, list);
  }

  for (const projectSessions of byProject.values()) {
    if (projectSessions.length < 2) {
      for (const s of projectSessions) {
        if (s.forkedFromId && s.forkedFromId !== s.sessionId) {
          s.branchOf = s.forkedFromId;
        }
      }
      continue;
    }

    const parent = projectSessions.map((_, i) => i);
    const find = (i: number): number => {
      let curr = i;
      while (parent[curr] !== curr) {
        parent[curr] = parent[parent[curr]];
        curr = parent[curr];
      }
      return curr;
    };
    const union = (i: number, j: number) => {
      const ri = find(i);
      const rj = find(j);
      if (ri !== rj) {
        parent[ri] = rj;
      }
    };

    const bySessionId = new Map<string, number>();
    const ownerByUuid = new Map<string, number>();
    for (let i = 0; i < projectSessions.length; i++) {
      bySessionId.set(projectSessions[i].sessionId, i);
    }

    for (let i = 0; i < projectSessions.length; i++) {
      const s = projectSessions[i];
      if (s.forkedFromId) {
        const target = bySessionId.get(s.forkedFromId);
        if (target !== undefined) {
          union(i, target);
        }
      }
      const seeds = [
        ...(s.rootUuid ? [s.rootUuid] : []),
        ...s.compactUuids,
      ];
      for (const u of seeds) {
        const prev = ownerByUuid.get(u);
        if (prev !== undefined) {
          union(i, prev);
        } else {
          ownerByUuid.set(u, i);
        }
      }
    }

    const groups = new Map<number, ParsedClaudeFile[]>();
    for (let i = 0; i < projectSessions.length; i++) {
      const r = find(i);
      const g = groups.get(r) ?? [];
      g.push(projectSessions[i]);
      groups.set(r, g);
    }

    for (const group of groups.values()) {
      if (group.length < 2) {
        const sole = group[0];
        if (sole.forkedFromId && sole.forkedFromId !== sole.sessionId) {
          sole.branchOf = sole.forkedFromId;
        }
        continue;
      }

      const hidden = new Array<boolean>(group.length).fill(false);
      for (let i = 0; i < group.length; i++) {
        const a = group[i];
        if (!a.leafUuid || !a.rootUuid) continue;
        for (let j = 0; j < group.length; j++) {
          if (i === j) continue;
          const b = group[j];
          if (!b.messageUuids.has(a.leafUuid) || !b.messageUuids.has(a.rootUuid)) {
            continue;
          }
          const aHoldsB =
            b.leafUuid !== undefined &&
            b.rootUuid !== undefined &&
            a.messageUuids.has(b.leafUuid) &&
            a.messageUuids.has(b.rootUuid);
          if (!aHoldsB || preferCopyKeeper(b, a)) {
            hidden[i] = true;
            a.isDuplicateCopy = true;
            break;
          }
        }
      }

      const survivors = group.filter((_, i) => !hidden[i]);
      if (survivors.length < 2) {
        for (const s of survivors) {
          if (s.forkedFromId && s.forkedFromId !== s.sessionId) {
            s.branchOf = s.forkedFromId;
          }
        }
        continue;
      }

      let head = survivors[0];
      for (let i = 1; i < survivors.length; i++) {
        if (preferFamilyHead(survivors[i], head)) {
          head = survivors[i];
        }
      }

      for (const s of survivors) {
        if (s === head) continue;
        if (s.forkedFromId && s.forkedFromId !== s.sessionId) {
          s.branchOf = s.forkedFromId;
        } else {
          s.forkOf = head.sessionId;
        }
      }
    }
  }
}

function toRawGraph(parsed: ParsedClaudeFile, subagents: RawSubagentRef[]): RawSessionGraph {
  return {
    meta: {
      agent: 'claude',
      sessionId: parsed.sessionId,
      title: parsed.title,
      cwd: parsed.cwd,
      ...(parsed.projectId !== undefined ? { projectId: parsed.projectId } : {}),
      ...(parsed.projectName !== undefined ? { projectName: parsed.projectName } : {}),
      ...(parsed.gitBranch !== undefined ? { gitBranch: parsed.gitBranch } : {}),
      sourcePath: parsed.sourcePath,
      ...(parsed.startedAt !== undefined ? { startedAt: parsed.startedAt } : {}),
      ...(parsed.updatedAt !== undefined ? { updatedAt: parsed.updatedAt } : {}),
      mtimeMs: parsed.mtimeMs,
      fileSize: parsed.fileSize,
      parserVersion: PARSER_VERSION,
      ...(parsed.forkOf !== undefined ? { forkOf: parsed.forkOf } : {}),
      ...(parsed.branchOf !== undefined ? { branchOf: parsed.branchOf } : {}),
    },
    nodes: parsed.nodes,
    ...(subagents.length > 0 ? { subagents } : {}),
    ...(parsed.usage !== undefined ? { usage: parsed.usage } : {}),
    ...(parsed.losses.length > 0 ? { losses: parsed.losses } : {}),
  };
}

function stripAgentPrefix(id: string): string {
  return id.startsWith('agent-') ? id.slice('agent-'.length) : id;
}

function buildSubagentRefs(
  parent: ParsedClaudeFile,
  childrenByParentStem: ReadonlyMap<string, ParsedClaudeFile[]>,
  seenIds: ReadonlySet<string>,
): RawSubagentRef[] {
  const children = childrenByParentStem.get(parent.stemPath) ?? [];
  if (children.length === 0) {
    return [];
  }

  const childByShortId = new Map<string, ParsedClaudeFile>();
  for (const child of children) {
    childByShortId.set(child.sessionId, child);
    const shortId = stripAgentPrefix(child.sessionId);
    if (shortId && !childByShortId.has(shortId)) {
      childByShortId.set(shortId, child);
    }
  }

  // 1. Direct match via structured toolUseResult.agentId
  for (const node of parent.nodes) {
    if (node.kind !== 'call' || !node.callId || node.subagentId) continue;
    const explicitAgentId = parent.agentIdByCallId.get(node.callId);
    if (!explicitAgentId) continue;
    const matched = childByShortId.get(explicitAgentId) ?? childByShortId.get(`agent-${explicitAgentId}`);
    if (matched) {
      node.subagentId = matched.sessionId;
    }
  }

  // 2. Match via linkParentCallsToChildren (full sessionId e.g. agent-x99)
  const spawnCallIdByChildId = linkParentCallsToChildren(
    parent.nodes,
    children.map((c) => c.sessionId),
  );

  // 3. Also check stripped short IDs (e.g. `agentId: x99`) in Agent/Task tool results
  const linkedChildIds = new Set<string>(spawnCallIdByChildId.keys());
  for (const node of parent.nodes) {
    if (node.kind === 'call' && node.subagentId) {
      linkedChildIds.add(node.subagentId);
    }
  }

  const resultByCallId = new Map<string, string>();
  for (const node of parent.nodes) {
    if (node.kind === 'result' && node.callId) {
      const text = node.result ?? node.text ?? '';
      if (text) {
        resultByCallId.set(node.callId, text);
      }
    }
  }

  for (const node of parent.nodes) {
    if (
      node.kind !== 'call' ||
      node.subagentId ||
      !parent.subagentCallMetaByNodeId.has(node.id)
    ) {
      continue;
    }
    const resultText = node.result ?? (node.callId ? resultByCallId.get(node.callId) : undefined);
    for (const child of children) {
      if (linkedChildIds.has(child.sessionId)) continue;
      const shortId = stripAgentPrefix(child.sessionId);
      if (
        shortId &&
        (textMentionsId(resultText, shortId) ||
          textMentionsId(node.input, shortId) ||
          textMentionsId(node.text, shortId))
      ) {
        node.subagentId = child.sessionId;
        linkedChildIds.add(child.sessionId);
        if (node.callId && !spawnCallIdByChildId.has(child.sessionId)) {
          spawnCallIdByChildId.set(child.sessionId, node.callId);
        }
        break;
      }
    }
  }

  const linkedCallByChildId = new Map<string, RawNode>();
  for (const node of parent.nodes) {
    if (node.kind === 'call' && node.subagentId) {
      linkedCallByChildId.set(node.subagentId, node);
      if (node.callId && !spawnCallIdByChildId.has(node.subagentId)) {
        spawnCallIdByChildId.set(node.subagentId, node.callId);
      }
    }
  }

  // 4. Fallback match by prompt / description or 1-to-1 remaining order
  const unlinkedChildren = children.filter((c) => !linkedCallByChildId.has(c.sessionId));
  const unlinkedCalls = parent.nodes.filter(
    (node) =>
      node.kind === 'call' &&
      !node.subagentId &&
      parent.subagentCallMetaByNodeId.has(node.id),
  );

  if (unlinkedChildren.length > 0 && unlinkedCalls.length > 0) {
    const remainingCalls = [...unlinkedCalls];
    const stillUnlinkedChildren: ParsedClaudeFile[] = [];
    const linkCallToChild = (call: RawNode, child: ParsedClaudeFile) => {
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
            return meta?.prompt === childPrompt || meta?.description === childPrompt || meta?.task === childPrompt;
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
    const nested = buildSubagentRefs(child, childrenByParentStem, nextSeen);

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
 * Creates the Claude Code `AgentPlugin` adapter (`~/.claude/projects`).
 */
export function createClaudePlugin(opts?: ClaudePluginOptions): AgentPlugin {
  const resolveRootDir = (): string => opts?.rootDir ?? defaultClaudeRoot();

  async function loadAllParsed(): Promise<{
    visibleSessions: ParsedClaudeFile[];
    allMainSessions: ParsedClaudeFile[];
    childrenByParentStem: Map<string, ParsedClaudeFile[]>;
  }> {
    const rootDir = resolveRootDir();
    if (!(await dirExists(rootDir))) {
      return { visibleSessions: [], allMainSessions: [], childrenByParentStem: new Map() };
    }

    const files = await walkJsonlFiles(rootDir);
    const parsedFiles = collectFulfilled(
      await Promise.allSettled(files.map((fp) => parseClaudeFile(fp))),
    );

    const allMainSessions: ParsedClaudeFile[] = [];
    const childrenByParentStem = new Map<string, ParsedClaudeFile[]>();

    for (const pf of parsedFiles) {
      if (pf.fileSize === 0 || (pf.nodes.length === 0 && !pf.hasExplicitTitle)) {
        continue;
      }

      if (pf.isSubagent && pf.parentStemPath) {
        const list = childrenByParentStem.get(pf.parentStemPath) ?? [];
        list.push(pf);
        childrenByParentStem.set(pf.parentStemPath, list);
      } else {
        const trimmedCwd = pf.cwd.trim();
        if (trimmedCwd && !isTempWorkspacePath(trimmedCwd)) {
          const fields = projectFieldsFromCwd(trimmedCwd);
          if (fields.projectId && fields.projectName) {
            pf.projectId = fields.projectId;
            pf.projectName = fields.projectName;
          }
        }
        allMainSessions.push(pf);
      }
    }

    classifyCopiesAndBranches(allMainSessions);
    const visibleSessions = allMainSessions.filter((s) => !s.isDuplicateCopy);

    return { visibleSessions, allMainSessions, childrenByParentStem };
  }

  return {
    id: 'claude',
    displayName: 'Claude Code',
    version: PARSER_VERSION,

    async detect(): Promise<boolean> {
      return dirExists(resolveRootDir());
    },

    async listSessions(listOpts?: ListOptions): Promise<SessionSummary[]> {
      const { visibleSessions, childrenByParentStem } = await loadAllParsed();
      const summaries: SessionSummary[] = visibleSessions.map((session) => {
        const children = childrenByParentStem.get(session.stemPath) ?? [];
        return {
          id: session.sessionId,
          agent: 'claude',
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
          ...(session.branchOf !== undefined ? { branchOf: session.branchOf } : {}),
          ...(session.usage !== undefined ? { tokenUsage: session.usage } : {}),
        };
      });

      return filterAndSortSessions(summaries, listOpts);
    },

    async listProjects(): Promise<ProjectInfo[]> {
      const { visibleSessions } = await loadAllParsed();
      return collectProjectsFromCwds(
        'claude',
        visibleSessions.flatMap((s) =>
          s.projectId && s.cwd.trim().length > 0 ? [s.cwd] : [],
        ),
      );
    },

    async parseSession(sessionId: string): Promise<RawSessionGraph> {
      const { visibleSessions, allMainSessions, childrenByParentStem } = await loadAllParsed();
      const root =
        visibleSessions.find((s) => s.sessionId === sessionId) ??
        allMainSessions.find((s) => s.sessionId === sessionId);
      if (!root) {
        throw new Error(`Claude Code session "${sessionId}" not found`);
      }

      const subagents = buildSubagentRefs(
        root,
        childrenByParentStem,
        new Set([root.sessionId]),
      );
      return toRawGraph(root, subagents);
    },
  };
}
