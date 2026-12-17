import type {
  ExportDetailMode,
  ExportDetailPreset,
  ExportProfile,
  HandoffConfig,
  Manifest,
  NormalizedSession,
  PluginLoadError,
  PluginStatus,
  RtkDetectionResult,
  SessionSummary,
  VerifyReport,
} from '@agent-handoff/core';

export type { ExportDetailMode, ExportDetailPreset, ExportProfile };

const TOKEN_STORAGE_KEY = 'agent-handoff-token';

export interface CompressedOutputEntry {
  text: string;
  compressed: boolean;
  originalLines: number;
  keptLines: number;
  engine: string;
}

export interface ConfigApiResponse {
  config: HandoffConfig;
  rtk: RtkDetectionResult;
}

export interface PluginsApiResponse {
  plugins: PluginStatus[];
  loadErrors: PluginLoadError[];
}

export interface SessionsApiResponse {
  sessions: SessionSummary[];
}

export interface SessionBinding {
  id: number;
  agentA: string;
  sessionA: string;
  agentB: string;
  sessionB: string;
  createdAt: string;
  updatedAt: string;
}

export interface IntersectionTurnSummary {
  turnIndex: number;
  anchorId: string;
  userPreview: string;
}

export interface IntermediateHopSummary {
  handoffId: string;
  sourceAgent: string;
  sourceSessionId: string;
  startTurn: number;
  endTurn: number;
  exportDir?: string;
}

export interface IntersectionApiResponse {
  tier: 'manual' | 'stamp-db' | 'stamp-stateless' | 'turn-hash' | 'none';
  found: boolean;
  cutTurnIndex: number;
  sinceTurn: number;
  totalSourceTurns: number;
  matchedHandoffId?: string;
  parentHandoffId?: string;
  intermediateHops: IntermediateHopSummary[];
  reason: string;
  sourceTurns: IntersectionTurnSummary[];
}

export interface BindingsApiResponse {
  bindings: SessionBinding[];
}

export interface SessionDetailApiResponse {
  session: NormalizedSession;
  mainMd: string;
  manifest: Manifest;
  compressedOutputs?: Record<string, CompressedOutputEntry>;
  exportProfile?: ExportProfile;
  intersection?: IntersectionApiResponse;
}

export interface ExportApiResponse {
  exportDir: string;
  mainMdPath: string;
  historyFullMdPath: string;
  manifestPath: string;
  prompt: string;
  manifest: Manifest;
  verify: VerifyReport;
  handoffId?: string;
  mode?: 'full' | 'incremental';
  cutTurnIndex?: number;
  sinceTurn?: number;
  matchedTier?: string;
}

export interface SessionFilterParams {
  agent?: string;
  cwd?: string;
  q?: string;
  refresh?: boolean;
}

let cachedToken = '';

/**
 * Reads `?token=` from URL search params, persists it in `sessionStorage`,
 * and removes the token query param from the address bar.
 */
export function bootstrapToken(): string {
  const url = new URL(window.location.href);
  const queryToken = url.searchParams.get('token')?.trim();

  if (queryToken) {
    cachedToken = queryToken;
    try {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, queryToken);
    } catch {
      // Ignore storage errors in restricted environments.
    }
    url.searchParams.delete('token');
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState({}, '', nextUrl);
    return queryToken;
  }

  if (cachedToken) {
    return cachedToken;
  }

  try {
    const stored = window.sessionStorage.getItem(TOKEN_STORAGE_KEY)?.trim() ?? '';
    cachedToken = stored;
    return stored;
  } catch {
    return '';
  }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const token = bootstrapToken();
  const headers = new Headers(init?.headers);
  if (token) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetch(path, {
    ...init,
    headers,
  });

  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const data = (await response.json()) as { error?: string };
      if (data?.error) {
        message = data.error;
      }
    } catch {
      // Fallback to status message.
    }
    throw new Error(message);
  }

  return (await response.json()) as T;
}

export function fetchConfig(): Promise<ConfigApiResponse> {
  return apiFetch<ConfigApiResponse>('/api/config');
}

