import { z } from 'zod';
import type {
  AgentPlugin,
  IntersectionTier,
  LossEntry,
  Manifest,
  ManifestHandoff,
  UsageStats,
  VerifyReport,
} from './types.js';

export const SubagentStatusSchema = z.enum(['done', 'pending', 'aborted']);

export const IntersectionTierSchema: z.ZodType<IntersectionTier> = z.enum([
  'manual',
  'stamp-db',
  'stamp-stateless',
  'turn-hash',
  'none',
]);

export const ManifestHandoffSchema: z.ZodType<ManifestHandoff> = z.object({
  handoffId: z.string().min(1),
  parentHandoffId: z.string().optional(),
  mode: z.enum(['full', 'incremental']),
  cutTurnIndex: z.number().int().nonnegative(),
  endTurnIndex: z.number().int().nonnegative(),
  targetAgent: z.string().optional(),
  targetSessionId: z.string().optional(),
  matchedTier: IntersectionTierSchema.optional(),
  lineage: z.array(
    z.object({
      handoffId: z.string().min(1),
      sourceAgent: z.string().min(1),
      sourceSessionId: z.string().min(1),
      startTurn: z.number().int().nonnegative(),
      endTurn: z.number().int().nonnegative(),
      exportDir: z.string().optional(),
    }),
  ),
  turnFingerprints: z
    .array(
      z.object({
        turnIndex: z.number().int().positive(),
        userHash: z.string().min(1),
        dialogHash: z.string().min(1),
        execHash: z.string().min(1),
        anchorId: z.string().min(1),
      }),
    )
    .optional(),
});

export const LossStageSchema = z.enum([
  'discover',
  'parse',
  'normalize',
  'select',
  'merge',
  'render',
  'verify',
]);

export const LossEntrySchema: z.ZodType<LossEntry> = z.object({
  stage: LossStageSchema,
  code: z.string().min(1),
  message: z.string(),
  count: z.number().int().nonnegative().optional(),
});

export const UsageStatsSchema: z.ZodType<UsageStats> = z.object({
  total: z.object({
    input: z.number(),
    output: z.number(),
    cacheRead: z.number(),
    cacheWrite: z.number(),
    costUsd: z.number().optional(),
  }),
  lastContextTokens: z.number().optional(),
  subagentTokensIncluded: z.boolean().optional(),
});

export const VerifyReportSchema: z.ZodType<VerifyReport> = z.object({
  ok: z.boolean(),
  checks: z.array(
    z.object({
      name: z.string().min(1),
      passed: z.boolean(),
      expected: z.number().optional(),
      actual: z.number().optional(),
      message: z.string().optional(),
    }),
  ),
});

export const AgentPluginSchema: z.ZodType<AgentPlugin> = z
  .object({
    id: z.string().min(1),
    displayName: z.string().min(1),
    version: z.string(),
    detect: z.custom<AgentPlugin['detect']>((v) => typeof v === 'function', {
      message: 'Expected function',
    }),
    listSessions: z.custom<AgentPlugin['listSessions']>((v) => typeof v === 'function', {
      message: 'Expected function',
    }),
    listProjects: z.custom<AgentPlugin['listProjects']>((v) => typeof v === 'function', {
      message: 'Expected function',
    }),
    parseSession: z.custom<AgentPlugin['parseSession']>((v) => typeof v === 'function', {
      message: 'Expected function',
    }),
  })
  .passthrough();

export const ManifestSchema: z.ZodType<Manifest> = z.object({
  format: z.literal('agent-handoff/1'),
  exportedAt: z.string().min(1),
  source: z.object({
    agent: z.string().min(1),
    sessionId: z.string().min(1),
    path: z.string().min(1),
    cwd: z.string().min(1),
    gitBranch: z.string().optional(),
    parserVersion: z.string().min(1),
  }),
  tree: z.object({
    leaves: z.array(z.string()),
    chosenLeafId: z.string(),
    branchCount: z.number().int().nonnegative(),
    compactionCount: z.number().int().nonnegative(),
  }),
  subagents: z.array(
    z.object({
      id: z.string().min(1),
      role: z.string().optional(),
      status: SubagentStatusSchema,
      dir: z.string().min(1),
    }),
  ),
  usage: UsageStatsSchema.optional(),
  losses: z.array(LossEntrySchema),
  verify: VerifyReportSchema,
  handoff: ManifestHandoffSchema.optional(),
});
