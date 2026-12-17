import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  defaultExportRoot,
  ExportDetailPresetSchema,
  exportSessionBundle,
  getExportPreset,
  resolveExportProfile,
  type ExportProfile,
  type HandoffStateStore,
  type OutputCompressor,
  type PluginRegistry,
  type RenderedBundle,
} from '@agent-handoff/core';
import { SessionCache } from './cache.js';
import { recordExportedHandoff, resolveIncrementalPlan } from './incremental.js';

export interface McpServerOptions {
  registry: PluginRegistry;
  exportRoot?: string;
  compressor?: OutputCompressor;
  exportProfile?: ExportProfile;
  rawOutputs?: boolean;
  cache?: SessionCache;
  stateStore?: HandoffStateStore;
}

interface SubagentSummaryEntry {
  path: string;
  id: string;
  role?: string;
  status: string;
  subagentCount: number;
}

function summarizeSubagents(
  subagents: RenderedBundle['subagents'],
  prefix = '',
): SubagentSummaryEntry[] {
  const entries: SubagentSummaryEntry[] = [];
  for (const sub of subagents) {
    const subPath = prefix ? `${prefix}/${sub.dirName}` : sub.dirName;
    entries.push({
      path: subPath,
      id: sub.id,
      ...(sub.role !== undefined ? { role: sub.role } : {}),
      status: sub.status,
      subagentCount: sub.bundle.subagents.length,
    });
    if (sub.bundle.subagents.length > 0) {
      entries.push(...summarizeSubagents(sub.bundle.subagents, subPath));
    }
  }
  return entries;
}

function resolveSubagentBundle(root: RenderedBundle, subagentPath: string): RenderedBundle {
  const segments = subagentPath
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  let current = root;
  for (const segment of segments) {
    const match = current.subagents.find(
      (sub) => sub.dirName === segment || sub.id === segment,
    );
    if (!match) {
      throw new Error(`Subagent "${segment}" not found in path "${subagentPath}"`);
    }
    current = match.bundle;
  }
  return current;
}

function extractAnchorSection(markdown: string, anchorId: string): string {
  const cleanAnchor = anchorId.trim().replace(/^#/, '');
  if (!cleanAnchor) {
    throw new Error('anchorId must not be empty');
  }

  const lines = markdown.split(/\r?\n/);
  const targetHeading = `## #${cleanAnchor}`;
  let fenceLen = 0;
  let startIdx = -1;
  let endIdx = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,})/.exec(trimmed);
    if (fenceMatch) {
      const len = fenceMatch[1].length;
      if (fenceLen === 0) {
        fenceLen = len;
        continue;
      }
      if (len >= fenceLen && trimmed.slice(len).trim() === '') {
        fenceLen = 0;
        continue;
      }
    }
    if (fenceLen > 0) {
      continue;
    }

    if (startIdx === -1) {
      const trimmedLine = line.trim();
      if (trimmedLine === targetHeading || trimmedLine.startsWith(`${targetHeading} `)) {
        startIdx = i;
      }
    } else if (/^## /.test(line)) {
      endIdx = i;
      break;
    }
  }

  if (startIdx === -1) {
    throw new Error(`Anchor "#${cleanAnchor}" not found`);
  }

  // Trim trailing HTML anchor tag belonging to the subsequent section
  while (endIdx > startIdx + 1) {
    const prev = lines[endIdx - 1].trim();
    if (prev === '' || /^<a id="[^"]+"><\/a>$/.test(prev)) {
      endIdx--;
    } else {
      break;
    }
  }

  return lines.slice(startIdx, endIdx).join('\n');
}

function filterByQuery(text: string, query: string): string {
  const needle = query.toLowerCase();
  const lines = text.split(/\r?\n/);
  const matches: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].toLowerCase().includes(needle)) {
      matches.push(`L${i + 1}: ${lines[i]}`);
    }
  }
  return matches.length > 0 ? matches.join('\n') : `No lines matched query "${query}".`;
}

function sliceLines(text: string, startLine?: number, endLine?: number): string {
  const lines = text.split(/\r?\n/);
  const start = Math.max(1, startLine ?? 1);
  const end = Math.min(lines.length, endLine ?? lines.length);
  if (start > end || start > lines.length) {
    return '';
  }
  return lines.slice(start - 1, end).join('\n');
}

function toolError(err: unknown) {
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: err instanceof Error ? err.message : String(err),
      },
    ],
  };
}

/**
 * Creates an MCP server exposing read-only handoff inspection tools and explicit session export.
 */
