import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';

export type CompressorMode = 'builtin' | 'rtk-log' | 'rtk-summary' | 'external';

export type ExportDetailPreset = 'conversation' | 'clean' | 'standard' | 'full';
export type ExportDetailMode = ExportDetailPreset | 'custom';
export type ExportToolCallsMode = 'none' | 'mutations' | 'effective' | 'all';
export type ExportToolOutputsMode = 'omitted' | 'compressed' | 'raw';

export interface ExportProfile {
  preset: ExportDetailMode;
  toolCalls: ExportToolCallsMode;
  toolOutputs: ExportToolOutputsMode;
  includeFailedCalls: boolean;
  includeThinking: boolean;
  includeNotices: boolean;
  onlyFinalAssistant: boolean;
}

export const EXPORT_DETAIL_PRESETS: Record<ExportDetailPreset, ExportProfile> = {
  conversation: {
    preset: 'conversation',
    toolCalls: 'none',
    toolOutputs: 'omitted',
    includeFailedCalls: false,
    includeThinking: false,
    includeNotices: false,
    onlyFinalAssistant: true,
  },
  clean: {
    preset: 'clean',
    toolCalls: 'effective',
    toolOutputs: 'compressed',
    includeFailedCalls: false,
    includeThinking: false,
    includeNotices: false,
    onlyFinalAssistant: false,
  },
  standard: {
    preset: 'standard',
    toolCalls: 'all',
    toolOutputs: 'compressed',
    includeFailedCalls: true,
    includeThinking: false,
    includeNotices: true,
    onlyFinalAssistant: false,
  },
  full: {
    preset: 'full',
    toolCalls: 'all',
    toolOutputs: 'raw',
    includeFailedCalls: true,
    includeThinking: true,
    includeNotices: true,
    onlyFinalAssistant: false,
  },
};

const PRESET_NAMES: readonly ExportDetailPreset[] = ['conversation', 'clean', 'standard', 'full'];

function isExportDetailPreset(value: unknown): value is ExportDetailPreset {
  return (
    value === 'conversation' ||
    value === 'clean' ||
    value === 'standard' ||
    value === 'full'
  );
}

/**
 * Returns a fresh clone of the ExportProfile for a built-in detail preset.
 */
export function getExportPreset(preset: ExportDetailPreset): ExportProfile {
  return { ...EXPORT_DETAIL_PRESETS[preset] };
}

/**
 * Returns the matching built-in preset name if all 6 atomic fields match one,
 * otherwise `'custom'`.
 */
export function detectExportPreset(profile: Omit<ExportProfile, 'preset'>): ExportDetailMode {
  for (const name of PRESET_NAMES) {
    const candidate = EXPORT_DETAIL_PRESETS[name];
    if (
      candidate.toolCalls === profile.toolCalls &&
      candidate.toolOutputs === profile.toolOutputs &&
      candidate.includeFailedCalls === profile.includeFailedCalls &&
      candidate.includeThinking === profile.includeThinking &&
      candidate.includeNotices === profile.includeNotices &&
      candidate.onlyFinalAssistant === profile.onlyFinalAssistant
    ) {
      return name;
    }
  }
  return 'custom';
}

/**
 * Resolves an effective ExportProfile from optional `detail` preset, partial
 * `exportProfile` overrides, and legacy `rawOutputs` flag.
 */
export function resolveExportProfile(input?: {
  detail?: ExportDetailPreset;
  exportProfile?: Partial<ExportProfile>;
  rawOutputs?: boolean;
}): ExportProfile {
  let profile: ExportProfile;

  if (input?.detail !== undefined) {
    profile = getExportPreset(input.detail);
  } else if (input?.exportProfile !== undefined) {
    const partial = input.exportProfile;
    const base = isExportDetailPreset(partial.preset)
      ? getExportPreset(partial.preset)
      : getExportPreset('standard');
    const merged: Omit<ExportProfile, 'preset'> = {
      toolCalls: partial.toolCalls ?? base.toolCalls,
      toolOutputs: partial.toolOutputs ?? base.toolOutputs,
      includeFailedCalls: partial.includeFailedCalls ?? base.includeFailedCalls,
      includeThinking: partial.includeThinking ?? base.includeThinking,
      includeNotices: partial.includeNotices ?? base.includeNotices,
      onlyFinalAssistant: partial.onlyFinalAssistant ?? base.onlyFinalAssistant,
    };
    profile = {
      preset: detectExportPreset(merged),
      ...merged,
    };
  } else {
    profile = getExportPreset('standard');
  }

  if (input?.rawOutputs === true) {
    const nextAtomic: Omit<ExportProfile, 'preset'> = {
      toolCalls: profile.toolCalls,
      toolOutputs: 'raw',
      includeFailedCalls: profile.includeFailedCalls,
      includeThinking: profile.includeThinking,
      includeNotices: profile.includeNotices,
      onlyFinalAssistant: profile.onlyFinalAssistant,
    };
    profile = {
      preset: detectExportPreset(nextAtomic),
      ...nextAtomic,
    };
  }

  return profile;
}

