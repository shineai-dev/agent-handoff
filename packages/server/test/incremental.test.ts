import { describe, expect, it } from 'vitest';
import { HandoffStateStore, mergeSession, type NormalizedSession } from '@agent-handoff/core';
import { resolveIncrementalPlan } from '@agent-handoff/server';

function makeSession(
  agent: string,
  sessionId: string,
  turns: Array<{ user: string; assistant: string }>,
): NormalizedSession {
  const nodes = turns.flatMap((t, idx) => {
    const uId = `u${idx + 1}`;
    const aId = `a${idx + 1}`;
    return [
      {
        id: uId,
        ...(idx > 0 ? { parentId: `a${idx}` } : {}),
        kind: 'user' as const,
        text: t.user,
      },
      {
        id: aId,
        parentId: uId,
        kind: 'assistant' as const,
        text: t.assistant,
      },
    ];
  });

  return mergeSession({
    meta: {
      agent,
      sessionId,
      cwd: '/workspace/demo',
      sourcePath: `/tmp/nonexistent-${agent}-${sessionId}.jsonl`,
      parserVersion: '1.0.0',
    },
    nodes,
  });
}

describe('resolveIncrementalPlan', () => {
  it('preserves parentHandoffId on full exports and falls back to placeholder when intermediate hop is unreadable', async () => {
    const store = new HandoffStateStore(':memory:');
    try {
      const sessA = makeSession('codex', 'a1', [{ user: 'Init A', assistant: 'A done' }]);
      const sessB = makeSession('claude', 'b1', [
        { user: 'Init B\n[agent-handoff:hf_20261217_aaaa1111|src=codex:a1|turns=1..1]', assistant: 'B got A' },
        { user: 'Work in B', assistant: 'B work done' },
      ]);
      const sessC = makeSession('dsh', 'c1', [
        { user: 'Init C\n[agent-handoff:hf_20261217_bbbb2222|src=claude:b1|turns=2..2|parent=hf_20261217_aaaa1111]', assistant: 'C got B' },
        { user: 'Work in C', assistant: 'C work done' },
      ]);

      store.recordHandoff(
        {
          handoffId: 'hf_20261217_aaaa1111',
          sourceAgent: 'codex',
          sourceSessionId: 'a1',
          mode: 'full',
          cutTurnIndex: 0,
          endTurnIndex: 1,
          exportDir: '/nonexistent/export-a',
          createdAt: '2026-12-17T00:00:00.000Z',
        },
        [],
      );
      store.recordHandoff(
        {
          handoffId: 'hf_20261217_bbbb2222',
          sourceAgent: 'claude',
          sourceSessionId: 'b1',
          targetAgent: 'dsh',
          targetSessionId: 'c1',
          parentHandoffId: 'hf_20261217_aaaa1111',
          mode: 'incremental',
          cutTurnIndex: 1,
          endTurnIndex: 2,
          exportDir: '/nonexistent/export-b',
          createdAt: '2026-12-17T00:01:00.000Z',
        },
        [],
      );

      // Full export of C preserves detected parentHandoffId & lineage
      const fullPlan = await resolveIncrementalPlan({
        sourceSession: sessC,
        store,
        mode: 'full',
      });
      expect(fullPlan.incremental.mode).toBe('full');
      expect(fullPlan.incremental.parentHandoffId).toBe('hf_20261217_bbbb2222');
      expect(fullPlan.incremental.lineage.map((l) => l.handoffId)).toEqual([
        'hf_20261217_aaaa1111',
        'hf_20261217_bbbb2222',
        fullPlan.incremental.handoffId,
      ]);

      // Incremental C -> A without cache or readable disk exportDir uses Try 3 placeholder
      const incrPlan = await resolveIncrementalPlan({
        sourceSession: sessC,
        targetSession: sessA,
        store,
        mode: 'incremental',
      });
      expect(incrPlan.incremental.mode).toBe('incremental');
      expect(incrPlan.incremental.sinceTurn).toBe(2);
      expect(incrPlan.incremental.intermediateSegments).toHaveLength(1);
      expect(incrPlan.incremental.intermediateSegments?.[0]?.markdownBody).toContain(
        '中间跳 claude:b1 Turn 2..2 的原始记录已不可读',
      );
    } finally {
      store.close();
    }
  });
});
