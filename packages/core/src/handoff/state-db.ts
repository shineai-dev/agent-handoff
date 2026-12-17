import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { TurnFingerprint } from './turns.js';

export interface SessionEndpoint {
  agent: string;
  sessionId: string;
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

export interface HandoffRecord {
  handoffId: string;
  sourceAgent: string;
  sourceSessionId: string;
  targetAgent?: string;
  targetSessionId?: string;
  parentHandoffId?: string;
  mode: 'full' | 'incremental';
  cutTurnIndex: number;
  endTurnIndex: number;
  exportDir: string;
  createdAt: string;
}

export interface StoredTurnFingerprint {
  handoffId: string;
  turnIndex: number;
  userHash: string;
  dialogHash: string;
  execHash: string;
  anchorId: string;
}

interface BindingRow {
  id: number;
  agent_a: string;
  session_a: string;
  agent_b: string;
  session_b: string;
  created_at: string;
  updated_at: string;
}

interface HandoffRow {
  handoff_id: string;
  source_agent: string;
  source_session_id: string;
  target_agent: string | null;
  target_session_id: string | null;
  parent_handoff_id: string | null;
  mode: 'full' | 'incremental';
  cut_turn_index: number;
  end_turn_index: number;
  export_dir: string;
  created_at: string;
}

interface TurnRow {
  handoff_id: string;
  turn_index: number;
  user_hash: string;
  dialog_hash: string;
  exec_hash: string;
  anchor_id: string;
}

/**
 * Resolves the state SQLite database path from `AGENT_HANDOFF_STATE_DB`
 * or `~/.agent-handoff/state.sqlite`.
 */
export function defaultStateDbPath(): string {
  const override = process.env.AGENT_HANDOFF_STATE_DB?.trim();
  return override && override.length > 0
    ? override
    : path.join(os.homedir(), '.agent-handoff', 'state.sqlite');
}

function canonicalizePair(
  a: SessionEndpoint,
  b: SessionEndpoint,
): { first: SessionEndpoint; second: SessionEndpoint } {
  if (a.agent < b.agent || (a.agent === b.agent && a.sessionId < b.sessionId)) {
    return { first: a, second: b };
  }
  return { first: b, second: a };
}

function mapBindingRow(row: BindingRow): SessionBinding {
  return {
    id: Number(row.id),
    agentA: row.agent_a,
    sessionA: row.session_a,
    agentB: row.agent_b,
    sessionB: row.session_b,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapHandoffRow(row: HandoffRow): HandoffRecord {
  return {
    handoffId: row.handoff_id,
    sourceAgent: row.source_agent,
    sourceSessionId: row.source_session_id,
    ...(row.target_agent !== null ? { targetAgent: row.target_agent } : {}),
    ...(row.target_session_id !== null ? { targetSessionId: row.target_session_id } : {}),
    ...(row.parent_handoff_id !== null ? { parentHandoffId: row.parent_handoff_id } : {}),
    mode: row.mode,
    cutTurnIndex: Number(row.cut_turn_index),
    endTurnIndex: Number(row.end_turn_index),
    exportDir: row.export_dir,
    createdAt: row.created_at,
  };
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Local SQLite persistence store for cross-agent 1-to-1 session bindings,
 * handoff lineage records, and turn fingerprints.
 */
export class HandoffStateStore {
  private readonly db: DatabaseSync;

  constructor(dbPath?: string) {
    const resolved = dbPath ?? defaultStateDbPath();
    if (resolved !== ':memory:') {
      mkdirSync(path.dirname(resolved), { recursive: true });
    }
    this.db = new DatabaseSync(resolved);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_bindings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        agent_a TEXT NOT NULL,
        session_a TEXT NOT NULL,
        agent_b TEXT NOT NULL,
        session_b TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (agent_a, session_a, agent_b),
        UNIQUE (agent_b, session_b, agent_a),
        CHECK (NOT (agent_a = agent_b AND session_a = session_b))
      );

      CREATE TABLE IF NOT EXISTS handoffs (
        handoff_id TEXT PRIMARY KEY,
        source_agent TEXT NOT NULL,
        source_session_id TEXT NOT NULL,
        target_agent TEXT,
        target_session_id TEXT,
        parent_handoff_id TEXT,
        mode TEXT NOT NULL,
        cut_turn_index INTEGER NOT NULL,
        end_turn_index INTEGER NOT NULL,
        export_dir TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_handoffs_source
        ON handoffs (source_agent, source_session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_handoffs_target
        ON handoffs (target_agent, target_session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_handoffs_export_dir
        ON handoffs (export_dir);

      CREATE TABLE IF NOT EXISTS handoff_turns (
        handoff_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        user_hash TEXT NOT NULL,
        dialog_hash TEXT NOT NULL,
        exec_hash TEXT NOT NULL,
        anchor_id TEXT NOT NULL,
        PRIMARY KEY (handoff_id, turn_index)
      );
    `);
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if transaction was already closed
      }
      throw err;
    }
  }

  /**
   * Upserts a cross-agent 1-to-1 session binding, replacing any conflicting
   * binding on the same `(endpoint, partnerAgent)` pair while keeping bindings
   * to other agents intact.
   */
  upsertBinding(a: SessionEndpoint, b: SessionEndpoint): SessionBinding {
    if (!a.agent || !a.sessionId || !b.agent || !b.sessionId) {
      throw new Error('Session endpoint agent and sessionId must be non-empty');
    }
    if (a.agent === b.agent && a.sessionId === b.sessionId) {
      throw new Error(`Cannot bind a session to itself: ${a.agent}:${a.sessionId}`);
    }

    const { first, second } = canonicalizePair(a, b);
    const now = new Date().toISOString();

    return this.runInTransaction(() => {
      const existing = this.db
        .prepare(
          `SELECT id, created_at FROM session_bindings
           WHERE agent_a = ? AND session_a = ? AND agent_b = ? AND session_b = ?`,
        )
        .get(first.agent, first.sessionId, second.agent, second.sessionId) as
        | { id: number; created_at: string }
        | undefined;

      if (existing) {
        this.db
          .prepare('UPDATE session_bindings SET updated_at = ? WHERE id = ?')
          .run(now, existing.id);
        const updated = this.db
          .prepare('SELECT * FROM session_bindings WHERE id = ?')
          .get(existing.id) as unknown as BindingRow;
        return mapBindingRow(updated);
      }

      // Delete any conflicting binding for `a` with `b.agent` OR for `b` with `a.agent`
      this.db
        .prepare(
          `DELETE FROM session_bindings
           WHERE (agent_a = ? AND session_a = ? AND agent_b = ?)
              OR (agent_b = ? AND session_b = ? AND agent_a = ?)
              OR (agent_a = ? AND session_a = ? AND agent_b = ?)
              OR (agent_b = ? AND session_b = ? AND agent_a = ?)`,
        )
        .run(
          a.agent,
          a.sessionId,
          b.agent,
          a.agent,
          a.sessionId,
          b.agent,
          b.agent,
          b.sessionId,
          a.agent,
          b.agent,
          b.sessionId,
          a.agent,
        );

      const info = this.db
        .prepare(
          `INSERT INTO session_bindings (agent_a, session_a, agent_b, session_b, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(first.agent, first.sessionId, second.agent, second.sessionId, now, now);

      const inserted = this.db
        .prepare('SELECT * FROM session_bindings WHERE id = ?')
        .get(Number(info.lastInsertRowid)) as unknown as BindingRow;
      return mapBindingRow(inserted);
    });
  }

  /**
   * Removes bindings involving `a`. When `targetAgent` is provided, only removes
   * the binding between `a` and `targetAgent`.
   */
  removeBinding(a: SessionEndpoint, targetAgent?: string): number {
    if (targetAgent !== undefined) {
      const res = this.db
        .prepare(
          `DELETE FROM session_bindings
           WHERE (agent_a = ? AND session_a = ? AND agent_b = ?)
              OR (agent_b = ? AND session_b = ? AND agent_a = ?)`,
        )
        .run(a.agent, a.sessionId, targetAgent, a.agent, a.sessionId, targetAgent);
      return Number(res.changes);
    }

    const res = this.db
      .prepare(
        `DELETE FROM session_bindings
         WHERE (agent_a = ? AND session_a = ?)
            OR (agent_b = ? AND session_b = ?)`,
      )
      .run(a.agent, a.sessionId, a.agent, a.sessionId);
    return Number(res.changes);
  }

  /**
   * Lists persisted session bindings matching optional `agent` / `sessionId` filters.
   */
  listBindings(filter?: { agent?: string; sessionId?: string }): SessionBinding[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.agent !== undefined && filter?.sessionId !== undefined) {
      clauses.push('((agent_a = ? AND session_a = ?) OR (agent_b = ? AND session_b = ?))');
      params.push(filter.agent, filter.sessionId, filter.agent, filter.sessionId);
    } else if (filter?.agent !== undefined) {
      clauses.push('(agent_a = ? OR agent_b = ?)');
      params.push(filter.agent, filter.agent);
    } else if (filter?.sessionId !== undefined) {
      clauses.push('(session_a = ? OR session_b = ?)');
      params.push(filter.sessionId, filter.sessionId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM session_bindings ${where} ORDER BY updated_at DESC, id DESC`)
      .all(...params) as unknown as BindingRow[];
    return rows.map(mapBindingRow);
  }

  /**
   * Returns the bound partner endpoint for `endpoint` (filtered to `targetAgent` if specified).
   */
  getBoundPartner(endpoint: SessionEndpoint, targetAgent?: string): SessionEndpoint | null {
    const bindings = this.listBindings(endpoint);
    for (const binding of bindings) {
      const partner: SessionEndpoint =
        binding.agentA === endpoint.agent && binding.sessionA === endpoint.sessionId
          ? { agent: binding.agentB, sessionId: binding.sessionB }
          : { agent: binding.agentA, sessionId: binding.sessionA };

      if (targetAgent === undefined || partner.agent === targetAgent) {
        return partner;
      }
    }
    return null;
  }

  /**
   * Atomically records a handoff and its associated turn fingerprints.
   */
  recordHandoff(record: HandoffRecord, turns: TurnFingerprint[]): void {
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT OR REPLACE INTO handoffs (
             handoff_id, source_agent, source_session_id,
             target_agent, target_session_id, parent_handoff_id,
             mode, cut_turn_index, end_turn_index, export_dir, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.handoffId,
          record.sourceAgent,
          record.sourceSessionId,
          record.targetAgent ?? null,
          record.targetSessionId ?? null,
          record.parentHandoffId ?? null,
          record.mode,
          record.cutTurnIndex,
          record.endTurnIndex,
          record.exportDir,
          record.createdAt,
        );

      this.db.prepare('DELETE FROM handoff_turns WHERE handoff_id = ?').run(record.handoffId);

      const insertTurn = this.db.prepare(
        `INSERT INTO handoff_turns (
           handoff_id, turn_index, user_hash, dialog_hash, exec_hash, anchor_id
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const turn of turns) {
        insertTurn.run(
          record.handoffId,
          turn.turnIndex,
          turn.userHash,
          turn.dialogHash,
          turn.execHash,
          turn.anchorId,
        );
      }
    });
  }

  /**
   * Retrieves a handoff record by ID.
   */
  getHandoff(handoffId: string): HandoffRecord | null {
    const row = this.db
      .prepare('SELECT * FROM handoffs WHERE handoff_id = ?')
      .get(handoffId) as unknown as HandoffRow | undefined;
    return row ? mapHandoffRow(row) : null;
  }

  /**
   * Finds the most recent handoff record matching an export directory path.
   */
  findHandoffByExportDir(exportDir: string): HandoffRecord | null {
    const exact = this.db
      .prepare('SELECT * FROM handoffs WHERE export_dir = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
      .get(exportDir) as unknown as HandoffRow | undefined;
    if (exact) return mapHandoffRow(exact);

    const targetNorm = normalizePathForCompare(exportDir);
    const allRows = this.db
      .prepare('SELECT * FROM handoffs ORDER BY created_at DESC, rowid DESC')
      .all() as unknown as HandoffRow[];
    for (const row of allRows) {
      if (normalizePathForCompare(row.export_dir) === targetNorm) {
        return mapHandoffRow(row);
      }
    }
    return null;
  }

  /**
   * Retrieves stored turn fingerprints for a given handoff ID ordered by `turnIndex`.
   */
  getHandoffTurns(handoffId: string): StoredTurnFingerprint[] {
    const rows = this.db
      .prepare('SELECT * FROM handoff_turns WHERE handoff_id = ? ORDER BY turn_index ASC')
      .all(handoffId) as unknown as TurnRow[];
    return rows.map((row) => ({
      handoffId: row.handoff_id,
      turnIndex: Number(row.turn_index),
      userHash: row.user_hash,
      dialogHash: row.dialog_hash,
      execHash: row.exec_hash,
      anchorId: row.anchor_id,
    }));
  }

  /**
   * Traverses `parentHandoffId` links with cycle protection and returns the
   * lineage ordered oldest -> newest.
   */
  getLineage(handoffId: string, maxDepth = 32): HandoffRecord[] {
    const chain: HandoffRecord[] = [];
    const visited = new Set<string>();
    let currentId: string | undefined = handoffId;

    while (currentId && chain.length < maxDepth && !visited.has(currentId)) {
      visited.add(currentId);
      const record = this.getHandoff(currentId);
      if (!record) break;
      chain.push(record);
      currentId = record.parentHandoffId;
    }

    chain.reverse();
    return chain;
  }

  /**
   * Lists all handoff records where `endpoint` is either source or target.
   */
  listHandoffsForSession(endpoint: SessionEndpoint): HandoffRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM handoffs
         WHERE (source_agent = ? AND source_session_id = ?)
            OR (target_agent = ? AND target_session_id = ?)
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(
        endpoint.agent,
        endpoint.sessionId,
        endpoint.agent,
        endpoint.sessionId,
      ) as unknown as HandoffRow[];
    return rows.map(mapHandoffRow);
  }

  close(): void {
    this.db.close();
  }
}
