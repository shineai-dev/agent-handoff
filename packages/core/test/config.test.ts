import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  defaultConfigPath,
  detectExportPreset,
  EXPORT_DETAIL_PRESETS,
  getExportPreset,
  HandoffConfigSchema,
  loadConfig,
  resolveExportProfile,
  saveConfig,
  serializeExportProfileKey,
  type HandoffConfig,
} from '@agent-handoff/core';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-handoff-config-'));
  tempDirs.push(dir);
  return dir;
}

const ENV_KEYS = [
  'AGENT_HANDOFF_CONFIG_PATH',
  'AGENT_HANDOFF_COMPRESSOR_MODE',
  'AGENT_HANDOFF_USE_RTK',
  'AGENT_HANDOFF_COMPRESSOR_CMD',
  'AGENT_HANDOFF_EXPORT_DIR',
] as const;

afterEach(async () => {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('config store', () => {
  it('resolves defaultConfigPath from AGENT_HANDOFF_CONFIG_PATH or homedir', () => {
    delete process.env.AGENT_HANDOFF_CONFIG_PATH;
    expect(defaultConfigPath()).toBe(path.join(os.homedir(), '.agent-handoff', 'config.json'));

    process.env.AGENT_HANDOFF_CONFIG_PATH = '/tmp/custom-agent-handoff-config.json';
    expect(defaultConfigPath()).toBe('/tmp/custom-agent-handoff-config.json');
  });

  it('returns DEFAULT_CONFIG when config file does not exist', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'missing.json');

    const loaded = await loadConfig(cfgPath);
    expect(loaded).toEqual(DEFAULT_CONFIG);
    expect(loaded).not.toBe(DEFAULT_CONFIG);
  });

  it('merges partial config files with defaults', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'partial.json');
    await writeFile(
      cfgPath,
      JSON.stringify({
        export: { rawOutputs: true },
        compressor: { mode: 'rtk-summary' },
      }),
      'utf8',
    );

    const loaded = await loadConfig(cfgPath);
    expect(loaded.export.rawOutputs).toBe(true);
    expect(loaded.export.detail).toBe('full');
    expect(loaded.export.profile).toEqual(EXPORT_DETAIL_PRESETS.full);
    expect(loaded.compressor.mode).toBe('rtk-summary');
    expect(loaded.compressor.rtkPath).toBe(DEFAULT_CONFIG.compressor.rtkPath);
    expect(loaded.compressor.minLinesForRtk).toBe(DEFAULT_CONFIG.compressor.minLinesForRtk);
    expect(loaded.compressor.timeoutMs).toBe(DEFAULT_CONFIG.compressor.timeoutMs);
    expect(loaded.compressor.externalCommand).toEqual([]);
  });

  it('falls back safely to defaults on corrupt JSON or invalid schema without throwing', async () => {
    const dir = await makeTempDir();
    const corruptPath = path.join(dir, 'corrupt.json');
    await writeFile(corruptPath, '{ not valid json !!!', 'utf8');

    expect(await loadConfig(corruptPath)).toEqual(DEFAULT_CONFIG);

    const invalidSchemaPath = path.join(dir, 'invalid-schema.json');
    await writeFile(
      invalidSchemaPath,
      JSON.stringify({ compressor: { mode: 'unknown-mode', timeoutMs: -5 } }),
      'utf8',
    );

    expect(await loadConfig(invalidSchemaPath)).toEqual(DEFAULT_CONFIG);
  });

  it('validates with Zod and saves atomically via tmp + rename, overwriting cleanly', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'nested', 'config.json');

    const nextConfig: HandoffConfig = {
      exportDir: path.join(dir, 'exports'),
      export: {
        detail: 'full',
        profile: getExportPreset('full'),
        rawOutputs: true,
      },
      compressor: {
        mode: 'rtk-log',
        rtkPath: '/usr/local/bin/rtk',
        minLinesForRtk: 25,
        timeoutMs: 4500,
        externalCommand: ['node', 'comp.js'],
      },
    };

    const saved = await saveConfig(nextConfig, cfgPath);
    expect(saved).toEqual(nextConfig);
    expect(existsSync(cfgPath)).toBe(true);

    const rawOnDisk = JSON.parse(await readFile(cfgPath, 'utf8'));
    expect(HandoffConfigSchema.parse(rawOnDisk)).toEqual(nextConfig);

    const reloaded = await loadConfig(cfgPath);
    expect(reloaded).toEqual(nextConfig);

    // Overwrite atomically
    const updated: HandoffConfig = {
      ...nextConfig,
      export: {
        detail: 'standard',
        profile: getExportPreset('standard'),
        rawOutputs: false,
      },
      compressor: { ...nextConfig.compressor, mode: 'builtin' },
    };
    await saveConfig(updated, cfgPath);
    expect(await loadConfig(cfgPath)).toEqual(updated);
  });

  it('rejects invalid configs in saveConfig via Zod validation', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'invalid-save.json');

    await expect(
      saveConfig(
        {
          export: {
            detail: 'standard',
            profile: getExportPreset('standard'),
            rawOutputs: false,
          },
          compressor: {
            mode: 'invalid' as HandoffConfig['compressor']['mode'],
            rtkPath: 'rtk',
            minLinesForRtk: 20,
            timeoutMs: 3000,
            externalCommand: [],
          },
        },
        cfgPath,
      ),
    ).rejects.toThrow();

    expect(existsSync(cfgPath)).toBe(false);
  });

  it('applies environment overrides in loadConfig', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'config.json');
    await saveConfig(DEFAULT_CONFIG, cfgPath);

    process.env.AGENT_HANDOFF_EXPORT_DIR = '/tmp/env-exports';
    process.env.AGENT_HANDOFF_USE_RTK = '1';
    let loaded = await loadConfig(cfgPath);
    expect(loaded.exportDir).toBe('/tmp/env-exports');
    expect(loaded.compressor.mode).toBe('rtk-log');

    process.env.AGENT_HANDOFF_COMPRESSOR_MODE = 'rtk-summary';
    loaded = await loadConfig(cfgPath);
    expect(loaded.compressor.mode).toBe('rtk-summary');

    delete process.env.AGENT_HANDOFF_USE_RTK;
    delete process.env.AGENT_HANDOFF_COMPRESSOR_MODE;
    process.env.AGENT_HANDOFF_COMPRESSOR_CMD = 'node "my compressor.js" --fast';
    loaded = await loadConfig(cfgPath);
    expect(loaded.compressor.mode).toBe('external');
    expect(loaded.compressor.externalCommand).toEqual(['node', 'my compressor.js', '--fast']);
  });

  it('ignores environment overrides when loadConfig is called with { applyEnv: false }', async () => {
    const dir = await makeTempDir();
    const cfgPath = path.join(dir, 'config.json');
    await saveConfig(
      {
        ...DEFAULT_CONFIG,
        export: {
          detail: 'full',
          profile: getExportPreset('full'),
          rawOutputs: true,
        },
        compressor: { ...DEFAULT_CONFIG.compressor, mode: 'rtk-summary' },
      },
      cfgPath,
    );

    process.env.AGENT_HANDOFF_EXPORT_DIR = '/tmp/env-only-export';
    process.env.AGENT_HANDOFF_USE_RTK = '1';
    process.env.AGENT_HANDOFF_COMPRESSOR_MODE = 'external';
    process.env.AGENT_HANDOFF_COMPRESSOR_CMD = 'node env-cmd.js';

    const diskOnly = await loadConfig(cfgPath, { applyEnv: false });
    expect(diskOnly.exportDir).toBeUndefined();
    expect(diskOnly.export.rawOutputs).toBe(true);
    expect(diskOnly.compressor.mode).toBe('rtk-summary');
    expect(diskOnly.compressor.externalCommand).toEqual([]);

    const withEnv = await loadConfig(cfgPath);
    expect(withEnv.exportDir).toBe('/tmp/env-only-export');
    expect(withEnv.compressor.mode).toBe('external');
    expect(withEnv.compressor.externalCommand).toEqual(['node', 'env-cmd.js']);
  });
});

