import type {
  CompressorMode,
  ExportDetailMode,
  ExportDetailPreset,
  ExportProfile,
  ExportToolCallsMode,
  ExportToolOutputsMode,
  HandoffConfig,
  RtkDetectionResult,
} from '@agent-handoff/core';
import { useEffect, useState } from 'preact/hooks';

export interface SettingsModalProps {
  open: boolean;
  config: HandoffConfig;
  rtk: RtkDetectionResult | null;
  saving: boolean;
  error?: string | null;
  onClose: () => void;
  onSave: (next: HandoffConfig) => Promise<void>;
}

const MODE_OPTIONS: Array<{ value: CompressorMode; label: string }> = [
  { value: 'builtin', label: '内置规则压缩（默认，零依赖）' },
  { value: 'rtk-log', label: 'RTK log 模式（stdin 管道，零副作用）' },
  { value: 'rtk-summary', label: 'RTK summary 模式（只读临时文件）' },
  { value: 'external', label: '自定义外部压缩命令' },
];

const EXPORT_PRESETS: Record<ExportDetailPreset, ExportProfile> = {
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

const DETAIL_OPTIONS: Array<{ value: ExportDetailMode; label: string }> = [
  { value: 'conversation', label: '纯对话（仅 User + Assistant 最终回复）' },
  { value: 'clean', label: '精简去噪（过滤失败/中断调用）' },
  { value: 'standard', label: '标准压缩（默认）' },
  { value: 'full', label: '完整原文（未压缩输出 + 思考内容）' },
  { value: 'custom', label: '自定义' },
];

const TOOL_CALLS_OPTIONS: Array<{ value: ExportToolCallsMode; label: string }> = [
  { value: 'none', label: '不导出' },
  { value: 'mutations', label: '仅写文件与命令' },
  { value: 'effective', label: '仅有效调用' },
  { value: 'all', label: '全部' },
];

const TOOL_OUTPUTS_OPTIONS: Array<{ value: ExportToolOutputsMode; label: string }> = [
  { value: 'omitted', label: '仅命令与状态' },
  { value: 'compressed', label: '压缩输出' },
  { value: 'raw', label: '完整原文' },
];

function detectPreset(profile: Omit<ExportProfile, 'preset'>): ExportDetailMode {
  for (const name of PRESET_NAMES) {
    const candidate = EXPORT_PRESETS[name];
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

function resolveInitialProfile(config: HandoffConfig): ExportProfile {
  if (config.export?.profile) {
    return { ...config.export.profile };
  }
  const detail = config.export?.detail;
  if (detail && detail !== 'custom' && detail in EXPORT_PRESETS) {
    return { ...EXPORT_PRESETS[detail] };
  }
  if (config.export?.rawOutputs) {
    return { ...EXPORT_PRESETS.full };
  }
  return { ...EXPORT_PRESETS.standard };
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

function formatCommandArgs(args: string[]): string {
  return args
    .map((arg) => (/\s|["']/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
    .join(' ');
}

function clampInt(raw: string, fallback: number, min: number, max?: number): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  const bounded = Math.max(min, parsed);
  return max !== undefined ? Math.min(max, bounded) : bounded;
}

/**
 * Accessible settings modal for configuring output compression (builtin / RTK / external)
 * and default export directory / raw-output preferences.
 */
export function SettingsModal({
  open,
  config,
  rtk,
  saving,
  error,
  onClose,
  onSave,
}: SettingsModalProps) {
  const [mode, setMode] = useState<CompressorMode>(config.compressor.mode);
  const [rtkPath, setRtkPath] = useState(config.compressor.rtkPath);
  const [minLines, setMinLines] = useState(String(config.compressor.minLinesForRtk));
  const [timeoutMs, setTimeoutMs] = useState(String(config.compressor.timeoutMs));
  const [externalCommandText, setExternalCommandText] = useState(
    formatCommandArgs(config.compressor.externalCommand),
  );
  const [exportDir, setExportDir] = useState(config.exportDir ?? '');
  const [draftProfile, setDraftProfile] = useState<ExportProfile>(() => resolveInitialProfile(config));

  useEffect(() => {
    if (!open) return;
    setMode(config.compressor.mode);
    setRtkPath(config.compressor.rtkPath);
    setMinLines(String(config.compressor.minLinesForRtk));
    setTimeoutMs(String(config.compressor.timeoutMs));
    setExternalCommandText(formatCommandArgs(config.compressor.externalCommand));
    setExportDir(config.exportDir ?? '');
    setDraftProfile(resolveInitialProfile(config));
  }, [open, config]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, saving, onClose]);

  if (!open) return null;

  const updateAtomic = (patch: Partial<Omit<ExportProfile, 'preset'>>) => {
    setDraftProfile((prev) => {
      const merged: Omit<ExportProfile, 'preset'> = {
        toolCalls: patch.toolCalls ?? prev.toolCalls,
        toolOutputs: patch.toolOutputs ?? prev.toolOutputs,
        includeFailedCalls: patch.includeFailedCalls ?? prev.includeFailedCalls,
        includeThinking: patch.includeThinking ?? prev.includeThinking,
        includeNotices: patch.includeNotices ?? prev.includeNotices,
        onlyFinalAssistant: patch.onlyFinalAssistant ?? prev.onlyFinalAssistant,
      };
      return {
        ...merged,
        preset: detectPreset(merged),
      };
    });
  };

  const handleSubmit = async (e: Event) => {
    e.preventDefault();
    const trimmedExportDir = exportDir.trim();
    const resolvedPreset = detectPreset(draftProfile);
    const nextProfile: ExportProfile = {
      ...draftProfile,
      preset: resolvedPreset,
    };
    const next: HandoffConfig = {
      ...(trimmedExportDir.length > 0 ? { exportDir: trimmedExportDir } : {}),
      export: {
        detail: resolvedPreset,
        profile: nextProfile,
        rawOutputs: nextProfile.toolOutputs === 'raw',
      },
      compressor: {
        mode,
        rtkPath: rtkPath.trim() || 'rtk',
        minLinesForRtk: clampInt(minLines, config.compressor.minLinesForRtk, 1),
        timeoutMs: clampInt(timeoutMs, config.compressor.timeoutMs, 100, 60_000),
        externalCommand: splitCommandArgs(externalCommandText.trim()),
      },
    };
    await onSave(next);
  };

  return (
    <div
      class="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onClose();
        }
      }}
    >
      <div
        class="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-modal-title"
      >
        <div class="modal-header">
          <h2 id="settings-modal-title" class="modal-title">
            压缩与导出设置
          </h2>
          <button
            type="button"
            class="btn btn-sm"
            aria-label="关闭设置"
            disabled={saving}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)}>
          <div class="modal-body">
            <div class="rtk-status-box">
              <div class="rtk-status-row">
                <span class="rtk-status-label">RTK 本地检测</span>
                {rtk?.available ? (
                  <span class="pill pill-ok">✓ 已检测到本地 RTK</span>
                ) : (
                  <span class="pill pill-warn">未检测到本地 rtk</span>
                )}
              </div>
              {rtk?.available ? (
                <div class="rtk-status-meta mono">
                  {rtk.version ? `版本: ${rtk.version} · ` : ''}
                  路径: {rtk.path}
                </div>
              ) : (
                <div class="rtk-status-hint">
                  <div>
                    可安装 RTK：<code class="mono">winget install rtk-ai.rtk</code> /{' '}
                    <code class="mono">brew install rtk</code>
                  </div>
                  <div>选择 RTK 模式时如未安装将自动回退到内置压缩器。</div>
                </div>
              )}
            </div>

            <div class="form-group">
              <label for="settings-compressor-mode">压缩器模式</label>
              <select
                id="settings-compressor-mode"
                class="filter-select"
                value={mode}
                onChange={(e) => setMode(e.currentTarget.value as CompressorMode)}
              >
                {MODE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div class="form-row">
              <div class="form-group">
                <label for="settings-rtk-path">RTK 路径</label>
                <input
                  id="settings-rtk-path"
                  type="text"
                  class="filter-input mono"
                  value={rtkPath}
                  placeholder="rtk"
                  onInput={(e) => setRtkPath(e.currentTarget.value)}
                />
              </div>

              <div class="form-group">
                <label for="settings-min-lines">RTK 最小触发行数</label>
                <input
                  id="settings-min-lines"
                  type="number"
                  min="1"
                  class="filter-input"
                  value={minLines}
                  onInput={(e) => setMinLines(e.currentTarget.value)}
                />
              </div>

              <div class="form-group">
                <label for="settings-timeout-ms">超时毫秒</label>
                <input
                  id="settings-timeout-ms"
                  type="number"
                  min="100"
                  max="60000"
                  class="filter-input"
                  value={timeoutMs}
                  onInput={(e) => setTimeoutMs(e.currentTarget.value)}
                />
              </div>
            </div>

            {mode === 'external' ? (
              <div class="form-group">
                <label for="settings-external-cmd">外部命令</label>
                <input
                  id="settings-external-cmd"
                  type="text"
                  class="filter-input mono"
                  value={externalCommandText}
                  placeholder='例如: python3 compress.py --mode compact'
                  onInput={(e) => setExternalCommandText(e.currentTarget.value)}
                />
              </div>
            ) : null}

            <div class="form-group">
              <label for="settings-export-dir">默认导出目录</label>
              <input
                id="settings-export-dir"
                type="text"
                class="filter-input mono"
                value={exportDir}
                placeholder="~/.agent-handoff/exports"
                onInput={(e) => setExportDir(e.currentTarget.value)}
              />
            </div>

            <div class="form-group">
              <label for="settings-export-detail">默认导出详细度</label>
              <select
                id="settings-export-detail"
                class="filter-select"
                value={draftProfile.preset}
                onChange={(e) => {
                  const nextVal = e.currentTarget.value as ExportDetailMode;
                  if (nextVal !== 'custom') {
                    setDraftProfile({ ...EXPORT_PRESETS[nextVal] });
                  } else {
                    setDraftProfile((prev) => ({ ...prev, preset: 'custom' }));
                  }
                }}
              >
                {DETAIL_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <details class="advanced-export-details">
              <summary>高级导出选项（细粒度微调）</summary>
              <div class="advanced-export-grid">
                <div class="form-group">
                  <label for="settings-tool-calls">工具调用过滤</label>
                  <select
                    id="settings-tool-calls"
                    class="filter-select"
                    value={draftProfile.toolCalls}
                    onChange={(e) =>
                      updateAtomic({ toolCalls: e.currentTarget.value as ExportToolCallsMode })
                    }
                  >
                    {TOOL_CALLS_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div class="form-group">
                  <label for="settings-tool-outputs">工具输出方式</label>
                  <select
                    id="settings-tool-outputs"
                    class="filter-select"
                    value={draftProfile.toolOutputs}
                    onChange={(e) =>
                      updateAtomic({ toolOutputs: e.currentTarget.value as ExportToolOutputsMode })
                    }
                  >
                    {TOOL_OUTPUTS_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <label class="form-checkbox">
                  <input
                    type="checkbox"
                    checked={draftProfile.includeFailedCalls}
                    onChange={(e) =>
                      updateAtomic({ includeFailedCalls: e.currentTarget.checked })
                    }
                  />
                  <span>保留失败/中断调用</span>
                </label>

                <label class="form-checkbox">
                  <input
                    type="checkbox"
                    checked={draftProfile.includeThinking}
                    onChange={(e) =>
                      updateAtomic({ includeThinking: e.currentTarget.checked })
                    }
                  />
                  <span>保留思考内容</span>
                </label>

                <label class="form-checkbox">
                  <input
                    type="checkbox"
                    checked={draftProfile.includeNotices}
                    onChange={(e) =>
                      updateAtomic({ includeNotices: e.currentTarget.checked })
                    }
                  />
                  <span>保留系统记录 (Notice)</span>
                </label>

                <label class="form-checkbox">
                  <input
                    type="checkbox"
                    checked={draftProfile.onlyFinalAssistant}
                    onChange={(e) =>
                      updateAtomic({ onlyFinalAssistant: e.currentTarget.checked })
                    }
                  />
                  <span>仅保留每轮最终回复</span>
                </label>
              </div>
            </details>

            {error ? <div class="error-banner modal-error">{error}</div> : null}
          </div>

          <div class="modal-footer">
            <button type="button" class="btn" disabled={saving} onClick={onClose}>
              取消
            </button>
            <button type="submit" class="btn btn-primary" disabled={saving}>
              {saving ? '保存中…' : '保存设置'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