/**
 * Produces a deterministic short cache key encoding all 6 atomic profile fields.
 */
export function serializeExportProfileKey(profile: ExportProfile): string {
  return `${profile.toolCalls}:${profile.toolOutputs}:${+profile.includeFailedCalls}:${+profile.includeThinking}:${+profile.includeNotices}:${+profile.onlyFinalAssistant}`;
}

export interface CompressorConfig {
  mode: CompressorMode;
  rtkPath: string;
  minLinesForRtk: number;
  timeoutMs: number;
  externalCommand: string[];
}

export interface ExportConfig {
  detail: ExportDetailMode;
  profile: ExportProfile;
  /** @deprecated Kept for backward compatibility; mirrors profile.toolOutputs === 'raw'. */
  rawOutputs: boolean;
}

export interface HandoffConfig {
  exportDir?: string;
  export: ExportConfig;
  compressor: CompressorConfig;
}

export const DEFAULT_CONFIG: HandoffConfig = {
  export: {
    detail: 'standard',
    profile: getExportPreset('standard'),
    rawOutputs: false,
  },
  compressor: {
    mode: 'builtin',
    rtkPath: 'rtk',
    minLinesForRtk: 20,
    timeoutMs: 3000,
    externalCommand: [],
  },
};

export const CompressorModeSchema = z.enum(['builtin', 'rtk-log', 'rtk-summary', 'external']);

export const ExportDetailPresetSchema = z.enum(['conversation', 'clean', 'standard', 'full']);
export const ExportDetailModeSchema = z.enum([
  'conversation',
  'clean',
  'standard',
  'full',
  'custom',
]);
export const ExportToolCallsModeSchema = z.enum(['none', 'mutations', 'effective', 'all']);
export const ExportToolOutputsModeSchema = z.enum(['omitted', 'compressed', 'raw']);

export const ExportProfileSchema: z.ZodType<ExportProfile, z.ZodTypeDef, unknown> = z.object({
  preset: ExportDetailModeSchema,
  toolCalls: ExportToolCallsModeSchema,
  toolOutputs: ExportToolOutputsModeSchema,
  includeFailedCalls: z.boolean(),
  includeThinking: z.boolean(),
  includeNotices: z.boolean(),
  onlyFinalAssistant: z.boolean(),
});

export const CompressorConfigSchema = z.object({
  mode: CompressorModeSchema.default(DEFAULT_CONFIG.compressor.mode),
  rtkPath: z.string().trim().min(1).default(DEFAULT_CONFIG.compressor.rtkPath),
  minLinesForRtk: z.number().int().min(1).default(DEFAULT_CONFIG.compressor.minLinesForRtk),
  timeoutMs: z.number().int().min(100).max(60_000).default(DEFAULT_CONFIG.compressor.timeoutMs),
  externalCommand: z.array(z.string()).default([]),
});

const PartialExportProfileInputSchema = z.object({
  preset: ExportDetailModeSchema.optional(),
  toolCalls: ExportToolCallsModeSchema.optional(),
  toolOutputs: ExportToolOutputsModeSchema.optional(),
  includeFailedCalls: z.boolean().optional(),
  includeThinking: z.boolean().optional(),
  includeNotices: z.boolean().optional(),
  onlyFinalAssistant: z.boolean().optional(),
});

export const ExportConfigSchema: z.ZodType<ExportConfig, z.ZodTypeDef, unknown> = z
  .object({
    detail: ExportDetailModeSchema.optional(),
    profile: PartialExportProfileInputSchema.optional(),
    rawOutputs: z.boolean().optional(),
  })
  .transform((raw): ExportConfig => {
    let profile: ExportProfile;
    if (raw.profile !== undefined) {
      profile = resolveExportProfile({ exportProfile: raw.profile });
    } else if (isExportDetailPreset(raw.detail)) {
      profile = getExportPreset(raw.detail);
    } else if (raw.rawOutputs === true) {
      profile = getExportPreset('full');
    } else {
      profile = getExportPreset('standard');
    }

    return {
      detail: profile.preset,
      profile,
      rawOutputs: profile.toolOutputs === 'raw',
    };
  });

