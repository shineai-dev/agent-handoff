import { describe, expect, it } from 'vitest';
import {
  classifyTool,
  mergeSession,
  normalizeGraph,
  selectMainChain,
  type Item,
  type RawNode,
  type RawSessionGraph,
} from '@agent-handoff/core';

function makeMeta(sessionId = 'sess-1', mtimeMs?: number): RawSessionGraph['meta'] {
  return {
    agent: 'codex',
    sessionId,
    cwd: '/tmp/project',
    sourcePath: `/tmp/${sessionId}.jsonl`,
    parserVersion: '1.0.0',
    ...(mtimeMs !== undefined ? { mtimeMs } : {}),
  };
}

describe('classifyTool', () => {
  it('maps known raw tool names to normalized categories', () => {
    for (const name of ['Bash', 'exec_command', 'run_command', 'shell_command']) {
      expect(classifyTool(name)).toBe('shell');
    }
    for (const name of ['Read', 'read_file', 'view_file']) {
      expect(classifyTool(name)).toBe('read');
    }
    for (const name of ['Write', 'write_file', 'write_to_file']) {
      expect(classifyTool(name)).toBe('write');
    }
    for (const name of ['Edit', 'edit_file', 'apply_patch', 'replace_file_content']) {
      expect(classifyTool(name)).toBe('edit');
    }
    for (const name of ['Grep', 'Glob', 'find_by_name', 'grep_search']) {
      expect(classifyTool(name)).toBe('search');
    }
    expect(classifyTool('web_search')).toBe('other');
    expect(classifyTool(undefined)).toBe('other');
  });
});

describe('normalizeGraph', () => {
  it('assigns deterministic 1-based anchorIds, preserves thinking/images, and pairs calls with results', () => {
    const img = { id: 'img-1', filename: 'shot.png', mimeType: 'image/png' };
    const graph: RawSessionGraph = {
      meta: makeMeta(),
      nodes: [
        { id: 'n1', kind: 'user', text: 'Inspect this', images: [img] },
        {
          id: 'n2',
          parentId: 'n1',
          kind: 'assistant',
          text: 'Running checks',
          thinking: 'Need to inspect tests',
        },
        {
          id: 'n3',
          parentId: 'n2',
          kind: 'call',
          toolRaw: 'Bash',
          shell: 'pnpm test',
          callId: 'c1',
        },
        {
          id: 'n4',
          parentId: 'n3',
          kind: 'result',
          callId: 'c1',
          result: '1 passed',
          isError: false,
        },
        {
          id: 'n5',
          parentId: 'n4',
          kind: 'call',
          toolRaw: 'Read',
          input: 'missing.ts',
          callId: 'c2',
        },
        {
          id: 'n6',
          parentId: 'n5',
          kind: 'result',
          callId: 'c2',
          result: 'ENOENT',
          isError: true,
        },
        {
          id: 'n7',
          parentId: 'n6',
          kind: 'call',
          toolRaw: 'Edit',
          input: 'app.ts',
          callId: 'c3',
        },
        {
          id: 'n8',
          parentId: 'n7',
          kind: 'result',
          callId: 'orphan-call',
          result: 'orphan output',
        },
        {
          id: 'n9',
          parentId: 'n8',
          kind: 'compact',
          compactSummary: 'Compacted earlier turns',
          compactCoversCount: 4,
        },
      ],
    };

    const { nodes, losses } = normalizeGraph(graph);
    expect(losses).toEqual([]);

    // Paired result nodes n4 and n6 are absorbed into their calls; unpaired n8 remains
    expect(nodes.map((n) => n.id)).toEqual(['n1', 'n2', 'n3', 'n5', 'n7', 'n8', 'n9']);
    expect(nodes.map((n) => n.anchorId)).toEqual([
      '#item-1',
      '#item-2',
      '#call-1',
      '#call-2',
      '#call-3',
      '#item-3',
      '#compact-1',
    ]);

    const [u, a, c1, c2, c3, orphan, compact] = nodes;
    expect(u.images).toEqual([img]);
    expect(a.thinking).toBe('Need to inspect tests');

    expect(c1.tool).toBe('shell');
    expect(c1.status).toBe('ok');
    expect(c1.result).toBe('1 passed');

    expect(c2.tool).toBe('read');
    expect(c2.status).toBe('error');
    expect(c2.result).toBe('ENOENT');

    expect(c3.tool).toBe('edit');
    expect(c3.status).toBe('pending');
    expect(c3.result).toBeUndefined();

    expect(orphan.kind).toBe('result');
    expect(orphan.result).toBe('orphan output');
    expect(compact.kind).toBe('compact');

    // Removing paired result nodes n4 and n6 must preserve parentId connectivity
    expect(c2.parentId).toBe('n3');
    expect(c3.parentId).toBe('n5');
  });

  it('routes harness noise and unknown rawType/kind to notice without throwing', () => {
    const graph: RawSessionGraph = {
      meta: makeMeta(),
      nodes: [
        { id: 'n1', kind: 'user', text: '<system-reminder>Do not leak</system-reminder>' },
        { id: 'n2', kind: 'user', text: '<command-name>/clear</command-name>' },
        { id: 'n3', kind: 'user', text: '<environment_context>win32</environment_context>' },
        { id: 'n4', kind: 'user', text: 'Caveat: local command output' },
        {
          id: 'n5',
          kind: 'weird_unknown_kind' as unknown as RawNode['kind'],
          rawType: 'future_event_v9',
          text: 'mystery payload',
        },
        { id: 'n6', kind: 'user', text: 'Actual user question' },
      ],
    };

    const { nodes } = normalizeGraph(graph);
    expect(nodes.slice(0, 5).every((n) => n.kind === 'notice')).toBe(true);
    expect(nodes[5].kind).toBe('user');
    expect(nodes[5].text).toBe('Actual user question');
  });
});

