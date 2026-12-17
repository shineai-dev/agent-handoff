import type { ExportDetailMode, HandoffConfig, SessionSummary } from '@agent-handoff/core';
import { useEffect, useRef, useState } from 'preact/hooks';
import {
  bootstrapToken,
  deleteBinding,
  exportSession,
  fetchBindings,
  fetchConfig,
  fetchPlugins,
  fetchSessionDetail,
  fetchSessions,
  updateConfig,
  upsertBinding,
  type ConfigApiResponse,
  type ExportApiResponse,
  type IntersectionApiResponse,
  type SessionBinding,
  type SessionDetailApiResponse,
} from './api';
import { ChatView, collectCompactionAncestors } from './components/ChatView';
import { MarkdownPreview } from './components/MarkdownPreview';
import { SessionList, type SessionListFilters } from './components/SessionList';
import { SettingsModal } from './components/SettingsModal';
import { TargetBindingModal, type TargetSessionRef } from './components/TargetBindingModal';
import { TreeBar } from './components/TreeBar';

type ViewMode = 'chat' | 'markdown';

const FALLBACK_DEFAULT_CONFIG: HandoffConfig = {
  export: {
    detail: 'standard',
    profile: {
      preset: 'standard',
      toolCalls: 'all',
      toolOutputs: 'compressed',
      includeFailedCalls: true,
      includeThinking: false,
      includeNotices: true,
      onlyFinalAssistant: false,
    },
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

function sessionKey(s: Pick<SessionSummary, 'agent' | 'id'>): string {
  return `${s.agent}:${s.id}`;
}

function formatUsage(detail: SessionDetailApiResponse | null): string | null {
  const total = detail?.session.usage?.total;
  if (!total) return null;
  return `Tokens: ${total.input.toLocaleString()} in / ${total.output.toLocaleString()} out`;
}

function resolveBindingPartner(
  binding: SessionBinding,
  source: Pick<SessionSummary, 'agent' | 'id'>,
): TargetSessionRef {
  if (binding.agentA === source.agent && binding.sessionA === source.id) {
    return { agent: binding.agentB, sessionId: binding.sessionB };
  }
  return { agent: binding.agentA, sessionId: binding.sessionA };
}

function getTierBadge(tier: IntersectionApiResponse['tier']): { label: string; className: string } {
  switch (tier) {
    case 'stamp-db':
      return { label: '✓ Stamp 精确匹配', className: 'pill pill-ok' };
    case 'stamp-stateless':
      return { label: '✓ 无库 Stamp 兜底', className: 'pill pill-ok' };
    case 'turn-hash':
      return { label: '✓ Turn 哈希匹配', className: 'pill pill-accent' };
    case 'manual':
      return { label: '✎ 手动断点', className: 'pill pill-accent' };
    case 'none':
      return { label: '未发现历史交集', className: 'pill pill-warn' };
  }
}

function formatIncrementalSummary(
  handoffMode: 'incremental' | 'full',
  intersection: IntersectionApiResponse | undefined,
): string | null {
  if (handoffMode === 'full') {
    return '当前已切换为全量导出（不截断历史）';
  }
  if (!intersection) return null;
  const { sinceTurn, totalSourceTurns, cutTurnIndex, intermediateHops } = intersection;
  let base: string;
  if (sinceTurn > totalSourceTurns) {
    base = `无新增轮次（第 1–${totalSourceTurns} 轮均已同步）`;
  } else if (cutTurnIndex > 0) {
    base = `跳过前 ${cutTurnIndex} 轮，导出第 ${sinceTurn}–${totalSourceTurns} 轮`;
  } else {
    base = `未检测到交集，将导出全部 ${totalSourceTurns} 轮（可手动指定起始轮次）`;
  }
  if (intermediateHops.length > 0) {
    base += ` · 自动合并中间跳：${intermediateHops.map((h) => h.sourceAgent).join(' → ')}`;
  }
  return base;
}

/**
 * Root application component providing Magpie-style split-pane session browser,
 * standard agent conversation window, Markdown preview, and export/prompt actions.
 */
export function App() {
  const [agents, setAgents] = useState<string[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [selected, setSelected] = useState<SessionSummary | null>(null);
  const [detail, setDetail] = useState<SessionDetailApiResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>('chat');
  const [subagentPath, setSubagentPath] = useState<string[]>([]);
  const [expandedCompacts, setExpandedCompacts] = useState<Record<number, boolean>>({});
  const [branchesSectionOpen, setBranchesSectionOpen] = useState(false);
  const [expandedBranches, setExpandedBranches] = useState<Record<number, boolean>>({});
  const [exportResult, setExportResult] = useState<ExportApiResponse | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportDetail, setExportDetail] = useState<ExportDetailMode>('standard');
  const [configData, setConfigData] = useState<ConfigApiResponse | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);
  const [targetSession, setTargetSession] = useState<TargetSessionRef | null>(null);
  const [handoffMode, setHandoffMode] = useState<'incremental' | 'full'>('incremental');
  const [manualSinceTurn, setManualSinceTurn] = useState<number | undefined>(undefined);
  const [bindings, setBindings] = useState<SessionBinding[]>([]);
  const [bindingModalOpen, setBindingModalOpen] = useState(false);
  const [bindingBusy, setBindingBusy] = useState(false);
  const [bindingError, setBindingError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const filtersRef = useRef<SessionListFilters>({ agent: '', cwd: '', q: '' });
  const toastTimerRef = useRef<number | undefined>(undefined);
  const sessionsReqRef = useRef(0);
  const detailReqRef = useRef(0);
  const exportReqRef = useRef(0);
  const exportDetailRef = useRef<ExportDetailMode>('standard');
  const exportDetailTouchedRef = useRef(false);
  const selectedKeyRef = useRef<string | null>(null);
  const selectedRef = useRef<SessionSummary | null>(null);
  const targetSessionRef = useRef<TargetSessionRef | null>(null);
  const handoffModeRef = useRef<'incremental' | 'full'>('incremental');
  const manualSinceTurnRef = useRef<number | undefined>(undefined);

  const showToast = (msg: string) => {
    setToast(msg);
    if (toastTimerRef.current !== undefined) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2600);
  };

  const loadSessionDetail = async (
    target: SessionSummary,
    opts?: {
      preserveViewState?: boolean;
      detail?: ExportDetailMode;
      silent?: boolean;
      targetSession?: TargetSessionRef | null;
      mode?: 'full' | 'incremental';
      sinceTurn?: number;
    },
  ) => {
    const reqId = ++detailReqRef.current;
    const targetKey = sessionKey(target);
    exportReqRef.current++;
    selectedKeyRef.current = targetKey;
    selectedRef.current = target;
    setSelected(target);
    if (!opts?.preserveViewState) {
      setSubagentPath([]);
      setExpandedCompacts({});
      setBranchesSectionOpen(false);
      setExpandedBranches({});
      targetSessionRef.current = null;
      setTargetSession(null);
      manualSinceTurnRef.current = undefined;
      setManualSinceTurn(undefined);
      handoffModeRef.current = 'incremental';
      setHandoffMode('incremental');
      setBindings([]);

      void fetchBindings({ agent: target.agent, sessionId: target.id })
        .then((res) => {
          if (selectedKeyRef.current !== targetKey) return;
          setBindings(res.bindings);
          if (res.bindings.length > 0 && targetSessionRef.current === null) {
            const partner = resolveBindingPartner(res.bindings[0], target);
            targetSessionRef.current = partner;
            setTargetSession(partner);
            handoffModeRef.current = 'incremental';
            setHandoffMode('incremental');
            void loadSessionDetail(target, {
              preserveViewState: true,
              silent: true,
              targetSession: partner,
              mode: 'incremental',
              sinceTurn: undefined,
            });
          }
        })
        .catch(() => {
          // Non-fatal when /api/bindings is unavailable.
        });
    }
    setExportResult(null);
    setExporting(false);
    if (!opts?.silent) {
      setDetailLoading(true);
    }
    setError(null);
    const queryDetail =
      opts?.detail ?? (exportDetailTouchedRef.current ? exportDetailRef.current : undefined);
    const activeTarget =
      opts && 'targetSession' in opts ? (opts.targetSession ?? null) : targetSessionRef.current;
    const activeMode = opts?.mode ?? handoffModeRef.current;
    const activeSinceTurn =
      opts && 'sinceTurn' in opts ? opts.sinceTurn : manualSinceTurnRef.current;

    const detailOpts: Parameters<typeof fetchSessionDetail>[2] = {};
    if (queryDetail !== undefined) {
      detailOpts.detail = queryDetail;
    }
    if (activeTarget) {
      detailOpts.targetAgent = activeTarget.agent;
      detailOpts.targetSessionId = activeTarget.sessionId;
      detailOpts.mode = activeMode;
      if (activeMode === 'incremental' && activeSinceTurn !== undefined) {
        detailOpts.sinceTurn = activeSinceTurn;
      }
    }
    const hasDetailOpts = Object.keys(detailOpts).length > 0;

    try {
      const data = await fetchSessionDetail(
        target.agent,
        target.id,
        hasDetailOpts ? detailOpts : undefined,
      );
      if (reqId !== detailReqRef.current || selectedKeyRef.current !== targetKey) return;
      setDetail(data);
    } catch (err) {
      if (reqId !== detailReqRef.current || selectedKeyRef.current !== targetKey) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === detailReqRef.current) {
        setDetailLoading(false);
      }
    }
  };

  const loadSessions = async (filters: SessionListFilters, opts?: { refresh?: boolean }) => {
    const reqId = ++sessionsReqRef.current;
    setListLoading(true);
    setError(null);
    try {
      const filterParams = {
        agent: filters.agent || undefined,
        cwd: filters.cwd || undefined,
        q: filters.q || undefined,
      };
      const res = opts?.refresh
        ? await fetchSessions(filterParams, { refresh: true })
        : await fetchSessions(filterParams);
      if (reqId !== sessionsReqRef.current) return;
      setSessions(res.sessions);
      if (selectedKeyRef.current === null && res.sessions.length > 0) {
        void loadSessionDetail(res.sessions[0]);
      } else if (opts?.refresh && selectedRef.current !== null) {
        const refreshedTarget =
          res.sessions.find((s) => sessionKey(s) === selectedKeyRef.current) ?? selectedRef.current;
        void loadSessionDetail(refreshedTarget);
      }
    } catch (err) {
      if (reqId !== sessionsReqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (reqId === sessionsReqRef.current) {
        setListLoading(false);
      }
    }
  };

  useEffect(() => {
    bootstrapToken();
    void fetchPlugins()
      .then((res) => {
        const detected = res.plugins.filter((p) => p.detected).map((p) => p.id);
        setAgents(detected);
      })
      .catch(() => {
        // Non-fatal: agent dropdown also derives options from loaded sessions.
      });
    void fetchConfig()
      .then((res) => {
        setConfigData(res);
        if (!exportDetailTouchedRef.current) {
          const nextDetail = res.config.export.detail ?? 'standard';
          exportDetailRef.current = nextDetail;
          setExportDetail(nextDetail);
        }
      })
      .catch(() => {
        // Non-fatal: falls back to local defaults when /api/config is unavailable.
      });
    void loadSessions(filtersRef.current);
  }, []);

  const handleFilterChange = (next: SessionListFilters) => {
    filtersRef.current = next;
    void loadSessions(next);
  };

  const handleSaveConfig = async (next: HandoffConfig) => {
    setSavingConfig(true);
    setConfigError(null);
    try {
      const res = await updateConfig(next);
      setConfigData(res);
      exportDetailTouchedRef.current = false;
      const nextDetail = res.config.export.detail ?? 'standard';
      exportDetailRef.current = nextDetail;
      setExportDetail(nextDetail);
      setSettingsOpen(false);
      setExportResult(null);
      showToast('配置已保存');
      if (selectedRef.current) {
        void loadSessionDetail(selectedRef.current, { preserveViewState: true });
      }
    } catch (err) {
      setConfigError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleDetailChange = (nextDetail: ExportDetailMode) => {
    exportDetailTouchedRef.current = true;
    exportDetailRef.current = nextDetail;
    setExportDetail(nextDetail);
    setExportResult(null);
    if (selectedRef.current) {
      void loadSessionDetail(selectedRef.current, {
        preserveViewState: true,
        detail: nextDetail,
        silent: true,
      });
    }
  };

  const handleSelectTarget = (nextTarget: TargetSessionRef | null) => {
    targetSessionRef.current = nextTarget;
    setTargetSession(nextTarget);
    manualSinceTurnRef.current = undefined;
    setManualSinceTurn(undefined);
    handoffModeRef.current = 'incremental';
    setHandoffMode('incremental');
    setExportResult(null);
    if (selectedRef.current) {
      void loadSessionDetail(selectedRef.current, {
        preserveViewState: true,
        silent: true,
        targetSession: nextTarget,
        mode: 'incremental',
        sinceTurn: undefined,
      });
    }
  };

  const handleBindTarget = async (nextTarget: TargetSessionRef) => {
    const src = selectedRef.current;
    if (!src) return;
    setBindingBusy(true);
    setBindingError(null);
    try {
      const res = await upsertBinding({
        agentA: src.agent,
        sessionA: src.id,
        agentB: nextTarget.agent,
        sessionB: nextTarget.sessionId,
      });
      setBindings((prev) => [res.binding, ...prev.filter((b) => b.id !== res.binding.id)]);
      setBindingModalOpen(false);
      targetSessionRef.current = nextTarget;
      setTargetSession(nextTarget);
      manualSinceTurnRef.current = undefined;
      setManualSinceTurn(undefined);
      handoffModeRef.current = 'incremental';
      setHandoffMode('incremental');
      setExportResult(null);
      showToast(`已绑定 1 对 1 搭档：${nextTarget.agent}`);
      void loadSessionDetail(src, {
        preserveViewState: true,
        silent: true,
        targetSession: nextTarget,
        mode: 'incremental',
        sinceTurn: undefined,
      });
    } catch (err) {
      setBindingError(err instanceof Error ? err.message : String(err));
    } finally {
      setBindingBusy(false);
    }
  };

  const handleUnbindTarget = async (targetAgent: string) => {
    const src = selectedRef.current;
    if (!src) return;
    setBindingBusy(true);
    setBindingError(null);
    try {
      await deleteBinding({
        agent: src.agent,
        sessionId: src.id,
        targetAgent,
      });
      setBindings((prev) =>
        prev.filter(
          (b) =>
            !(
              (b.agentA === src.agent && b.sessionA === src.id && b.agentB === targetAgent) ||
              (b.agentB === src.agent && b.sessionB === src.id && b.agentA === targetAgent)
            ),
        ),
      );
      if (targetSessionRef.current?.agent === targetAgent) {
        targetSessionRef.current = null;
        setTargetSession(null);
        manualSinceTurnRef.current = undefined;
        setManualSinceTurn(undefined);
        setExportResult(null);
        void loadSessionDetail(src, {
          preserveViewState: true,
          silent: true,
          targetSession: null,
          sinceTurn: undefined,
        });
      }
      showToast(`已解绑与 ${targetAgent} 的搭档`);
    } catch (err) {
      setBindingError(err instanceof Error ? err.message : String(err));
    } finally {
      setBindingBusy(false);
    }
  };

  const handleExport = async (): Promise<ExportApiResponse | null> => {
    if (!selected) return null;
    const target = selected;
    const targetKey = sessionKey(target);
    const reqId = ++exportReqRef.current;
    setExporting(true);
    setError(null);
    try {
      const currentTarget = targetSessionRef.current;
      const currentMode = handoffModeRef.current;
      const currentSinceTurn = manualSinceTurnRef.current;
      const result = await exportSession(target.agent, target.id, {
        detail: exportDetailRef.current,
        ...(currentTarget
          ? {
              targetAgent: currentTarget.agent,
              targetSessionId: currentTarget.sessionId,
              mode: currentMode,
              ...(currentMode === 'incremental' && currentSinceTurn !== undefined
                ? { sinceTurn: currentSinceTurn }
                : {}),
            }
          : {}),
      });
      if (reqId !== exportReqRef.current || selectedKeyRef.current !== targetKey) {
        return null;
      }
      setExportResult(result);
      showToast(`已导出到 ${result.exportDir}`);
      return result;
    } catch (err) {
      if (reqId !== exportReqRef.current || selectedKeyRef.current !== targetKey) {
        return null;
      }
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      if (reqId === exportReqRef.current) {
        setExporting(false);
      }
    }
  };

  const handleCopyPrompt = async () => {
    if (!selected) return;
    const result = exportResult ?? (await handleExport());
    if (!result) return;
    try {
      await navigator.clipboard.writeText(result.prompt);
      showToast('已复制引导词到剪贴板');
    } catch {
      showToast('无法访问剪贴板，请手动复制');
    }
  };

  const scrollToElement = (id: string) => {
    const tryScroll = () => {
      const el = document.getElementById(id);
      if (el) {
        el.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
        return true;
      }
      return false;
    };
    if (tryScroll()) return;
    queueMicrotask(() => {
      if (tryScroll()) return;
      requestAnimationFrame(() => {
        tryScroll();
      });
    });
  };

  const activeSession = detail?.session ?? null;
  const usageLabel = formatUsage(detail);
  const targetMatch = targetSession
    ? sessions.find((s) => s.agent === targetSession.agent && s.id === targetSession.sessionId)
    : undefined;
  const targetTitleOrId = targetSession
    ? targetMatch?.title || targetSession.sessionId
    : '';
  const isBoundTarget = Boolean(
    selected &&
      targetSession &&
      bindings.some(
        (b) =>
          (b.agentA === selected.agent &&
            b.sessionA === selected.id &&
            b.agentB === targetSession.agent &&
            b.sessionB === targetSession.sessionId) ||
          (b.agentB === selected.agent &&
            b.sessionB === selected.id &&
            b.agentA === targetSession.agent &&
            b.sessionA === targetSession.sessionId),
      ),
  );
  const activeIntersection = detail?.intersection;
  const tierBadge =
    handoffMode === 'incremental' && activeIntersection
      ? getTierBadge(activeIntersection.tier)
      : null;
  const incrementalSummary = formatIncrementalSummary(handoffMode, activeIntersection);

  return (
    <div class="app-shell">
      <SessionList
        sessions={sessions}
        agents={agents}
        selectedKey={selected ? sessionKey(selected) : undefined}
        loading={listLoading}
        compressorMode={configData?.config.compressor.mode}
        onSelect={(s) => void loadSessionDetail(s)}
        onFilterChange={handleFilterChange}
        onRefresh={() => void loadSessions(filtersRef.current, { refresh: true })}
        onOpenSettings={() => {
          setConfigError(null);
          setSettingsOpen(true);
        }}
      />

      <main class="main-pane">
        {selected ? (
          <header class="main-header">
            <div class="main-header-info">
              <div class="main-header-title">
                {activeSession?.meta.title || selected.title || selected.id}
              </div>
              <div class="main-header-meta">
                <span class="pill pill-accent">{selected.agent}</span>
                <span class="mono">{activeSession?.meta.cwd ?? selected.cwd}</span>
                {usageLabel ? <span class="pill">{usageLabel}</span> : null}
              </div>
            </div>

            <div class="main-header-actions">
              <div class="segmented" role="group" aria-label="视图切换">
                <button
                  type="button"
                  class={viewMode === 'chat' ? 'is-active' : ''}
                  onClick={() => setViewMode('chat')}
                >
                  对话视图
                </button>
                <button
                  type="button"
                  class={viewMode === 'markdown' ? 'is-active' : ''}
                  onClick={() => setViewMode('markdown')}
                >
                  Markdown 预览
                </button>
              </div>

              <select
                aria-label="导出详细度"
                class="detail-select"
                title="选择导出与 Markdown 预览的详细程度"
                value={exportDetail}
                onChange={(e) => handleDetailChange(e.currentTarget.value as ExportDetailMode)}
              >
                <option value="conversation">纯对话</option>
                <option value="clean">精简去噪</option>
                <option value="standard">标准压缩</option>
                <option value="full">完整原文</option>
                {exportDetail === 'custom' || configData?.config.export.detail === 'custom' ? (
                  <option value="custom">自定义</option>
                ) : null}
              </select>

              <button
                type="button"
                class={`btn ${targetSession ? 'btn-accent-outline' : ''}`}
                onClick={() => {
                  setBindingError(null);
                  setBindingModalOpen(true);
                }}
              >
                {targetSession ? `🔗 增量 → ${targetSession.agent}` : '🔗 目标/绑定'}
              </button>

              <button
                type="button"
                class="btn btn-primary"
                disabled={exporting}
                onClick={() => void handleExport()}
              >
                {exporting ? '导出中…' : '导出到共享目录'}
              </button>

              <button
                type="button"
                class="btn"
                disabled={exporting}
                onClick={() => void handleCopyPrompt()}
              >
                复制引导词
              </button>
            </div>
          </header>
        ) : null}

        {error ? <div class="error-banner">{error}</div> : null}

        {exportResult ? (
          <div class="export-banner">
            <span>
              已导出：<span class="mono">{exportResult.exportDir}</span>
            </span>
            <span class="export-banner-badges">
              {exportResult.mode === 'incremental' && exportResult.sinceTurn !== undefined ? (
                <span class="pill pill-accent">
                  增量 · 第 {exportResult.sinceTurn} 轮起
                </span>
              ) : null}
              <span class={`pill ${exportResult.verify.ok ? 'pill-ok' : 'pill-warn'}`}>
                {exportResult.verify.ok ? '✓ verify ok' : '⚠ verify warning'}
              </span>
            </span>
          </div>
        ) : null}

        {activeSession ? (
          <TreeBar
            session={activeSession}
            onJumpSubagent={(subId) => {
              setViewMode('chat');
              setSubagentPath([subId]);
            }}
            onJumpCompaction={(index) => {
              setViewMode('chat');
              setSubagentPath([]);
              const indicesToExpand = collectCompactionAncestors(
                activeSession.preCompactionHistory,
                index,
              );
              setExpandedCompacts((prev) => {
                const next = { ...prev };
                for (const idx of indicesToExpand) {
                  next[idx] = true;
                }
                return next;
              });
              scrollToElement(`compact-fence-${index}`);
            }}
            onJumpBranch={(index) => {
              setViewMode('chat');
              setSubagentPath([]);
              setBranchesSectionOpen(true);
              setExpandedBranches((prev) => ({ ...prev, [index]: true }));
              scrollToElement(`branch-section-${index}`);
            }}
          />
        ) : null}

        {selected && targetSession ? (
          <div class="incremental-bar">
            <div class="incremental-bar-info">
              <span class="incremental-target-label">
                ✂️ 增量目标：{targetSession.agent}:{targetTitleOrId}
              </span>
              {isBoundTarget ? <span class="pill pill-accent">已绑定</span> : null}
              {tierBadge ? <span class={tierBadge.className}>{tierBadge.label}</span> : null}
              {incrementalSummary ? (
                <span class="incremental-summary">{incrementalSummary}</span>
              ) : null}
            </div>

            <div class="incremental-bar-actions">
              {handoffMode === 'incremental' &&
              activeIntersection &&
              activeIntersection.sourceTurns.length > 0 ? (
                <select
                  aria-label="起始轮次"
                  class="since-turn-select"
                  value={String(manualSinceTurn ?? activeIntersection.sinceTurn)}
                  onChange={(e) => {
                    const nextTurn = Number(e.currentTarget.value);
                    manualSinceTurnRef.current = nextTurn;
                    setManualSinceTurn(nextTurn);
                    setExportResult(null);
                    if (selectedRef.current && targetSessionRef.current) {
                      void loadSessionDetail(selectedRef.current, {
                        preserveViewState: true,
                        silent: true,
                        targetSession: targetSessionRef.current,
                        mode: 'incremental',
                        sinceTurn: nextTurn,
                      });
                    }
                  }}
                >
                  {activeIntersection.sourceTurns.map((t) => (
                    <option key={t.turnIndex} value={String(t.turnIndex)}>
                      {`第 ${t.turnIndex} 轮${t.userPreview ? `：${t.userPreview}` : ''}`}
                    </option>
                  ))}
                  {activeIntersection.sinceTurn > activeIntersection.totalSourceTurns ? (
                    <option value={String(activeIntersection.totalSourceTurns + 1)}>
                      {`无新增轮次 (${activeIntersection.totalSourceTurns + 1})`}
                    </option>
                  ) : null}
                </select>
              ) : null}

              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  const nextMode = handoffMode === 'incremental' ? 'full' : 'incremental';
                  handoffModeRef.current = nextMode;
                  setHandoffMode(nextMode);
                  setExportResult(null);
                  if (selectedRef.current && targetSessionRef.current) {
                    void loadSessionDetail(selectedRef.current, {
                      preserveViewState: true,
                      silent: true,
                      targetSession: targetSessionRef.current,
                      mode: nextMode,
                      sinceTurn: nextMode === 'incremental' ? manualSinceTurnRef.current : undefined,
                    });
                  }
                }}
              >
                {handoffMode === 'incremental' ? '改用全量导出' : '启用增量续接'}
              </button>

              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  setBindingError(null);
                  setBindingModalOpen(true);
                }}
              >
                更改目标
              </button>
            </div>
          </div>
        ) : null}

        <div class="main-scroll">
          {detailLoading ? (
            <div class="empty-state">加载会话详情中…</div>
          ) : !detail ? (
            <div class="empty-state">请从左侧选择一个会话开始查看与交接</div>
          ) : viewMode === 'markdown' ? (
            <MarkdownPreview markdown={detail.mainMd} />
          ) : (
            <ChatView
              session={detail.session}
              compressedOutputs={detail.compressedOutputs}
              subagentPath={subagentPath}
              onSubagentPathChange={setSubagentPath}
              expandedCompacts={expandedCompacts}
              onToggleCompact={(index) =>
                setExpandedCompacts((prev) => ({ ...prev, [index]: !prev[index] }))
              }
              onExpandCompacts={(indices) =>
                setExpandedCompacts((prev) => {
                  const next = { ...prev };
                  for (const idx of indices) {
                    next[idx] = true;
                  }
                  return next;
                })
              }
              branchesSectionOpen={branchesSectionOpen}
              onBranchesSectionToggle={setBranchesSectionOpen}
              expandedBranches={expandedBranches}
              onToggleBranch={(index, open) =>
                setExpandedBranches((prev) => ({ ...prev, [index]: open }))
              }
            />
          )}
        </div>

        {toast ? (
          <div class="toast" role="status">
            {toast}
          </div>
        ) : null}
      </main>

      <SettingsModal
        open={settingsOpen}
        config={configData?.config ?? FALLBACK_DEFAULT_CONFIG}
        rtk={configData?.rtk ?? null}
        saving={savingConfig}
        error={configError}
        onClose={() => {
          if (!savingConfig) {
            setSettingsOpen(false);
            setConfigError(null);
          }
        }}
        onSave={handleSaveConfig}
      />

      {selected ? (
        <TargetBindingModal
          open={bindingModalOpen}
          sourceSession={selected}
          allSessions={sessions}
          bindings={bindings}
          activeTarget={targetSession}
          busy={bindingBusy}
          error={bindingError}
          onClose={() => {
            if (!bindingBusy) {
              setBindingModalOpen(false);
              setBindingError(null);
            }
          }}
          onSelectTarget={handleSelectTarget}
          onBind={handleBindTarget}
          onUnbind={handleUnbindTarget}
        />
      ) : null}
    </div>
  );
}
