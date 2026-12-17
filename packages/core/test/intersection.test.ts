import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  detectIntersection,
  exportSessionBundle,
  extractMainChainBody,
  extractSessionTurns,
  formatHandoffStamp,
  HandoffStateStore,
  mergeSession,
  sliceSessionSinceTurn,
  type NormalizedSession,
} from '@agent-handoff/core';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'agent-handoff-int-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function buildSession(
  agent: string,
  sessionId: string,
  turns: Array<{ id: string; user: string; assistant?: string; toolShell?: string; subagentId?: string }>,
): NormalizedSession {
  const nodes: Parameters<typeof mergeSession>[0]['nodes'] = [];
  const subagents: NonNullable<Parameters<typeof mergeSession>[0]['subagents']> = [];
  let prevId: string | undefined;

  for (const t of turns) {
    const uId = `${t.id}-u`;
    nodes.push({ id: uId, ...(prevId ? { parentId: prevId } : {}), kind: 'user', text: t.user });
    prevId = uId;

    if (t.toolShell) {
      const cId = `${t.id}-c`;
      nodes.push({
        id: cId,
        parentId: prevId,
        kind: 'call',
        toolRaw: 'Bash',
        shell: t.toolShell,
        callId: `${t.id}-call`,
        ...(t.subagentId ? { subagentId: t.subagentId } : {}),
        result: 'ok',
      });
      prevId = cId;
    }

    if (t.assistant) {
      const aId = `${t.id}-a`;
      nodes.push({ id: aId, parentId: prevId, kind: 'assistant', text: t.assistant });
      prevId = aId;
    }

    if (t.subagentId) {
      subagents.push({
        id: t.subagentId,
        role: 'worker',
        task: `Task for ${t.subagentId}`,
        spawnCallId: `${t.id}-call`,
        graph: {
          meta: {
            agent,
            sessionId: t.subagentId,
            cwd: '/workspace/app',
            sourcePath: `/tmp/${t.subagentId}.jsonl`,
            parserVersion: '1.0.0',
          },
          nodes: [
            { id: `${t.subagentId}-u`, kind: 'user', text: `Run ${t.subagentId}` },
            { id: `${t.subagentId}-a`, parentId: `${t.subagentId}-u`, kind: 'assistant', text: `Done ${t.subagentId}` },
          ],
        },
      });
    }
  }

  return mergeSession({
    meta: {
      agent,
      sessionId,
      cwd: '/workspace/app',
      sourcePath: `/tmp/${sessionId}.jsonl`,
      parserVersion: '1.0.0',
    },
    nodes,
    subagents,
  });
}