export function updateConfig(config: HandoffConfig): Promise<ConfigApiResponse> {
  return apiFetch<ConfigApiResponse>('/api/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
}

export function fetchPlugins(): Promise<PluginsApiResponse> {
  return apiFetch<PluginsApiResponse>('/api/plugins');
}

export function fetchSessions(
  filters?: SessionFilterParams,
  opts?: { refresh?: boolean },
): Promise<SessionsApiResponse> {
  const params = new URLSearchParams();
  if (filters?.agent) params.set('agent', filters.agent);
  if (filters?.cwd) params.set('cwd', filters.cwd);
  if (filters?.q) params.set('q', filters.q);
  if (opts?.refresh ?? filters?.refresh) params.set('refresh', '1');
  const qs = params.toString();
  return apiFetch<SessionsApiResponse>(qs ? `/api/sessions?${qs}` : '/api/sessions');
}

export function fetchSessionDetail(
  agent: string,
  id: string,
  opts?: {
    detail?: ExportDetailMode;
    targetAgent?: string;
    targetSessionId?: string;
    mode?: 'full' | 'incremental';
    sinceTurn?: number;
  },
): Promise<SessionDetailApiResponse> {
  const baseUrl = `/api/sessions/${encodeURIComponent(agent)}/${encodeURIComponent(id)}`;
  const params = new URLSearchParams();
  if (opts?.detail !== undefined) params.set('detail', opts.detail);
  if (opts?.targetAgent !== undefined) params.set('targetAgent', opts.targetAgent);
  if (opts?.targetSessionId !== undefined) params.set('targetSessionId', opts.targetSessionId);
  if (opts?.mode !== undefined) params.set('mode', opts.mode);
  if (opts?.sinceTurn !== undefined) params.set('sinceTurn', String(opts.sinceTurn));
  const qs = params.toString();
  return apiFetch<SessionDetailApiResponse>(qs ? `${baseUrl}?${qs}` : baseUrl);
}

export function exportSession(
  agent: string,
  id: string,
  opts?: {
    detail?: ExportDetailMode;
    exportProfile?: Partial<ExportProfile>;
    rawOutputs?: boolean;
    outRoot?: string;
    targetAgent?: string;
    targetSessionId?: string;
    mode?: 'full' | 'incremental';
    sinceTurn?: number;
  },
): Promise<ExportApiResponse> {
  const payload: {
    detail?: ExportDetailMode;
    exportProfile?: Partial<ExportProfile>;
    rawOutputs?: boolean;
    outRoot?: string;
    targetAgent?: string;
    targetSessionId?: string;
    mode?: 'full' | 'incremental';
    sinceTurn?: number;
  } = {};
  if (opts?.detail !== undefined) {
    payload.detail = opts.detail;
  }
  if (opts?.exportProfile !== undefined) {
    payload.exportProfile = opts.exportProfile;
  }
  if (opts?.rawOutputs !== undefined) {
    payload.rawOutputs = opts.rawOutputs;
  }
  if (opts?.outRoot !== undefined && opts.outRoot.trim().length > 0) {
    payload.outRoot = opts.outRoot;
  }
  if (opts?.targetAgent !== undefined) {
    payload.targetAgent = opts.targetAgent;
  }
  if (opts?.targetSessionId !== undefined) {
    payload.targetSessionId = opts.targetSessionId;
  }
  if (opts?.mode !== undefined) {
    payload.mode = opts.mode;
  }
  if (opts?.sinceTurn !== undefined) {
    payload.sinceTurn = opts.sinceTurn;
  }
  const hasBody = Object.keys(payload).length > 0;
  return apiFetch<ExportApiResponse>(
    `/api/sessions/${encodeURIComponent(agent)}/${encodeURIComponent(id)}/export`,
    hasBody
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      : { method: 'POST' },
  );
}

export function fetchBindings(filter?: {
  agent?: string;
  sessionId?: string;
}): Promise<BindingsApiResponse> {
  const params = new URLSearchParams();
  if (filter?.agent) params.set('agent', filter.agent);
  if (filter?.sessionId) params.set('sessionId', filter.sessionId);
  const qs = params.toString();
  return apiFetch<BindingsApiResponse>(qs ? `/api/bindings?${qs}` : '/api/bindings');
}

export function upsertBinding(payload: {
  agentA: string;
  sessionA: string;
  agentB: string;
  sessionB: string;
}): Promise<{ binding: SessionBinding }> {
  return apiFetch<{ binding: SessionBinding }>('/api/bindings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

export function deleteBinding(payload: {
  agent: string;
  sessionId: string;
  targetAgent?: string;
}): Promise<{ removed: number }> {
  return apiFetch<{ removed: number }>('/api/bindings', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}