describe('selectMainChain', () => {
  it('selects latest leaf by timestamp and moves discarded branch into abandonedBranches with forkPointId', () => {
    const nodes: Item[] = [
      { id: 'r1', kind: 'user', anchorId: '#item-1', time: '2026-12-07T01:00:00Z', text: 'start' },
      {
        id: 'a1',
        parentId: 'r1',
        kind: 'assistant',
        anchorId: '#item-2',
        time: '2026-12-07T01:01:00Z',
        text: 'fork point',
      },
      // Older abandoned branch
      {
        id: 'b1',
        parentId: 'a1',
        kind: 'user',
        anchorId: '#item-3',
        time: '2026-12-07T01:02:00Z',
        text: 'old attempt',
      },
      {
        id: 'b2',
        parentId: 'b1',
        kind: 'assistant',
        anchorId: '#item-4',
        time: '2026-12-07T01:03:00Z',
        text: 'old reply',
      },
      // Newer winning branch
      {
        id: 'm1',
        parentId: 'a1',
        kind: 'user',
        anchorId: '#item-5',
        time: '2026-12-07T01:05:00Z',
        text: 'rewound attempt',
      },
      {
        id: 'm2',
        parentId: 'm1',
        kind: 'assistant',
        anchorId: '#item-6',
        time: '2026-12-07T01:06:00Z',
        text: 'new reply',
      },
    ];

    const res = selectMainChain(nodes);
    expect(res.losses).toEqual([]);
    expect(res.leaves).toEqual(['b2', 'm2']);
    expect(res.chosenLeafId).toBe('m2');
    expect(res.mainChain.map((n) => n.id)).toEqual(['r1', 'a1', 'm1', 'm2']);
    expect(res.abandonedBranches).toHaveLength(1);
    expect(res.abandonedBranches[0]).toMatchObject({
      leafId: 'b2',
      forkPointId: 'a1',
      messageCount: 2,
    });
    expect(res.abandonedBranches[0].items.map((n) => n.id)).toEqual(['b1', 'b2']);
  });

  it('respects preferredLeafId and breaks ties by last in input order when timestamps are missing', () => {
    const nodes: Item[] = [
      { id: 'r1', kind: 'user', anchorId: '#item-1', text: 'root' },
      { id: 'l1', parentId: 'r1', kind: 'assistant', anchorId: '#item-2', text: 'first leaf' },
      { id: 'l2', parentId: 'r1', kind: 'assistant', anchorId: '#item-3', text: 'second leaf' },
    ];

    const defaultRes = selectMainChain(nodes);
    expect(defaultRes.chosenLeafId).toBe('l2');

    const preferredRes = selectMainChain(nodes, 'l1');
    expect(preferredRes.chosenLeafId).toBe('l1');
    expect(preferredRes.mainChain.map((n) => n.id)).toEqual(['r1', 'l1']);
    expect(preferredRes.abandonedBranches[0].items.map((n) => n.id)).toEqual(['l2']);
  });

  it('links flat nodes sequentially when parentId is absent', () => {
    const nodes: Item[] = [
      { id: 'n1', kind: 'user', anchorId: '#item-1', text: 'one' },
      { id: 'n2', kind: 'assistant', anchorId: '#item-2', text: 'two' },
      { id: 'n3', kind: 'user', anchorId: '#item-3', text: 'three' },
    ];

    const res = selectMainChain(nodes);
    expect(res.leaves).toEqual(['n3']);
    expect(res.chosenLeafId).toBe('n3');
    expect(res.mainChain.map((n) => n.id)).toEqual(['n1', 'n2', 'n3']);
    expect(res.abandonedBranches).toEqual([]);
  });

  it('breaks cyclic parent pointers cleanly and emits CYCLE_DETECTED loss', () => {
    const nodes: Item[] = [
      { id: 'n1', parentId: 'n2', kind: 'user', anchorId: '#item-1', text: 'one' },
      { id: 'n2', parentId: 'n1', kind: 'assistant', anchorId: '#item-2', text: 'two' },
      { id: 'n3', parentId: 'n2', kind: 'user', anchorId: '#item-3', text: 'three' },
    ];

    const res = selectMainChain(nodes);
    expect(res.chosenLeafId).toBe('n3');
    expect(res.mainChain.map((n) => n.id)).toEqual(['n1', 'n2', 'n3']);
    expect(res.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'select', code: 'CYCLE_DETECTED' }),
      ]),
    );
  });

  it('handles a pure cycle with no external leaves without infinite looping', () => {
    const nodes: Item[] = [
      { id: 'n1', parentId: 'n2', kind: 'user', anchorId: '#item-1', text: 'one' },
      { id: 'n2', parentId: 'n1', kind: 'assistant', anchorId: '#item-2', text: 'two' },
    ];

    const res = selectMainChain(nodes);
    expect(res.chosenLeafId).toBe('n2');
    expect(res.mainChain.map((n) => n.id)).toEqual(['n1', 'n2']);
    expect(res.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'select', code: 'CYCLE_DETECTED' }),
      ]),
    );
  });
});