describe('detectIntersection & incremental export', () => {
  it('1. Direct ping-pong A -> B -> A via Tier 1 (stamp-db) skips B handoff prompt turn and handles repeated A -> B', async () => {
    const dir = await makeTempDir();
    const store = new HandoffStateStore(path.join(dir, 'state.sqlite'));

    try {
      const sessionA = buildSession('codex', 'sA', [
        { id: 'a1', user: 'Build initial API', assistant: 'Built initial API.' },
        { id: 'a2', user: 'Add auth middleware', assistant: 'Added auth middleware.' },
      ]);

      const exportA = await exportSessionBundle(sessionA, { outRoot: path.join(dir, 'exports') });
      const turnsA = extractSessionTurns(sessionA);

      store.recordHandoff(
        {
          handoffId: exportA.handoffId,
          sourceAgent: 'codex',
          sourceSessionId: 'sA',
          targetAgent: 'claude',
          targetSessionId: 'sB',
          mode: 'full',
          cutTurnIndex: 0,
          endTurnIndex: turnsA.length,
          exportDir: exportA.exportDir,
          createdAt: '2026-12-17T01:00:00Z',
        },
        turnsA,
      );

      // B received A's prompt on Turn 1, then did new work on Turn 2
      const sessionB = buildSession('claude', 'sB', [
        { id: 'b1', user: exportA.prompt, assistant: 'Understood, continuing from A.' },
        { id: 'b2', user: 'Add rate limiter', assistant: 'Added rate limiter and tests.' },
      ]);

      const resBtoA = await detectIntersection({
        sourceSession: sessionB,
        targetSession: sessionA,
        store,
      });

      expect(resBtoA.tier).toBe('stamp-db');
      expect(resBtoA.found).toBe(true);
      expect(resBtoA.cutTurnIndex).toBe(1);
      expect(resBtoA.sinceTurn).toBe(2);
      expect(resBtoA.intermediateHops).toEqual([]);
      expect(resBtoA.parentHandoffId).toBe(exportA.handoffId);

      const slicedB = sliceSessionSinceTurn(sessionB, resBtoA.sinceTurn, resBtoA.sourceTurns);
      expect(extractSessionTurns(slicedB)).toHaveLength(1);
      expect(slicedB.mainChain.some((i) => i.text.includes('Add rate limiter'))).toBe(true);
      expect(slicedB.mainChain.some((i) => i.text.includes(exportA.handoffId))).toBe(false);

      // Repeated A -> B (A progressed to Turn 3 without B returning yet)
      const sessionAProgressed = buildSession('codex', 'sA', [
        { id: 'a1', user: 'Build initial API', assistant: 'Built initial API.' },
        { id: 'a2', user: 'Add auth middleware', assistant: 'Added auth middleware.' },
        { id: 'a3', user: 'Fix lint warnings in API', assistant: 'Fixed lint warnings.' },
      ]);
      const resAtoBAgain = await detectIntersection({
        sourceSession: sessionAProgressed,
        targetSession: sessionB,
        store,
      });
      expect(resAtoBAgain.tier).toBe('stamp-db');
      expect(resAtoBAgain.found).toBe(true);
      expect(resAtoBAgain.cutTurnIndex).toBe(2);
      expect(resAtoBAgain.sinceTurn).toBe(3);
    } finally {
      store.close();
    }
  });

  it('2. Multi-hop A -> B -> C -> A via Tier 1 (stamp-db) returns intermediateHops [B] and auto-merges B + C deltas into main.md', async () => {
    const dir = await makeTempDir();
    const outRoot = path.join(dir, 'exports');
    const store = new HandoffStateStore(path.join(dir, 'state.sqlite'));

    try {
      // Hop 1: A -> B
      const sessionA = buildSession('codex', 'sA', [
        { id: 'a1', user: 'Design schema', assistant: 'Schema designed.' },
      ]);
      const exportA = await exportSessionBundle(sessionA, { outRoot });
      store.recordHandoff(
        {
          handoffId: exportA.handoffId,
          sourceAgent: 'codex',
          sourceSessionId: 'sA',
          targetAgent: 'claude',
          targetSessionId: 'sB',
          mode: 'full',
          cutTurnIndex: 0,
          endTurnIndex: 1,
          exportDir: exportA.exportDir,
          createdAt: '2026-12-17T01:00:00Z',
        },
        extractSessionTurns(sessionA),
      );

      // Hop 2: B works on Turn 2..3, then exports incremental B -> C
      const sessionB = buildSession('claude', 'sB', [
        { id: 'b1', user: exportA.prompt, assistant: 'Picked up from A.' },
        { id: 'b2', user: 'Implement SQLite migrations', assistant: 'Migrations implemented.' },
        { id: 'b3', user: 'Add migration tests', assistant: 'Migration tests pass.' },
      ]);
      const bTurns = extractSessionTurns(sessionB);
      const slicedB = sliceSessionSinceTurn(sessionB, 2, bTurns);
      const exportB = await exportSessionBundle(slicedB, {
        outRoot,
        incremental: {
          handoffId: 'hf_20261217_bbbb0002',
          parentHandoffId: exportA.handoffId,
          mode: 'incremental',
          cutTurnIndex: 1,
          sinceTurn: 2,
          endTurnIndex: 3,
          targetAgent: 'antigravity',
          targetSessionId: 'sC',
          lineage: [
            {
              handoffId: exportA.handoffId,
              sourceAgent: 'codex',
              sourceSessionId: 'sA',
              startTurn: 1,
              endTurn: 1,
              exportDir: exportA.exportDir,
            },
            {
              handoffId: 'hf_20261217_bbbb0002',
              sourceAgent: 'claude',
              sourceSessionId: 'sB',
              startTurn: 2,
              endTurn: 3,
              exportDir: path.join(outRoot, 'claude-app-sB'),
            },
          ],
        },
        turnFingerprints: bTurns,
      });

      store.recordHandoff(
        {
          handoffId: exportB.handoffId,
          sourceAgent: 'claude',
          sourceSessionId: 'sB',
          targetAgent: 'antigravity',
          targetSessionId: 'sC',
          parentHandoffId: exportA.handoffId,
          mode: 'incremental',
          cutTurnIndex: 1,
          endTurnIndex: 3,
          exportDir: exportB.exportDir,
          createdAt: '2026-12-17T02:00:00Z',
        },
        bTurns,
      );

      // Hop 3: C received B's prompt on Turn 1, worked on Turn 2, now returns C -> A
      const sessionC = buildSession('antigravity', 'sC', [
        { id: 'c1', user: exportB.prompt, assistant: 'Continuing from B.' },
        { id: 'c2', user: 'Wire CLI commands for migrations', assistant: 'CLI wired and verified.' },
      ]);

      const intersection = await detectIntersection({
        sourceSession: sessionC,
        targetSession: sessionA,
        store,
      });

      expect(intersection.tier).toBe('stamp-db');
      expect(intersection.found).toBe(true);
      expect(intersection.cutTurnIndex).toBe(1);
      expect(intersection.sinceTurn).toBe(2);
      expect(intersection.intermediateHops).toHaveLength(1);
      expect(intersection.intermediateHops[0]).toMatchObject({
        handoffId: 'hf_20261217_bbbb0002',
        sourceAgent: 'claude',
        sourceSessionId: 'sB',
        startTurn: 2,
        endTurn: 3,
        exportDir: exportB.exportDir,
      });

      const slicedC = sliceSessionSinceTurn(sessionC, intersection.sinceTurn, intersection.sourceTurns);
      const bMainBody = extractMainChainBody(
        await (await import('node:fs/promises')).readFile(exportB.mainMdPath, 'utf8'),
      );

      const exportC = await exportSessionBundle(slicedC, {
        outRoot,
        incremental: {
          handoffId: 'hf_20261217_cccc0003',
          parentHandoffId: exportB.handoffId,
          mode: 'incremental',
          cutTurnIndex: intersection.cutTurnIndex,
          sinceTurn: intersection.sinceTurn,
          endTurnIndex: intersection.totalSourceTurns,
          matchedTier: intersection.tier,
          targetAgent: 'codex',
          targetSessionId: 'sA',
          lineage: [
            {
              handoffId: exportA.handoffId,
              sourceAgent: 'codex',
              sourceSessionId: 'sA',
              startTurn: 1,
              endTurn: 1,
              exportDir: exportA.exportDir,
            },
            ...intersection.intermediateHops,
            {
              handoffId: 'hf_20261217_cccc0003',
              sourceAgent: 'antigravity',
              sourceSessionId: 'sC',
              startTurn: 2,
              endTurn: 2,
            },
          ],
          intermediateSegments: [
            {
              handoffId: exportB.handoffId,
              sourceAgent: 'claude',
              sourceSessionId: 'sB',
              startTurn: 2,
              endTurn: 3,
              markdownBody: bMainBody,
            },
          ],
        },
        turnFingerprints: intersection.sourceTurns,
      });

      expect(exportC.verify.ok).toBe(true);
      const cMainMd = await (await import('node:fs/promises')).readFile(exportC.mainMdPath, 'utf8');
      expect(cMainMd).toContain('## 中间跳新增进展（自动合并）');
      expect(cMainMd).toContain('来自 claude (`sB`, Turn 2..3)');
      expect(cMainMd).toContain('Implement SQLite migrations');
      expect(cMainMd).toContain('Wire CLI commands for migrations');
      expect(cMainMd).not.toContain('Picked up from A.');
      expect(cMainMd).not.toContain('Continuing from B.');

      expect(exportC.prompt).toContain('[agent-handoff:hf_20261217_cccc0003|src=antigravity:sC|turns=2..2|parent=hf_20261217_bbbb0002]');
      expect(exportC.prompt).toContain('claude');
    } finally {
      store.close();
    }
  });

  it('3. Tier 2 (stamp-stateless) recovers both direct and multi-hop cut points with zero SQLite DB via stamps & manifest.json', async () => {
    const dir = await makeTempDir();
    const outRoot = path.join(dir, 'exports');

    // Direct stateless recovery A -> B -> A
    const sessionA = buildSession('codex', 'sA', [
      { id: 'a1', user: 'Start task', assistant: 'Started.' },
    ]);
    const stampA = formatHandoffStamp({
      handoffId: 'hf_20261217_aaaa0001',
      sourceAgent: 'codex',
      sourceSessionId: 'sA',
      startTurn: 1,
      endTurn: 1,
    });
    const sessionB = buildSession('claude', 'sB', [
      { id: 'b1', user: `Continue\n${stampA}`, assistant: 'Continuing.' },
      { id: 'b2', user: 'Finish step 2', assistant: 'Finished step 2.' },
    ]);

    const directStateless = await detectIntersection({
      sourceSession: sessionB,
      targetSession: sessionA,
      // no store!
    });
    expect(directStateless.tier).toBe('stamp-stateless');
    expect(directStateless.found).toBe(true);
    expect(directStateless.cutTurnIndex).toBe(1);
    expect(directStateless.sinceTurn).toBe(2);

    // Multi-hop stateless recovery A -> B -> C -> A via manifest.json on disk
    const exportB = await exportSessionBundle(sliceSessionSinceTurn(sessionB, 2), {
      outRoot,
      incremental: {
        handoffId: 'hf_20261217_bbbb0002',
        parentHandoffId: 'hf_20261217_aaaa0001',
        mode: 'incremental',
        cutTurnIndex: 1,
        sinceTurn: 2,
        endTurnIndex: 2,
        targetAgent: 'antigravity',
        targetSessionId: 'sC',
        lineage: [
          {
            handoffId: 'hf_20261217_aaaa0001',
            sourceAgent: 'codex',
            sourceSessionId: 'sA',
            startTurn: 1,
            endTurn: 1,
          },
          {
            handoffId: 'hf_20261217_bbbb0002',
            sourceAgent: 'claude',
            sourceSessionId: 'sB',
            startTurn: 2,
            endTurn: 2,
            exportDir: path.join(outRoot, 'claude-app-sB'),
          },
        ],
      },
    });

    const sessionC = buildSession('antigravity', 'sC', [
      { id: 'c1', user: exportB.prompt, assistant: 'Picked up B.' },
      { id: 'c2', user: 'Polish UI', assistant: 'UI polished.' },
    ]);

    const multiHopStateless = await detectIntersection({
      sourceSession: sessionC,
      targetSession: sessionA,
      // no store!
    });
    expect(multiHopStateless.tier).toBe('stamp-stateless');
    expect(multiHopStateless.found).toBe(true);
    expect(multiHopStateless.cutTurnIndex).toBe(1);
    expect(multiHopStateless.sinceTurn).toBe(2);
    expect(multiHopStateless.intermediateHops).toHaveLength(1);
    expect(multiHopStateless.intermediateHops[0].handoffId).toBe('hf_20261217_bbbb0002');

    // Symmetric repeated A -> B without store
    const sessionA2 = buildSession('codex', 'sA', [
      { id: 'a1', user: 'Turn 1', assistant: 'Ans 1' },
      { id: 'a2', user: 'Turn 2', assistant: 'Ans 2' },
    ]);
    const sessionBWithStampFromA = buildSession('claude', 'sB2', [
      {
        id: 'b1',
        user: `Init\n${formatHandoffStamp({
          handoffId: 'hf_20261217_aaaa0009',
          sourceAgent: 'codex',
          sourceSessionId: 'sA',
          startTurn: 1,
          endTurn: 1,
        })}`,
        assistant: 'Done.',
      },
    ]);
    const symStateless = await detectIntersection({
      sourceSession: sessionA2,
      targetSession: sessionBWithStampFromA,
    });
    expect(symStateless.tier).toBe('stamp-stateless');
    expect(symStateless.found).toBe(true);
    expect(symStateless.cutTurnIndex).toBe(1);
    expect(symStateless.sinceTurn).toBe(2);
  });

  it('4. Tier 3 (turn-hash) recovers cut point via dialogHash even when tool calls were omitted, and avoids false positives on short prompts', async () => {
    const sourceSession = buildSession('codex', 's-src', [
      {
        id: 't1',
        user: 'Refactor the authentication module to support JWT refresh tokens',
        toolShell: 'pnpm test',
        assistant: 'Refactored authentication module and all tests pass.',
      },
      {
        id: 't2',
        user: 'Now add OpenAPI documentation for the refresh endpoint',
        assistant: 'Added OpenAPI docs.',
      },
    ]);

    // Target session has Turn 1 in conversation-only form (no tool calls, no stamps, no DB)
    const targetSession = buildSession('claude', 's-tgt', [
      {
        id: 'bt1',
        user: 'Refactor the authentication module to support JWT refresh tokens',
        assistant: 'Refactored authentication module and all tests pass.',
      },
    ]);

    const res = await detectIntersection({ sourceSession, targetSession });
    expect(res.tier).toBe('turn-hash');
    expect(res.found).toBe(true);
    expect(res.cutTurnIndex).toBe(1);
    expect(res.sinceTurn).toBe(2);

    // Short generic user message (< 12 chars) without matching assistant reply must NOT false-positive
    const shortA = buildSession('codex', 'short-a', [
      { id: 'sa1', user: '继续', assistant: 'Answer A' },
    ]);
    const shortB = buildSession('claude', 'short-b', [
      { id: 'sb1', user: '继续', assistant: 'Answer B' },
    ]);
    const noMatch = await detectIntersection({ sourceSession: shortA, targetSession: shortB });
    expect(noMatch.tier).toBe('none');
    expect(noMatch.found).toBe(false);
    expect(noMatch.cutTurnIndex).toBe(0);
    expect(noMatch.sinceTurn).toBe(1);
  });

  it('5. Manual override (Tier 4) works cleanly and sliced subagents exclude pre-cut subagents while verify.ok === true', async () => {
    const dir = await makeTempDir();
    const outRoot = path.join(dir, 'exports');

    const session = buildSession('codex', 'sub-filter-sess', [
      {
        id: 't1',
        user: 'Investigate legacy module',
        toolShell: 'echo old',
        subagentId: 'sub-old',
        assistant: 'Legacy investigated.',
      },
      {
        id: 't2',
        user: 'Implement new module with worker',
        toolShell: 'echo new',
        subagentId: 'sub-new',
        assistant: 'New module implemented.',
      },
    ]);

    const manual = await detectIntersection({
      sourceSession: session,
      targetSession: buildSession('claude', 'other', []),
      manualSinceTurn: 2,
    });
    expect(manual.tier).toBe('manual');
    expect(manual.found).toBe(true);
    expect(manual.cutTurnIndex).toBe(1);
    expect(manual.sinceTurn).toBe(2);

    const sliced = sliceSessionSinceTurn(session, manual.sinceTurn, manual.sourceTurns);
    expect(sliced.subagents.map((s) => s.id)).toEqual(['sub-new']);
    expect(sliced.preCompactionHistory).toEqual([]);

    const exported = await exportSessionBundle(sliced, {
      outRoot,
      incremental: {
        handoffId: 'hf_20261217_man00001',
        mode: 'incremental',
        cutTurnIndex: manual.cutTurnIndex,
        sinceTurn: manual.sinceTurn,
        endTurnIndex: manual.totalSourceTurns,
        matchedTier: manual.tier,
        lineage: [
          {
            handoffId: 'hf_20261217_man00001',
            sourceAgent: 'codex',
            sourceSessionId: 'sub-filter-sess',
            startTurn: 2,
            endTurn: 2,
          },
        ],
      },
      turnFingerprints: manual.sourceTurns,
    });

    expect(exported.verify.ok).toBe(true);
    expect(exported.manifest.subagents.map((s) => s.id)).toEqual(['sub-new']);

    // Empty delta when sinceTurn > totalTurns
    const emptySlice = sliceSessionSinceTurn(session, 99, manual.sourceTurns);
    expect(emptySlice.mainChain).toEqual([]);
    expect(emptySlice.subagents).toEqual([]);
  });
});
