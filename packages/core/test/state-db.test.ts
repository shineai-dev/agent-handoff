import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultStateDbPath,
  extractSessionTurns,
  HandoffStateStore,
  mergeSession,
} from '@agent-handoff/core';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agent-handoff-db-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.AGENT_HANDOFF_STATE_DB;
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('defaultStateDbPath', () => {
  it('uses AGENT_HANDOFF_STATE_DB override or defaults to ~/.agent-handoff/state.sqlite', () => {
    delete process.env.AGENT_HANDOFF_STATE_DB;
    expect(defaultStateDbPath()).toBe(path.join(os.homedir(), '.agent-handoff', 'state.sqlite'));

    process.env.AGENT_HANDOFF_STATE_DB = '  /custom/path/state.sqlite  ';
    expect(defaultStateDbPath()).toBe('/custom/path/state.sqlite');
  });
});

describe('HandoffStateStore', () => {
  it('enforces cross-agent 1-to-1 bindings while allowing one session to bind across multiple distinct agents', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'nested', 'state.sqlite');
    const store = new HandoffStateStore(dbPath);

    try {
      expect(existsSync(dbPath)).toBe(true);

      const bAB = store.upsertBinding(
        { agent: 'codex', sessionId: 's1' },
        { agent: 'claude', sessionId: 's2' },
      );
      expect(bAB.id).toBeGreaterThan(0);

      // Same A:s1 bound to another distinct agent C:s3 is allowed
      store.upsertBinding(
        { agent: 'codex', sessionId: 's1' },
        { agent: 'antigravity', sessionId: 's3' },
      );

      expect(store.listBindings({ agent: 'codex', sessionId: 's1' })).toHaveLength(2);
      expect(store.getBoundPartner({ agent: 'codex', sessionId: 's1' }, 'claude')).toEqual({
        agent: 'claude',
        sessionId: 's2',
      });
      expect(store.getBoundPartner({ agent: 'codex', sessionId: 's1' }, 'antigravity')).toEqual({
        agent: 'antigravity',
        sessionId: 's3',
      });

      // Re-binding A:s1 <-> B:s9 replaces A:s1 <-> B:s2 while keeping A:s1 <-> C:s3 intact
      store.upsertBinding(
        { agent: 'claude', sessionId: 's9' },
        { agent: 'codex', sessionId: 's1' },
      );

      expect(store.getBoundPartner({ agent: 'codex', sessionId: 's1' }, 'claude')).toEqual({
        agent: 'claude',
        sessionId: 's9',
      });
      expect(store.getBoundPartner({ agent: 'claude', sessionId: 's2' }, 'codex')).toBeNull();
      expect(store.getBoundPartner({ agent: 'codex', sessionId: 's1' }, 'antigravity')).toEqual({
        agent: 'antigravity',
        sessionId: 's3',
      });

      // Self-binding is rejected
      expect(() =>
        store.upsertBinding(
          { agent: 'codex', sessionId: 's1' },
          { agent: 'codex', sessionId: 's1' },
        ),
      ).toThrow();

      // Remove only claude binding for codex:s1
      const removedOne = store.removeBinding({ agent: 'codex', sessionId: 's1' }, 'claude');
      expect(removedOne).toBe(1);
      expect(store.getBoundPartner({ agent: 'codex', sessionId: 's1' }, 'claude')).toBeNull();
      expect(store.getBoundPartner({ agent: 'codex', sessionId: 's1' }, 'antigravity')).toEqual({
        agent: 'antigravity',
        sessionId: 's3',
      });

      // Remove all remaining bindings for codex:s1
      const removedRest = store.removeBinding({ agent: 'codex', sessionId: 's1' });
      expect(removedRest).toBe(1);
      expect(store.listBindings({ agent: 'codex', sessionId: 's1' })).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it('records handoffs, turn fingerprints, and traverses multi-hop lineage oldest -> newest with cycle protection', async () => {
    const dir = await makeTempDir();
    const store = new HandoffStateStore(path.join(dir, 'state.sqlite'));

    try {
      const sessionA = mergeSession({
        meta: {
          agent: 'codex',
          sessionId: 'sA',
          cwd: '/app',
          sourcePath: '/tmp/sA.jsonl',
          parserVersion: '1.0.0',
        },
        nodes: [
          { id: 'u1', kind: 'user', text: 'Task 1' },
          { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'Done 1' },
        ],
      });
      const turnsA = extractSessionTurns(sessionA);

      store.recordHandoff(
        {
          handoffId: 'hf_20261217_00000001',
          sourceAgent: 'codex',
          sourceSessionId: 'sA',
          targetAgent: 'claude',
          targetSessionId: 'sB',
          mode: 'full',
          cutTurnIndex: 0,
          endTurnIndex: 1,
          exportDir: '/exports/hf1',
          createdAt: '2026-12-17T01:00:00Z',
        },
        turnsA,
      );

      store.recordHandoff(
        {
          handoffId: 'hf_20261217_00000002',
          sourceAgent: 'claude',
          sourceSessionId: 'sB',
          targetAgent: 'antigravity',
          targetSessionId: 'sC',
          parentHandoffId: 'hf_20261217_00000001',
          mode: 'incremental',
          cutTurnIndex: 1,
          endTurnIndex: 3,
          exportDir: '/exports/hf2',
          createdAt: '2026-12-17T02:00:00Z',
        },
        [],
      );

      store.recordHandoff(
        {
          handoffId: 'hf_20261217_00000003',
          sourceAgent: 'antigravity',
          sourceSessionId: 'sC',
          targetAgent: 'codex',
          targetSessionId: 'sA',
          parentHandoffId: 'hf_20261217_00000002',
          mode: 'incremental',
          cutTurnIndex: 1,
          endTurnIndex: 2,
          exportDir: '/exports/hf3',
          createdAt: '2026-12-17T03:00:00Z',
        },
        [],
      );

      expect(store.getHandoff('hf_20261217_00000001')?.exportDir).toBe('/exports/hf1');
      expect(store.getHandoffTurns('hf_20261217_00000001')).toHaveLength(1);
      expect(store.listHandoffsForSession({ agent: 'claude', sessionId: 'sB' })).toHaveLength(2);

      const lineage = store.getLineage('hf_20261217_00000003');
      expect(lineage.map((r) => r.handoffId)).toEqual([
        'hf_20261217_00000001',
        'hf_20261217_00000002',
        'hf_20261217_00000003',
      ]);

      // Cycle protection test: corrupt parent loop cyc1 -> cyc2 -> cyc1
      store.recordHandoff(
        {
          handoffId: 'hf_20261217_cyc00001',
          sourceAgent: 'codex',
          sourceSessionId: 'sX',
          parentHandoffId: 'hf_20261217_cyc00002',
          mode: 'full',
          cutTurnIndex: 0,
          endTurnIndex: 1,
          exportDir: '/exports/cyc1',
          createdAt: '2026-12-17T04:00:00Z',
        },
        [],
      );
      store.recordHandoff(
        {
          handoffId: 'hf_20261217_cyc00002',
          sourceAgent: 'claude',
          sourceSessionId: 'sY',
          parentHandoffId: 'hf_20261217_cyc00001',
          mode: 'incremental',
          cutTurnIndex: 1,
          endTurnIndex: 2,
          exportDir: '/exports/cyc2',
          createdAt: '2026-12-17T05:00:00Z',
        },
        [],
      );
      const cyclic = store.getLineage('hf_20261217_cyc00002');
      expect(cyclic.map((r) => r.handoffId)).toEqual([
        'hf_20261217_cyc00001',
        'hf_20261217_cyc00002',
      ]);
    } finally {
      store.close();
    }
  });
});