describe('mergeSession', () => {
  it('splits multi-compaction history recursively (Russian-doll nesting) while keeping only latest compact marker in mainChain', () => {
    const graph: RawSessionGraph = {
      meta: makeMeta('sess-compact'),
      nodes: [
        { id: 'u1', kind: 'user', text: 'turn 0 user' },
        { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'turn 0 assistant' },
        {
          id: 'c1',
          parentId: 'a1',
          kind: 'compact',
          time: '2026-12-07T02:00:00Z',
          compactSummary: 'Summarized level 1',
        },
        { id: 'u2', parentId: 'c1', kind: 'user', text: 'turn 1 user' },
        { id: 'a2', parentId: 'u2', kind: 'assistant', text: 'turn 1 assistant' },
        {
          id: 'c2',
          parentId: 'a2',
          kind: 'compact',
          time: '2026-12-07T02:05:00Z',
          compactSummary: 'Summarized level 2',
        },
        { id: 'u3', parentId: 'c2', kind: 'user', text: 'turn 2 user' },
        { id: 'a3', parentId: 'u3', kind: 'assistant', text: 'turn 2 assistant' },
        {
          id: 'c3',
          parentId: 'a3',
          kind: 'compact',
          time: '2026-12-07T02:10:00Z',
          compactSummary: 'Summarized level 3',
        },
        { id: 'u4', parentId: 'c3', kind: 'user', text: 'active user' },
        { id: 'a4', parentId: 'u4', kind: 'assistant', text: 'active reply' },
      ],
    };

    const session = mergeSession(graph);
    expect(session.preCompactionHistory).toHaveLength(3);
    expect(session.preCompactionHistory[0]).toMatchObject({
      index: 1,
      anchorId: '#compact-1',
      summary: 'Summarized level 1',
    });
    expect(session.preCompactionHistory[0].items.map((i) => i.id)).toEqual(['u1', 'a1']);

    expect(session.preCompactionHistory[1]).toMatchObject({
      index: 2,
      anchorId: '#compact-2',
      summary: 'Summarized level 2',
    });
    expect(session.preCompactionHistory[1].items[0].id).toBe('c1');
    expect(session.preCompactionHistory[1].items.map((i) => i.id)).toEqual(['c1', 'u2', 'a2']);

    expect(session.preCompactionHistory[2]).toMatchObject({
      index: 3,
      anchorId: '#compact-3',
      summary: 'Summarized level 3',
    });
    expect(session.preCompactionHistory[2].items[0].id).toBe('c2');
    expect(session.preCompactionHistory[2].items.map((i) => i.id)).toEqual(['c2', 'u3', 'a3']);

    expect(session.mainChain.map((i) => i.id)).toEqual(['c3', 'u4', 'a4']);
    expect(session.mainChain[0].kind).toBe('compact');
  });

  it('retains unshadowed tail items in mainChain when compactShadowUntilId is set (including absorbed call results)', () => {
    const graph: RawSessionGraph = {
      meta: makeMeta('sess-shadow-tail'),
      nodes: [
        { id: 'sys-1', kind: 'notice', text: '[系统提示词 · system]\nSystem prompt' },
        { id: 'u1', parentId: 'sys-1', kind: 'user', text: 'old prompt' },
        { id: 'call-1', parentId: 'u1', kind: 'call', toolRaw: 'Read', input: 'a.ts', callId: 'c-1' },
        { id: 'res-1', parentId: 'call-1', kind: 'result', callId: 'c-1', result: 'file content' },
        { id: 'u2', parentId: 'res-1', kind: 'user', text: 'retained user turn' },
        { id: 'a2', parentId: 'u2', kind: 'assistant', text: 'retained assistant turn' },
        {
          id: 'cmp-1',
          parentId: 'a2',
          kind: 'compact',
          time: '2026-12-07T02:15:00Z',
          compactSummary: 'Compacted u1 and call-1',
          compactShadowUntilId: 'res-1',
        } as RawNode,
        { id: 'u3', parentId: 'cmp-1', kind: 'user', text: 'new prompt after compaction' },
      ],
    };

    const session = mergeSession(graph);
    expect(session.preCompactionHistory).toHaveLength(1);
    expect(session.preCompactionHistory[0].items.map((i) => i.id)).toEqual(['u1', 'call-1']);
    expect(session.mainChain.map((i) => i.id)).toEqual(['sys-1', 'cmp-1', 'u2', 'a2', 'u3']);
  });

  it('preserves leading [系统提示词 ...] notice at the top of mainChain across compaction while moving pre-compaction turns into preCompactionHistory', () => {
    const graph: RawSessionGraph = {
      meta: makeMeta('sess-sys-compact'),
      nodes: [
        {
          id: 'sys-1',
          kind: 'notice',
          text: '[系统提示词 · base_instructions]\nYou are a helpful engineering agent.',
        },
        {
          id: 'sys-2',
          parentId: 'sys-1',
          kind: 'notice',
          text: '  [系统提示词 · developer]\nFollow repository rules.',
        },
        { id: 'u1', parentId: 'sys-2', kind: 'user', text: 'turn 1' },
        { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'reply 1' },
        {
          id: 'mid-sys',
          parentId: 'a1',
          kind: 'notice',
          text: '[系统提示词 · injected]\nMid-turn system message',
        },
        {
          id: 'c1',
          parentId: 'mid-sys',
          kind: 'compact',
          time: '2026-12-07T02:00:00Z',
          compactSummary: 'Compacted turn 1',
        },
        { id: 'u2', parentId: 'c1', kind: 'user', text: 'turn 2' },
        { id: 'a2', parentId: 'u2', kind: 'assistant', text: 'reply 2' },
      ],
    };

    const session = mergeSession(graph);
    expect(session.mainChain.map((i) => i.id)).toEqual(['sys-1', 'sys-2', 'c1', 'u2', 'a2']);
    expect(session.preCompactionHistory).toHaveLength(1);
    expect(session.preCompactionHistory[0].items.map((i) => i.id)).toEqual(['u1', 'a1', 'mid-sys']);
  });

  it('classifies subagent status (done, pending, aborted), recurses into sub-subagents, and guards against cycles/errors', () => {
    const nowMs = 1_700_000_000_000;

    const nestedGrandchild: RawSessionGraph = {
      meta: makeMeta('sub-grandchild'),
      nodes: [
        { id: 'gc1', kind: 'user', text: 'deep task' },
        { id: 'gc2', parentId: 'gc1', kind: 'assistant', text: 'deep done' },
      ],
    };

    const doneSub: RawSessionGraph = {
      meta: makeMeta('sub-done'),
      nodes: [
        { id: 'd1', kind: 'user', text: 'research' },
        { id: 'd2', parentId: 'd1', kind: 'assistant', text: 'completed findings' },
      ],
      subagents: [
        {
          id: 'grandchild',
          role: 'inspector',
          mtimeMs: nowMs - 600_000,
          graph: nestedGrandchild,
        },
      ],
    };

    const pendingSub: RawSessionGraph = {
      meta: makeMeta('sub-pending'),
      nodes: [
        { id: 'p1', kind: 'user', text: 'run build' },
        { id: 'p2', parentId: 'p1', kind: 'call', toolRaw: 'Bash', callId: 'call-p', shell: 'pnpm build' },
      ],
    };

    const abortedNoReplySub: RawSessionGraph = {
      meta: makeMeta('sub-aborted'),
      nodes: [
        { id: 'ab1', kind: 'user', text: 'started' },
        { id: 'ab2', parentId: 'ab1', kind: 'assistant', text: '' },
      ],
    };

    const cyclicChild: RawSessionGraph = {
      meta: makeMeta('sub-cyclic'),
      nodes: [{ id: 'cy1', kind: 'user', text: 'hi' }],
      subagents: [
        {
          id: 'back-to-root',
          graph: {
            meta: makeMeta('root-sess'),
            nodes: [{ id: 'r', kind: 'user', text: 'loop' }],
          },
        },
      ],
    };

    const rootGraph: RawSessionGraph = {
      meta: makeMeta('root-sess'),
      nodes: [
        { id: 'm1', kind: 'user', text: 'delegate work' },
        { id: 'm2', parentId: 'm1', kind: 'assistant', text: 'delegated' },
      ],
      subagents: [
        { id: 'sub-1', role: 'researcher', task: 'check docs', mtimeMs: nowMs - 900_000, graph: doneSub },
        { id: 'sub-2', role: 'builder', task: 'build pkg', mtimeMs: nowMs - 60_000, graph: pendingSub },
        { id: 'sub-3', role: 'stale', task: 'stale run', mtimeMs: nowMs - 10 * 60_000, graph: abortedNoReplySub },
        { id: 'sub-4', role: 'looper', graph: cyclicChild },
        { id: 'sub-5', role: 'broken', parseError: 'corrupt jsonl' },
      ],
    };

    const session = mergeSession(rootGraph, { nowMs });

    expect(session.subagents.map((s) => [s.id, s.status])).toEqual([
      ['sub-1', 'done'],
      ['sub-2', 'pending'],
      ['sub-3', 'aborted'],
      ['sub-4', 'aborted'],
    ]);

    // Recursive nested sub-subagent preserved
    expect(session.subagents[0].session.subagents).toHaveLength(1);
    expect(session.subagents[0].session.subagents[0]).toMatchObject({
      id: 'grandchild',
      status: 'done',
    });

    // Unreadable subagent recorded in root losses
    expect(session.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'merge', code: 'SUBAGENT_UNREADABLE' }),
      ]),
    );

    // Cyclic subagent recorded in sub-4's losses
    expect(session.subagents[3].session.losses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ stage: 'merge', code: 'SUBAGENT_CYCLE' }),
      ]),
    );
  });

  it('does not forward preferredLeafId into subagents when node IDs collide', () => {
    const rootGraph: RawSessionGraph = {
      meta: makeMeta('root-collide'),
      nodes: [
        { id: 'n1', kind: 'user', time: '2026-12-07T01:00:00Z', text: 'root step 1' },
        { id: 'n2', parentId: 'n1', kind: 'assistant', time: '2026-12-07T01:01:00Z', text: 'root step 2' },
      ],
      subagents: [
        {
          id: 'sub-collide',
          graph: {
            meta: makeMeta('sub-collide'),
            nodes: [
              { id: 'n1', kind: 'user', time: '2026-12-07T01:00:00Z', text: 'sub prompt' },
              { id: 'n2', parentId: 'n1', kind: 'assistant', time: '2026-12-07T01:02:00Z', text: 'sub final reply' },
            ],
          },
        },
      ],
    };

    const session = mergeSession(rootGraph, { preferredLeafId: 'n1' });

    expect(session.tree.chosenLeafId).toBe('n1');
    expect(session.mainChain.map((n) => n.id)).toEqual(['n1']);
    expect(session.subagents[0].session.tree.chosenLeafId).toBe('n2');
    expect(session.subagents[0].session.mainChain.map((n) => n.id)).toEqual(['n1', 'n2']);
    expect(session.subagents[0].status).toBe('done');
  });

  it('cross-links parent call items (including pre-compaction calls) with subagents bidirectionally', () => {
    const graph: RawSessionGraph = {
      meta: makeMeta('root-link'),
      nodes: [
        { id: 'u1', kind: 'user', text: 'Run early subagent' },
        {
          id: 'c1',
          parentId: 'u1',
          kind: 'call',
          toolRaw: 'invoke_subagent',
          callId: 'call-early-1',
          subagentId: 'sub-early',
          result: '{"conversationId":"sub-early"}',
        } as RawSessionGraph['nodes'][number],
        {
          id: 'cmp1',
          parentId: 'c1',
          kind: 'compact',
          compactSummary: 'Compacted early turn',
        },
        { id: 'u2', parentId: 'cmp1', kind: 'user', text: 'Run main-chain subagent' },
        {
          id: 'c2',
          parentId: 'u2',
          kind: 'call',
          toolRaw: 'spawn_agent',
          callId: 'call-late-2',
          result: 'spawned',
        },
      ],
      subagents: [
        {
          id: 'sub-early',
          role: 'auditor',
          graph: {
            meta: makeMeta('sub-early'),
            nodes: [
              { id: 'se1', kind: 'user', text: 'Audit early' },
              { id: 'se2', parentId: 'se1', kind: 'assistant', text: 'Early audit done' },
            ],
          },
        },
        {
          id: 'sub-late',
          role: 'builder',
          spawnCallId: 'call-late-2',
          graph: {
            meta: makeMeta('sub-late'),
            nodes: [
              { id: 'sl1', kind: 'user', text: 'Build late' },
              { id: 'sl2', parentId: 'sl1', kind: 'assistant', text: 'Late build done' },
            ],
          },
        } as NonNullable<RawSessionGraph['subagents']>[number],
      ],
    };

    const merged = mergeSession(graph);
    const earlyCall = merged.preCompactionHistory[0]?.items.find((i) => i.id === 'c1');
    const lateCall = merged.mainChain.find((i) => i.id === 'c2');
    const earlySub = merged.subagents.find((s) => s.id === 'sub-early');
    const lateSub = merged.subagents.find((s) => s.id === 'sub-late');

    expect(earlyCall?.subagentId).toBe('sub-early');
    expect(earlySub).toMatchObject({
      id: 'sub-early',
      spawnCallId: 'call-early-1',
      spawnAnchorId: '#call-1',
    });

    expect(lateCall?.subagentId).toBe('sub-late');
    expect(lateSub).toMatchObject({
      id: 'sub-late',
      spawnCallId: 'call-late-2',
      spawnAnchorId: '#call-2',
    });
  });

  it('propagates subagentIds in normalizeGraph and bidirectionally links a multi-subagent call to all spawned subagents', () => {
    const graph: RawSessionGraph = {
      meta: makeMeta('root-multi-sub'),
      nodes: [
        { id: 'u1', kind: 'user', text: 'Spawn two parallel workers' },
        {
          id: 'c1',
          parentId: 'u1',
          kind: 'call',
          toolRaw: 'exec',
          input: 'Promise.all([spawn_agent(...), spawn_agent(...)])',
          callId: 'call-exec-1',
          subagentId: 'sub-a',
          subagentIds: ['sub-a', 'sub-b', 'sub-a'],
          result: '{"ok":true}',
        } as RawNode,
        {
          id: 'c2',
          parentId: 'c1',
          kind: 'call',
          toolRaw: 'exec',
          input: 'spawn_agent via spawnCallId only',
          callId: 'call-exec-2',
          result: '{"ok":true}',
        },
      ],
      subagents: [
        {
          id: 'sub-a',
          role: 'alpha',
          graph: {
            meta: makeMeta('sub-a'),
            nodes: [
              { id: 'sa1', kind: 'user', text: 'Work A' },
              { id: 'sa2', parentId: 'sa1', kind: 'assistant', text: 'Done A' },
            ],
          },
        },
        {
          id: 'sub-b',
          role: 'beta',
          graph: {
            meta: makeMeta('sub-b'),
            nodes: [
              { id: 'sb1', kind: 'user', text: 'Work B' },
              { id: 'sb2', parentId: 'sb1', kind: 'assistant', text: 'Done B' },
            ],
          },
        },
        {
          id: 'sub-c',
          role: 'gamma',
          spawnCallId: 'call-exec-2',
          graph: {
            meta: makeMeta('sub-c'),
            nodes: [
              { id: 'sc1', kind: 'user', text: 'Work C' },
              { id: 'sc2', parentId: 'sc1', kind: 'assistant', text: 'Done C' },
            ],
          },
        },
        {
          id: 'sub-d',
          role: 'delta',
          spawnCallId: 'call-exec-2',
          graph: {
            meta: makeMeta('sub-d'),
            nodes: [
              { id: 'sd1', kind: 'user', text: 'Work D' },
              { id: 'sd2', parentId: 'sd1', kind: 'assistant', text: 'Done D' },
            ],
          },
        },
      ],
    };

    const normalized = normalizeGraph(graph);
    const normC1 = normalized.nodes.find((n) => n.id === 'c1');
    expect((normC1 as Item & { subagentIds?: string[] })?.subagentIds).toEqual([
      'sub-a',
      'sub-b',
      'sub-a',
    ]);

    const merged = mergeSession(graph);
    const call1 = merged.mainChain.find((i) => i.id === 'c1');
    const call2 = merged.mainChain.find((i) => i.id === 'c2');
    const subA = merged.subagents.find((s) => s.id === 'sub-a');
    const subB = merged.subagents.find((s) => s.id === 'sub-b');
    const subC = merged.subagents.find((s) => s.id === 'sub-c');
    const subD = merged.subagents.find((s) => s.id === 'sub-d');

    expect(subA).toMatchObject({ spawnCallId: 'call-exec-1', spawnAnchorId: '#call-1' });
    expect(subB).toMatchObject({ spawnCallId: 'call-exec-1', spawnAnchorId: '#call-1' });
    expect((call1 as (Item & { subagentIds?: string[] }) | undefined)?.subagentId).toBe('sub-a');

    expect((call2 as (Item & { subagentIds?: string[] }) | undefined)?.subagentId).toBe('sub-c');
    expect((call2 as (Item & { subagentIds?: string[] }) | undefined)?.subagentIds).toEqual([
      'sub-c',
      'sub-d',
    ]);
    expect(subC).toMatchObject({ spawnCallId: 'call-exec-2', spawnAnchorId: '#call-2' });
    expect(subD).toMatchObject({ spawnCallId: 'call-exec-2', spawnAnchorId: '#call-2' });
  });

  it('reclassifies mid-session unpaired calls as interrupted while keeping trailing unpaired calls pending', () => {
    const graph: RawSessionGraph = {
      meta: makeMeta('sess-interrupted-mid'),
      nodes: [
        { id: 'u1', kind: 'user', text: 'start' },
        { id: 'c1', parentId: 'u1', kind: 'call', toolRaw: 'Bash', shell: 'sleep 5', callId: 'call-1' },
        { id: 'a1', parentId: 'c1', kind: 'assistant', text: 'Recovered and moving on.' },
        { id: 'c2', parentId: 'a1', kind: 'call', toolRaw: 'Read', input: 'a.ts', callId: 'call-2' },
        { id: 'cmp1', parentId: 'c2', kind: 'compact', compactSummary: 'Compacted turn 1' },
        { id: 'c3', parentId: 'cmp1', kind: 'call', toolRaw: 'Read', input: 'b.ts', callId: 'call-3' },
        { id: 'u2', parentId: 'c3', kind: 'user', text: 'new prompt' },
        { id: 'c4', parentId: 'u2', kind: 'call', toolRaw: 'Bash', shell: 'echo 1', callId: 'call-4' },
        { id: 'c5', parentId: 'c4', kind: 'call', toolRaw: 'Bash', shell: 'echo 2', callId: 'call-5', result: '2' },
        // Abandoned branch with an interrupted call followed by a user node
        { id: 'b1', parentId: 'u2', kind: 'call', toolRaw: 'Read', input: 'branch.ts', callId: 'call-b1' },
        { id: 'b2', parentId: 'b1', kind: 'user', text: 'abandoned follow-up' },
        // Active tail: empty-text thinking + notice + two trailing unpaired calls
        { id: 'c6', parentId: 'c5', kind: 'call', toolRaw: 'Edit', input: 'x.ts', callId: 'call-6' },
        { id: 'a2', parentId: 'c6', kind: 'assistant', text: '', thinking: 'thinking only' },
        { id: 'n1', parentId: 'a2', kind: 'notice', text: 'harness ping' },
        { id: 'c7', parentId: 'n1', kind: 'call', toolRaw: 'Bash', shell: 'pnpm test', callId: 'call-7' },
      ],
    };

    const merged = mergeSession(graph, { preferredLeafId: 'c7' });
    const preById = new Map(
      (merged.preCompactionHistory[0]?.items ?? []).map((i) => [i.id, i]),
    );
    expect(preById.get('c1')?.status).toBe('interrupted');
    expect(preById.get('c2')?.status).toBe('interrupted');

    const byId = new Map(merged.mainChain.map((i) => [i.id, i]));
    expect(byId.get('c3')?.status).toBe('interrupted');
    expect(byId.get('c4')?.status).toBe('interrupted');
    expect(byId.get('c5')?.status).toBe('ok');
    expect(byId.get('c6')?.status).toBe('pending');
    expect(byId.get('c7')?.status).toBe('pending');

    const branchCall = merged.abandonedBranches[0]?.items.find((i) => i.id === 'b1');
    expect(branchCall?.status).toBe('interrupted');
  });

  it('preserves explicit RawNode.status = interrupted unless a matching result arrives', () => {
    const graph: RawSessionGraph = {
      meta: makeMeta('sess-explicit-interrupted'),
      nodes: [
        { id: 'u1', kind: 'user', text: 'run' },
        {
          id: 'c1',
          parentId: 'u1',
          kind: 'call',
          toolRaw: 'Bash',
          shell: 'cmd1',
          callId: 'call-1',
          status: 'interrupted',
        } as RawNode,
        {
          id: 'c2',
          parentId: 'c1',
          kind: 'call',
          toolRaw: 'Bash',
          shell: 'cmd2',
          callId: 'call-2',
          status: 'interrupted',
        } as RawNode,
        {
          id: 'r2',
          parentId: 'c2',
          kind: 'result',
          callId: 'call-2',
          result: 'completed after all',
        },
      ],
    };

    const { nodes } = normalizeGraph(graph);
    expect(nodes.find((n) => n.id === 'c1')?.status).toBe('interrupted');
    expect(nodes.find((n) => n.id === 'c2')?.status).toBe('ok');
  });

  it('classifies a subagent with a mid-session interrupted call that later recovered and ended with an assistant reply as done', () => {
    const nowMs = 1_700_000_000_000;
    const graph: RawSessionGraph = {
      meta: makeMeta('root-sub-recovered'),
      nodes: [
        { id: 'm1', kind: 'user', text: 'delegate' },
        { id: 'm2', parentId: 'm1', kind: 'assistant', text: 'done' },
      ],
      subagents: [
        {
          id: 'sub-recovered',
          role: 'worker',
          mtimeMs: nowMs - 10 * 60_000,
          graph: {
            meta: makeMeta('sub-recovered'),
            nodes: [
              { id: 'su1', kind: 'user', text: 'investigate' },
              { id: 'sc1', parentId: 'su1', kind: 'call', toolRaw: 'Bash', shell: 'cmd', callId: 'sub-c1' },
              { id: 'sa1', parentId: 'sc1', kind: 'assistant', text: 'Recovered and finished cleanly.' },
            ],
          },
        },
      ],
    };

    const merged = mergeSession(graph, { nowMs });
    expect(merged.subagents[0]?.status).toBe('done');
    expect(merged.subagents[0]?.session.mainChain.find((i) => i.id === 'sc1')?.status).toBe(
      'interrupted',
    );
  });
});
