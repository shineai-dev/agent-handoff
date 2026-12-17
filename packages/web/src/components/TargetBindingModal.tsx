import type { SessionSummary } from '@agent-handoff/core';
import { useEffect, useMemo, useState } from 'preact/hooks';
import type { SessionBinding } from '../api';

export interface TargetSessionRef {
  agent: string;
  sessionId: string;
}

export interface TargetBindingModalProps {
  open: boolean;
  sourceSession: SessionSummary;
  allSessions: SessionSummary[];
  bindings: SessionBinding[];
  activeTarget: TargetSessionRef | null;
  busy: boolean;
  error?: string | null;
  onClose: () => void;
  onSelectTarget: (target: TargetSessionRef | null) => void;
  onBind: (target: TargetSessionRef) => Promise<void>;
  onUnbind: (targetAgent: string) => Promise<void>;
}

const MAX_VISIBLE_CANDIDATES = 40;

function resolvePartner(binding: SessionBinding, source: SessionSummary): TargetSessionRef {
  if (binding.agentA === source.agent && binding.sessionA === source.id) {
    return { agent: binding.agentB, sessionId: binding.sessionB };
  }
  return { agent: binding.agentA, sessionId: binding.sessionA };
}

/**
 * Accessible modal for picking an incremental handoff target session
 * and managing persistent 1-to-1 cross-agent session partner bindings.
 */
export function TargetBindingModal({
  open,
  sourceSession,
  allSessions,
  bindings,
  activeTarget,
  busy,
  error,
  onClose,
  onSelectTarget,
  onBind,
  onUnbind,
}: TargetBindingModalProps) {
  const [agentFilter, setAgentFilter] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [picked, setPicked] = useState<TargetSessionRef | null>(activeTarget);

  useEffect(() => {
    if (!open) return;
    setAgentFilter('');
    setSearchQuery('');
    setPicked(activeTarget);
  }, [open, activeTarget, sourceSession.agent, sourceSession.id]);

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, busy, onClose]);

  const agentOptions = useMemo(() => {
    const set = new Set<string>();
    for (const s of allSessions) {
      if (!(s.agent === sourceSession.agent && s.id === sourceSession.id)) {
        set.add(s.agent);
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [allSessions, sourceSession.agent, sourceSession.id]);

  const filteredCandidates = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    const matches: SessionSummary[] = [];
    for (const s of allSessions) {
      if (s.agent === sourceSession.agent && s.id === sourceSession.id) continue;
      if (agentFilter && s.agent !== agentFilter) continue;
      if (needle) {
        const hay = `${s.title ?? ''} ${s.id} ${s.cwd ?? ''}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      matches.push(s);
      if (matches.length >= MAX_VISIBLE_CANDIDATES) break;
    }
    return matches;
  }, [allSessions, sourceSession.agent, sourceSession.id, agentFilter, searchQuery]);

  if (!open) return null;

  const sessionLookup = new Map<string, SessionSummary>();
  for (const s of allSessions) {
    sessionLookup.set(`${s.agent}:${s.id}`, s);
  }

  return (
    <div
      class="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onClose();
        }
      }}
    >
      <div
        class="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="target-binding-modal-title"
      >
        <div class="modal-header">
          <h2 id="target-binding-modal-title" class="modal-title">
            目标会话与 1 对 1 搭档绑定
          </h2>
          <button
            type="button"
            class="btn btn-sm"
            aria-label="关闭目标选择"
            disabled={busy}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div class="modal-body">
          <section class="binding-section">
            <div class="binding-section-title">已绑定搭档（跨 Agent 1 对 1）</div>
            {bindings.length === 0 ? (
              <div class="binding-empty">暂无已绑定搭档，可在下方选择目标会话并绑定。</div>
            ) : (
              <div class="binding-list">
                {bindings.map((b) => {
                  const partner = resolvePartner(b, sourceSession);
                  const partnerSession = sessionLookup.get(
                    `${partner.agent}:${partner.sessionId}`,
                  );
                  const partnerLabel = partnerSession?.title || partner.sessionId;
                  return (
                    <div key={b.id} class="binding-row">
                      <div class="binding-row-info">
                        <span class="pill pill-accent">{partner.agent}</span>
                        <span class="binding-row-title" title={partner.sessionId}>
                          {partnerLabel}
                        </span>
                      </div>
                      <div class="binding-row-actions">
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={busy}
                          onClick={() => {
                            onSelectTarget(partner);
                            onClose();
                          }}
                        >
                          选为目标
                        </button>
                        <button
                          type="button"
                          class="btn btn-sm"
                          disabled={busy}
                          onClick={() => void onUnbind(partner.agent)}
                        >
                          解绑
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section class="binding-section">
            <div class="binding-section-title">选择目标会话</div>
            <div class="target-filter-row">
              <select
                aria-label="目标 Agent 筛选"
                class="filter-select"
                value={agentFilter}
                onChange={(e) => setAgentFilter(e.currentTarget.value)}
              >
                <option value="">全部 Agent</option>
                {agentOptions.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
              <input
                type="search"
                aria-label="搜索目标会话"
                class="filter-input"
                placeholder="搜索标题 / ID / 目录..."
                value={searchQuery}
                onInput={(e) => setSearchQuery(e.currentTarget.value)}
              />
            </div>

            <div class="target-picker-list" role="listbox" aria-label="目标会话列表">
              {filteredCandidates.length === 0 ? (
                <div class="binding-empty">没有匹配的目标会话</div>
              ) : (
                filteredCandidates.map((s) => {
                  const isPicked =
                    picked?.agent === s.agent && picked?.sessionId === s.id;
                  return (
                    <button
                      key={`${s.agent}:${s.id}`}
                      type="button"
                      class={`target-picker-item ${isPicked ? 'is-selected' : ''}`}
                      onClick={() => setPicked({ agent: s.agent, sessionId: s.id })}
                    >
                      <div class="target-picker-item-top">
                        <span class="pill pill-accent">{s.agent}</span>
                        <span class="target-picker-item-title">{s.title || s.id}</span>
                      </div>
                      <div class="target-picker-item-meta mono">
                        {s.cwd || s.id}
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </section>

          {error ? <div class="error-banner modal-error">{error}</div> : null}
        </div>

        <div class="modal-footer target-modal-footer">
          <button
            type="button"
            class="btn"
            disabled={busy}
            onClick={() => {
              onSelectTarget(null);
              onClose();
            }}
          >
            清除目标（全量）
          </button>
          <div class="target-modal-footer-right">
            <button
              type="button"
              class="btn"
              disabled={!picked || busy}
              onClick={() => {
                if (!picked) return;
                onSelectTarget(picked);
                onClose();
              }}
            >
              仅本次增量到此会话
            </button>
            <button
              type="button"
              class="btn btn-primary"
              disabled={!picked || busy}
              onClick={() => {
                if (!picked) return;
                void onBind(picked);
              }}
            >
              {busy ? '处理中…' : '绑定为 1 对 1 搭档'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