export function createMcpServer(opts: McpServerOptions): McpServer {
  const cache =
    opts.cache ??
    new SessionCache(opts.registry, opts.compressor ? { compressor: opts.compressor } : undefined);

  const server = new McpServer({
    name: 'agent-handoff',
    version: '0.1.0',
  });

  server.registerTool(
    'list_sessions',
    {
      description: 'List discovered local agent sessions without reading full session contents.',
      inputSchema: {
        agent: z.string().optional().describe('Optional agent plugin id filter'),
        cwd: z.string().optional().describe('Optional working directory filter'),
        query: z.string().optional().describe('Optional case-insensitive substring search'),
        limit: z.number().int().nonnegative().optional().describe('Maximum sessions to return'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ agent, cwd, query, limit }) => {
      try {
        const sessions = await opts.registry.listAllSessions({ agent, cwd, query, limit });
        return {
          content: [{ type: 'text', text: JSON.stringify(sessions, null, 2) }],
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    'read_handoff',
    {
      description:
        'Read the compressed main.md handoff document and subagent index for a session (read-only, cached).',
      inputSchema: {
        agent: z.string().min(1).describe('Source agent plugin id'),
        sessionId: z.string().min(1).describe('Source session id'),
        detail: ExportDetailPresetSchema.optional().describe(
          'Optional export detail level (conversation | clean | standard | full)',
        ),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ agent, sessionId, detail }) => {
      try {
        const exportProfile = detail ? getExportPreset(detail) : opts.exportProfile;
        const { bundle } = await cache.getRendered(agent, sessionId, { exportProfile });
        const payload = {
          agent,
          sessionId,
          mainMd: bundle.mainMd,
          subagents: summarizeSubagents(bundle.subagents),
          verify: bundle.manifest.verify,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    'read_supplement',
    {
      description:
        'Read lossless history-full.md or nested subagent main.md by anchorId, query, or 1-based line range.',
      inputSchema: {
        agent: z.string().min(1).describe('Source agent plugin id'),
        sessionId: z.string().min(1).describe('Source session id'),
        target: z.enum(['history', 'subagent']).describe('Target supplement document'),
        subagentPath: z
          .string()
          .optional()
          .describe('Optional nested subagent path such as "01-sub1" or "01-sub1/01-child"'),
        anchorId: z
          .string()
          .optional()
          .describe('Optional anchor id (e.g. "call-1" or "compact-1")'),
        query: z.string().optional().describe('Optional case-insensitive line substring search'),
        startLine: z.number().int().positive().optional().describe('1-based inclusive start line'),
        endLine: z.number().int().positive().optional().describe('1-based inclusive end line'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ agent, sessionId, target, subagentPath, anchorId, query, startLine, endLine }) => {
      try {
        const { bundle } = await cache.getRendered(agent, sessionId);
        const resolved = subagentPath ? resolveSubagentBundle(bundle, subagentPath) : bundle;
        let text = target === 'history' ? resolved.historyFullMd : resolved.mainMd;

        if (anchorId !== undefined) {
          text = extractAnchorSection(text, anchorId);
        }
        if (query !== undefined && query.length > 0) {
          text = filterByQuery(text, query);
        }
        if (startLine !== undefined || endLine !== undefined) {
          text = sliceLines(text, startLine, endLine);
        }

        return {
          content: [{ type: 'text', text }],
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    'export_session',
    {
      description:
        'Export a full or incremental recursive handoff bundle (main.md, history-full.md, manifest.json, assets, subagents) to disk.',
      inputSchema: {
        agent: z.string().min(1).describe('Source agent plugin id'),
        sessionId: z.string().min(1).describe('Source session id'),
        detail: ExportDetailPresetSchema.optional().describe(
          'Optional export detail level (conversation | clean | standard | full)',
        ),
        rawOutputs: z
          .boolean()
          .optional()
          .describe('Export raw uncompressed tool outputs in main.md'),
        targetAgent: z
          .string()
          .min(1)
          .optional()
          .describe('Optional target agent plugin id for incremental handoff detection'),
        targetSessionId: z
          .string()
          .min(1)
          .optional()
          .describe('Optional target session id for incremental handoff detection'),
        mode: z
          .enum(['full', 'incremental'])
          .optional()
          .describe('Optional export mode override (full | incremental)'),
        sinceTurn: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Optional 1-based start turn override for incremental export'),
      },
    },
    async ({ agent, sessionId, detail, rawOutputs, targetAgent, targetSessionId, mode, sinceTurn }) => {
      try {
        if ((targetAgent !== undefined) !== (targetSessionId !== undefined)) {
          throw new Error('targetAgent and targetSessionId must be provided together');
        }
        const [sourceSession, targetSession] = await Promise.all([
          cache.getSession(agent, sessionId),
          targetAgent && targetSessionId
            ? cache.getSession(targetAgent, targetSessionId)
            : Promise.resolve(undefined),
        ]);
        const resolvedRawOutputs = rawOutputs ?? opts.rawOutputs;
        const exportProfile = resolveExportProfile({
          ...(detail !== undefined ? { detail } : {}),
          ...(detail === undefined && opts.exportProfile !== undefined
            ? { exportProfile: opts.exportProfile }
            : {}),
          ...(resolvedRawOutputs !== undefined ? { rawOutputs: resolvedRawOutputs } : {}),
        });
        const plan = await resolveIncrementalPlan({
          sourceSession,
          targetSession,
          store: opts.stateStore,
          cache,
          exportProfile,
          compressor: opts.compressor,
          mode,
          manualSinceTurn: sinceTurn,
        });
        const result = await exportSessionBundle(plan.effectiveSession, {
          outRoot: opts.exportRoot ?? defaultExportRoot(),
          ...(opts.compressor !== undefined ? { compressor: opts.compressor } : {}),
          exportProfile,
          incremental: plan.incremental,
          turnFingerprints: plan.sourceTurns,
        });
        recordExportedHandoff(opts.stateStore, plan, result.exportDir);
        const payload = {
          exportDir: result.exportDir,
          mainMdPath: result.mainMdPath,
          historyFullMdPath: result.historyFullMdPath,
          manifestPath: result.manifestPath,
          prompt: result.prompt,
          verify: result.verify,
          handoffId: result.handoffId,
          mode: plan.incremental.mode,
          cutTurnIndex: plan.incremental.cutTurnIndex,
          sinceTurn: plan.incremental.sinceTurn,
          matchedTier: plan.incremental.matchedTier,
        };
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  return server;
}

/**
 * Starts the MCP server connected over stdio transport.
 */
export async function startStdioMcpServer(
  opts: Omit<McpServerOptions, 'cache'> & { cache?: SessionCache },
): Promise<McpServer> {
  const server = createMcpServer(opts);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}