describe('export detail presets & profiles', () => {
  it('defines conversation, clean, standard, and full presets with expected atomic flags', () => {
    expect(EXPORT_DETAIL_PRESETS.conversation).toEqual({
      preset: 'conversation',
      toolCalls: 'none',
      toolOutputs: 'omitted',
      includeFailedCalls: false,
      includeThinking: false,
      includeNotices: false,
      onlyFinalAssistant: true,
    });
    expect(EXPORT_DETAIL_PRESETS.clean).toEqual({
      preset: 'clean',
      toolCalls: 'effective',
      toolOutputs: 'compressed',
      includeFailedCalls: false,
      includeThinking: false,
      includeNotices: false,
      onlyFinalAssistant: false,
    });
    expect(EXPORT_DETAIL_PRESETS.standard).toEqual({
      preset: 'standard',
      toolCalls: 'all',
      toolOutputs: 'compressed',
      includeFailedCalls: true,
      includeThinking: false,
      includeNotices: true,
      onlyFinalAssistant: false,
    });
    expect(EXPORT_DETAIL_PRESETS.full).toEqual({
      preset: 'full',
      toolCalls: 'all',
      toolOutputs: 'raw',
      includeFailedCalls: true,
      includeThinking: true,
      includeNotices: true,
      onlyFinalAssistant: false,
    });

    const cloned = getExportPreset('clean');
    cloned.includeNotices = true;
    expect(EXPORT_DETAIL_PRESETS.clean.includeNotices).toBe(false);
  });

  it('detectExportPreset returns exact preset name or custom', () => {
    expect(
      detectExportPreset({
        toolCalls: 'effective',
        toolOutputs: 'compressed',
        includeFailedCalls: false,
        includeThinking: false,
        includeNotices: false,
        onlyFinalAssistant: false,
      }),
    ).toBe('clean');

    expect(
      detectExportPreset({
        toolCalls: 'mutations',
        toolOutputs: 'omitted',
        includeFailedCalls: false,
        includeThinking: false,
        includeNotices: false,
        onlyFinalAssistant: false,
      }),
    ).toBe('custom');
  });

  it('resolveExportProfile handles priority, rawOutputs backward compat, and serializeExportProfileKey', () => {
    expect(resolveExportProfile()).toEqual(EXPORT_DETAIL_PRESETS.standard);
    expect(resolveExportProfile({ detail: 'conversation' })).toEqual(
      EXPORT_DETAIL_PRESETS.conversation,
    );

    expect(
      resolveExportProfile({
        exportProfile: {
          preset: 'clean',
          includeNotices: true,
        },
      }),
    ).toEqual({
      preset: 'custom',
      toolCalls: 'effective',
      toolOutputs: 'compressed',
      includeFailedCalls: false,
      includeThinking: false,
      includeNotices: true,
      onlyFinalAssistant: false,
    });

    expect(resolveExportProfile({ rawOutputs: true })).toEqual({
      preset: 'custom',
      toolCalls: 'all',
      toolOutputs: 'raw',
      includeFailedCalls: true,
      includeThinking: false,
      includeNotices: true,
      onlyFinalAssistant: false,
    });

    const keyStd = serializeExportProfileKey(getExportPreset('standard'));
    const keyClean = serializeExportProfileKey(getExportPreset('clean'));
    expect(keyStd).not.toBe(keyClean);
    expect(serializeExportProfileKey(getExportPreset('standard'))).toBe(keyStd);
  });

  it('hydrates detail-only, custom-profile, and legacy rawOutputs configs in ExportConfigSchema', async () => {
    const dir = await makeTempDir();

    const detailOnlyPath = path.join(dir, 'detail-only.json');
    await writeFile(detailOnlyPath, JSON.stringify({ export: { detail: 'clean' } }), 'utf8');
    const detailLoaded = await loadConfig(detailOnlyPath);
    expect(detailLoaded.export).toEqual({
      detail: 'clean',
      profile: EXPORT_DETAIL_PRESETS.clean,
      rawOutputs: false,
    });

    const fullPath = path.join(dir, 'detail-full.json');
    await writeFile(fullPath, JSON.stringify({ export: { detail: 'full' } }), 'utf8');
    const fullLoaded = await loadConfig(fullPath);
    expect(fullLoaded.export).toEqual({
      detail: 'full',
      profile: EXPORT_DETAIL_PRESETS.full,
      rawOutputs: true,
    });

    const customPath = path.join(dir, 'custom-profile.json');
    await writeFile(
      customPath,
      JSON.stringify({
        export: {
          profile: {
            preset: 'standard',
            toolCalls: 'mutations',
            toolOutputs: 'omitted',
            includeFailedCalls: false,
            includeThinking: false,
            includeNotices: false,
            onlyFinalAssistant: false,
          },
        },
      }),
      'utf8',
    );
    const customLoaded = await loadConfig(customPath);
    expect(customLoaded.export.detail).toBe('custom');
    expect(customLoaded.export.profile.preset).toBe('custom');
    expect(customLoaded.export.rawOutputs).toBe(false);
  });
});
