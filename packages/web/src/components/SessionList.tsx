import type { SessionSummary } from '@agent-handoff/core';
import { useState } from 'preact/hooks';

export interface SessionListFilters {
  agent: string;
  cwd: string;
  q: string;
}

export interface SessionListProps {
  sessions: SessionSummary[];
  agents?: string[];
  selectedKey?: string;
  loading?: boolean;
  compressorMode?: string;
  onSelect: (session: SessionSummary) => void;
  onFilterChange?: (filters: SessionListFilters) => void;
  onRefresh?: () => void;
  onOpenSettings?: () => void;
}

function normalizeCwdDisplay(cwd: string): string {
  const trimmed = cwd.trim();
  if (!trimmed) return '';
  if (/^[A-Za-z]:[\\/]?$/.test(trimmed)) {
    return `${trimmed.slice(0, 2)}\\`;
  }
  if (/^[/\\]+$/.test(trimmed)) {
    return '/';
  }
  return trimmed.replace(/[/\\]+$/, '');
}

function shortCwd(cwd: string): string {
  const parts = cwd.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 2) return cwd;
  return `…/${parts.slice(-2).join('/')}`;
}

function formatShortTime(iso?: string): string {
  if (!iso) return '';
  return iso.length >= 16 ? iso.slice(0, 16).replace('T', ' ') : iso;
}

function sessionTimestamp(s: SessionSummary): number {
  const iso = s.updatedAt ?? s.startedAt;
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  return s.mtimeMs ?? 0;
}

const UNGROUPED_KEY = '__ungrouped__';

interface ProjectGroup {
  key: string;
  isUngrouped: boolean;
  name: string;
  subtitle: string;
  tooltip: string;
  latestTs: number;
  sessions: SessionSummary[];
}

interface ProjectBucket {
  key: string;
  isNamedProject: boolean;
  latestProjectName: string;
  latestTs: number;
  cwds: Map<string, string>;
  sessions: SessionSummary[];
}

function groupSessionsByProject(sessions: SessionSummary[]): ProjectGroup[] {
  const map = new Map<string, ProjectBucket>();

  for (const s of sessions) {
    const projectName = s.projectName?.trim() ?? '';
    const projectId = s.projectId?.trim() ?? '';
    const displayCwd = normalizeCwdDisplay(s.cwd ?? '');
    const cwdKey = displayCwd.replace(/\\/g, '/').toLowerCase();
    const isNamedProject = projectName.length > 0;
    const key = isNamedProject ? `project:${projectId || projectName}` : UNGROUPED_KEY;
    const ts = sessionTimestamp(s);

    let bucket = map.get(key);
    if (!bucket) {
      bucket = {
        key,
        isNamedProject,
        latestProjectName: projectName,
        latestTs: ts,
        cwds: new Map<string, string>(),
        sessions: [s],
      };
      if (displayCwd) {
        bucket.cwds.set(cwdKey, displayCwd);
      }
      map.set(key, bucket);
      continue;
    }

    bucket.sessions.push(s);
    if (ts >= bucket.latestTs) {
      bucket.latestTs = ts;
      if (projectName) {
        bucket.latestProjectName = projectName;
      }
      if (displayCwd) {
        bucket.cwds.set(cwdKey, displayCwd);
      }
    } else if (displayCwd && !bucket.cwds.has(cwdKey)) {
      bucket.cwds.set(cwdKey, displayCwd);
    }
  }

  const groups: ProjectGroup[] = [];
  for (const bucket of map.values()) {
    bucket.sessions.sort((a, b) => sessionTimestamp(b) - sessionTimestamp(a));
    const uniqueCwds = Array.from(bucket.cwds.values());

    if (bucket.isNamedProject) {
      const commonCwd = uniqueCwds.length === 1 ? uniqueCwds[0] : '';
      const name = bucket.latestProjectName;
      const short = commonCwd ? shortCwd(commonCwd) : '';
      groups.push({
        key: bucket.key,
        isUngrouped: false,
        name,
        subtitle: short && short !== name ? short : '',
        tooltip: commonCwd || (uniqueCwds.length > 1 ? uniqueCwds.join(' · ') : name),
        latestTs: bucket.latestTs,
        sessions: bucket.sessions,
      });
    } else {
      groups.push({
        key: bucket.key,
        isUngrouped: true,
        name: '未分组',
        subtitle: '',
        tooltip: '未归属已知项目的会话',
        latestTs: bucket.latestTs,
        sessions: bucket.sessions,
      });
    }
  }

  groups.sort((a, b) => {
    if (a.isUngrouped !== b.isUngrouped) return a.isUngrouped ? 1 : -1;
    return b.latestTs - a.latestTs;
  });
  return groups;
}

/**
 * Sidebar session browser with Agent, cwd, and keyword filters, grouped by Agent project or 未分组.
 */