export const HandoffConfigSchema: z.ZodType<HandoffConfig, z.ZodTypeDef, unknown> = z.object({
  exportDir: z.string().trim().min(1).optional(),
  export: ExportConfigSchema.default(() => ({
    detail: 'standard',
    profile: getExportPreset('standard'),
    rawOutputs: false,
  })),
  compressor: CompressorConfigSchema.default({
    ...DEFAULT_CONFIG.compressor,
    externalCommand: [],
  }),
});

function cloneExportConfig(exportCfg: ExportConfig): ExportConfig {
  return {
    detail: exportCfg.detail,
    profile: { ...exportCfg.profile },
    rawOutputs: exportCfg.rawOutputs,
  };
}

function cloneDefaultConfig(): HandoffConfig {
  return {
    export: cloneExportConfig(DEFAULT_CONFIG.export),
    compressor: {
      ...DEFAULT_CONFIG.compressor,
      externalCommand: [],
    },
  };
}

function splitCommandArgs(raw: string): string[] {
  const matches = raw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g);
  if (!matches) {
    return [];
  }
  return matches.map((token) =>
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
      ? token.slice(1, -1)
      : token,
  );
}

/**
 * Resolves the persistent config file path from `AGENT_HANDOFF_CONFIG_PATH`
 * or `~/.agent-handoff/config.json`.
 */
export function defaultConfigPath(): string {
  const override = process.env.AGENT_HANDOFF_CONFIG_PATH?.trim();
  return override && override.length > 0
    ? override
    : path.join(os.homedir(), '.agent-handoff', 'config.json');
}

function applyEnvOverrides(config: HandoffConfig): HandoffConfig {
  const exportDir = process.env.AGENT_HANDOFF_EXPORT_DIR?.trim();
  if (exportDir && exportDir.length > 0) {
    config.exportDir = exportDir;
  }

  const rawCmd = process.env.AGENT_HANDOFF_COMPRESSOR_CMD?.trim();
  const cmdParts = rawCmd ? splitCommandArgs(rawCmd) : [];
  if (cmdParts.length > 0) {
    config.compressor.externalCommand = cmdParts;
  }

  const modeEnv = process.env.AGENT_HANDOFF_COMPRESSOR_MODE?.trim();
  const modeParsed = modeEnv ? CompressorModeSchema.safeParse(modeEnv) : undefined;
  if (modeParsed?.success) {
    config.compressor.mode = modeParsed.data;
  } else if (process.env.AGENT_HANDOFF_USE_RTK?.trim() === '1') {
    config.compressor.mode = 'rtk-log';
  } else if (cmdParts.length > 0) {
    config.compressor.mode = 'external';
  }

  return config;
}

/**
 * Loads persistent config from disk, merges defaults, and optionally applies
 * environment overrides (`applyEnv` defaults to `true`). Never throws on missing
 * or corrupt config files.
 */
export async function loadConfig(
  configPath?: string,
  opts?: { applyEnv?: boolean },
): Promise<HandoffConfig> {
  const targetPath = configPath ?? defaultConfigPath();
  let base = cloneDefaultConfig();

  try {
    const raw = await readFile(targetPath, 'utf8');
    const parsedJson: unknown = JSON.parse(raw);
    const result = HandoffConfigSchema.safeParse(parsedJson);
    if (result.success) {
      base = {
        ...(result.data.exportDir !== undefined ? { exportDir: result.data.exportDir } : {}),
        export: cloneExportConfig(result.data.export),
        compressor: {
          ...result.data.compressor,
          externalCommand: [...result.data.compressor.externalCommand],
        },
      };
    }
  } catch {
    // Missing or unreadable/corrupt config file falls back cleanly to defaults
  }

  return opts?.applyEnv === false ? base : applyEnvOverrides(base);
}

/**
 * Validates `config` with Zod and writes it atomically to `configPath`
 * (or `defaultConfigPath()`) via temp file + rename.
 */
export async function saveConfig(
  config: HandoffConfig,
  configPath?: string,
): Promise<HandoffConfig> {
  const validated = HandoffConfigSchema.parse(config);
  const normalized: HandoffConfig = {
    ...(validated.exportDir !== undefined ? { exportDir: validated.exportDir } : {}),
    export: cloneExportConfig(validated.export),
    compressor: {
      ...validated.compressor,
      externalCommand: [...validated.compressor.externalCommand],
    },
  };

  const targetPath = configPath ?? defaultConfigPath();
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${randomBytes(6).toString('hex')}`;

  try {
    await writeFile(tmpPath, `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  return normalized;
}
