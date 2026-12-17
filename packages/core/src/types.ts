export type ItemKind = 'user' | 'assistant' | 'call' | 'result' | 'notice' | 'compact';

export type NormalizedTool = 'shell' | 'read' | 'write' | 'edit' | 'search' | 'other';

export type CallStatus = 'ok' | 'error' | 'pending' | 'interrupted';

export type SubagentStatus = 'done' | 'pending' | 'aborted';

export type LossStage =
  | 'discover'
  | 'parse'
  | 'normalize'
  | 'select'
  | 'merge'
  | 'render'
  | 'verify';

export interface AssetRef {
  id: string;
  filename: string;
  mimeType: string;
  data?: Uint8Array;
  sourcePath?: string;
}

export interface LossEntry {
  stage: LossStage;
  code: string;
  message: string;
  count?: number;
}

export interface UsageStats {
  total: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    costUsd?: number;
  };
  lastContextTokens?: number;
  subagentTokensIncluded?: boolean;
}

export interface RawNode {
  id: string;
  parentId?: string;
  kind: ItemKind;
  time?: string;
  text?: string;
  thinking?: string;
  images?: AssetRef[];
  toolRaw?: string;
  input?: string;
  shell?: string;
  workdir?: string;
  callId?: string;
  status?: CallStatus;
  subagentId?: string;
  subagentIds?: string[];
  isError?: boolean;
  result?: string;
  compactSummary?: string;
  compactCoversCount?: number;
  compactShadowUntilId?: string;
  rawType?: string;
}

export interface RawSubagentRef {
  id: string;
  role?: string;
  task?: string;
  spawnCallId?: string;
  mtimeMs?: number;
  graph?: RawSessionGraph;
  parseError?: string;
}

export interface SessionMeta {
  agent: string;
  sessionId: string;
  title?: string;
  cwd: string;
  projectId?: string;
  projectName?: string;
  gitBranch?: string;
  sourcePath: string;
  startedAt?: string;
  updatedAt?: string;
  mtimeMs?: number;
  fileSize?: number;
  parserVersion: string;
  forkOf?: string;
  branchOf?: string;
}

export interface RawSessionGraph {
  meta: SessionMeta;
  nodes: RawNode[];
  subagents?: RawSubagentRef[];
  usage?: UsageStats;
  losses?: LossEntry[];
}

export interface SessionSummary {
  id: string;
  agent: string;
  title: string;
  cwd: string;
  projectId?: string;
  projectName?: string;
  startedAt?: string;
  updatedAt?: string;
  sourcePath: string;
  mtimeMs?: number;
  fileSize?: number;
  hasCompaction?: boolean;
  subagentCount?: number;
  pendingCallCount?: number;
  forkOf?: string;
  branchOf?: string;
  tokenUsage?: UsageStats;
}

export interface Item {
  id: string;
  parentId?: string;
  kind: ItemKind;
  anchorId: string;
  time?: string;
  text: string;
  thinking?: string;
  images?: AssetRef[];
  tool?: NormalizedTool;
  toolRaw?: string;
  input?: string;
  shell?: string;
  workdir?: string;
  callId?: string;
  subagentId?: string;
  subagentIds?: string[];
  status?: CallStatus;
  result?: string;
  compactSummary?: string;
  compactCoversCount?: number;
  compactShadowUntilId?: string;
}

export interface CompactionSegment {
  index: number;
  anchorId: string;
  time?: string;
  summary: string;
  items: Item[];
}

export interface BranchRecord {
  id: string;
  leafId: string;
  forkPointId?: string;
  messageCount: number;
  items: Item[];
}

export interface SubagentSession {
  id: string;
  role?: string;
  task?: string;
  spawnCallId?: string;
  spawnAnchorId?: string;
  status: SubagentStatus;
  session: NormalizedSession;
}

export interface NormalizedSession {
  meta: RawSessionGraph['meta'];
  mainChain: Item[];
  preCompactionHistory: CompactionSegment[];
  abandonedBranches: BranchRecord[];
  subagents: SubagentSession[];
  tree: {
    leaves: string[];
    chosenLeafId: string;
    nodeCount: number;
  };
  usage?: UsageStats;
  losses: LossEntry[];
}

export interface ListOptions {
  cwd?: string;
  query?: string;
  limit?: number;
}

export interface ProjectInfo {
  id: string;
  agent: string;
  name: string;
  rootPaths?: string[];
  order?: number;
}

export interface AgentPlugin {
  id: string;
  displayName: string;
  version: string;
  detect(): Promise<boolean>;
  listSessions(opts?: ListOptions): Promise<SessionSummary[]>;
  listProjects(): Promise<ProjectInfo[]>;
  parseSession(sessionId: string): Promise<RawSessionGraph>;
}

export interface CompressInput {
  tool: NormalizedTool;
  toolRaw?: string;
  shell?: string;
  input?: string;
  status?: CallStatus;
  output: string;
  anchorId: string;
}

export interface CompressResult {
  text: string;
  compressed: boolean;
  originalLines: number;
  keptLines: number;
  engine?: string;
}

export interface OutputCompressor {
  name: string;
  compress(input: CompressInput): Promise<CompressResult> | CompressResult;
}

export interface VerifyCheck {
  name: string;
  passed: boolean;
  expected?: number;
  actual?: number;
  message?: string;
}

export interface VerifyReport {
  ok: boolean;
  checks: VerifyCheck[];
}

export type IntersectionTier =
  | 'manual'
  | 'stamp-db'
  | 'stamp-stateless'
  | 'turn-hash'
  | 'none';

export interface ManifestHandoffLineageEntry {
  handoffId: string;
  sourceAgent: string;
  sourceSessionId: string;
  startTurn: number;
  endTurn: number;
  exportDir?: string;
}

export interface ManifestTurnFingerprint {
  turnIndex: number;
  userHash: string;
  dialogHash: string;
  execHash: string;
  anchorId: string;
}

export interface ManifestHandoff {
  handoffId: string;
  parentHandoffId?: string;
  mode: 'full' | 'incremental';
  cutTurnIndex: number;
  endTurnIndex: number;
  targetAgent?: string;
  targetSessionId?: string;
  matchedTier?: IntersectionTier;
  lineage: ManifestHandoffLineageEntry[];
  turnFingerprints?: ManifestTurnFingerprint[];
}

export interface Manifest {
  format: 'agent-handoff/1';
  exportedAt: string;
  source: {
    agent: string;
    sessionId: string;
    path: string;
    cwd: string;
    gitBranch?: string;
    parserVersion: string;
  };
  tree: {
    leaves: string[];
    chosenLeafId: string;
    branchCount: number;
    compactionCount: number;
  };
  subagents: {
    id: string;
    role?: string;
    status: SubagentStatus;
    dir: string;
  }[];
  usage?: UsageStats;
  losses: LossEntry[];
  verify: VerifyReport;
  handoff?: ManifestHandoff;
}