export function SessionList({
  sessions,
  agents = [],
  selectedKey,
  loading = false,
  compressorMode,
  onSelect,
  onFilterChange,
  onRefresh,
  onOpenSettings,
}: SessionListProps) {
  const [agent, setAgent] = useState('');
  const [cwd, setCwd] = useState('');
  const [q, setQ] = useState('');
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});

  const availableAgents = Array.from(
    new Set([...agents, ...sessions.map((s) => s.agent)]),
  ).sort();

  const updateFilters = (next: SessionListFilters) => {
    setAgent(next.agent);
    setCwd(next.cwd);
    setQ(next.q);
    onFilterChange?.(next);
  };

  const toggleGroup = (groupKey: string) => {
    setCollapsedGroups((prev) => ({ ...prev, [groupKey]: !prev[groupKey] }));
  };

  const cwdNeedle = cwd.trim().toLowerCase();
  const qNeedle = q.trim().toLowerCase();

  const filtered = sessions.filter((s) => {
    if (agent && s.agent !== agent) return false;
    if (cwdNeedle && !s.cwd.toLowerCase().includes(cwdNeedle)) return false;
    if (qNeedle) {
      const hay = `${s.title} ${s.id} ${s.cwd} ${s.agent} ${s.projectName ?? ''}`.toLowerCase();
      if (!hay.includes(qNeedle)) return false;
    }
    return true;
  });

  const groups = groupSessionsByProject(filtered);

  return (
    <aside class="sidebar" aria-label="会话列表">
      <div class="sidebar-header">
        <div class="sidebar-title-row">
          <span class="brand">agent-handoff</span>
          <div class="sidebar-header-actions">
            {onOpenSettings ? (
              <button
                type="button"
                class="btn btn-sm"
                title={compressorMode ? `压缩模式: ${compressorMode}` : '设置'}
                onClick={onOpenSettings}
              >
                ⚙ 设置
              </button>
            ) : null}
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => onRefresh?.()}
              disabled={loading}
            >
              {loading ? '刷新中…' : '刷新'}
            </button>
          </div>
        </div>

        <select
          aria-label="Agent 筛选"
          class="filter-select"
          value={agent}
          onChange={(e) =>
            updateFilters({ agent: e.currentTarget.value, cwd, q })
          }
        >
          <option value="">全部 Agent</option>
          {availableAgents.map((id) => (
            <option key={id} value={id}>
              {id}
            </option>
          ))}
        </select>

        <input
          type="text"
          class="filter-input"
          placeholder="按目录 (cwd) 过滤..."
          aria-label="按目录过滤"
          value={cwd}
          onInput={(e) =>
            updateFilters({ agent, cwd: e.currentTarget.value, q })
          }
        />

        <input
          type="search"
          class="filter-input"
          placeholder="搜索会话标题 / ID..."
          aria-label="搜索会话"
          value={q}
          onInput={(e) =>
            updateFilters({ agent, cwd, q: e.currentTarget.value })
          }
        />
      </div>

      <div class="session-list-items">
        {groups.length === 0 ? (
          <div class="empty-state">暂无匹配会话</div>
        ) : (
          groups.map((group) => {
            const isCollapsed = Boolean(collapsedGroups[group.key]);
            return (
              <div key={group.key || '__empty_cwd__'} class="project-group">
                <button
                  type="button"
                  class="project-group-header"
                  aria-expanded={!isCollapsed}
                  title={group.tooltip}
                  onClick={() => toggleGroup(group.key)}
                >
                  <span class="project-group-chevron" aria-hidden="true">
                    {isCollapsed ? '▸' : '▾'}
                  </span>
                  <span class="project-group-icon" aria-hidden="true">
                    📁
                  </span>
                  <span class="project-group-text">
                    <span class="project-group-name">{group.name}</span>
                    {group.subtitle ? (
                      <span class="project-group-subtitle">{group.subtitle}</span>
                    ) : null}
                  </span>
                  <span class="pill project-group-count">{group.sessions.length}</span>
                </button>

                {!isCollapsed ? (
                  <div class="project-group-items">
                    {group.sessions.map((s) => {
                      const key = `${s.agent}:${s.id}`;
                      const isSelected = selectedKey === key;
                      const timeText = formatShortTime(s.updatedAt ?? s.startedAt);
                      return (
                        <button
                          key={key}
                          type="button"
                          class={`session-card${isSelected ? ' is-selected' : ''}`}
                          onClick={() => onSelect(s)}
                        >
                          <div class="session-card-title" title={s.title || s.id}>
                            {s.title || s.id}
                          </div>
                          <div class="session-card-meta">
                            <span class="pill pill-accent">{s.agent}</span>
                            <span>{timeText}</span>
                          </div>
                          <div class="badge-row">
                            {s.hasCompaction ? <span class="pill">⊘ 压缩</span> : null}
                            {(s.subagentCount ?? 0) > 0 ? (
                              <span class="pill">◌ {s.subagentCount} 子代理</span>
                            ) : null}
                            {(s.pendingCallCount ?? 0) > 0 ? (
                              <span class="pill pill-warn">⚠ {s.pendingCallCount} 未完成</span>
                            ) : null}
                            {s.forkOf ? <span class="pill">⑂ fork</span> : null}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
