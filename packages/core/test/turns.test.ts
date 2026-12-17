import { describe, expect, it } from 'vitest';
import {
  extractExportDirHints,
  extractSessionTurns,
  formatHandoffStamp,
  generateHandoffId,
  mergeSession,
  parseHandoffStamps,
  stripHandoffStamps,
  type RawSessionGraph,
} from '@agent-handoff/core';

describe('handoff stamps', () => {
  it('generates valid hf_YYYYMMDD_<8hex> IDs', () => {
    const id = generateHandoffId(new Date('2026-12-17T08:30:00Z'));
    expect(id).toMatch(/^hf_20261217_[0-9a-f]{8}$/);
  });

  it('formats, parses, and strips self-describing and minimal handoff stamps', () => {
    const full = formatHandoffStamp({
      handoffId: 'hf_20261217_a1b2c3d4',
      sourceAgent: 'codex',
      sourceSessionId: 'sess:alpha-1',
      startTurn: 2,
      endTurn: 5,
      parentHandoffId: 'hf_20261216_00112233',
    });
    expect(full).toBe(
      '[agent-handoff:hf_20261217_a1b2c3d4|src=codex:sess:alpha-1|turns=2..5|parent=hf_20261216_00112233]',
    );

    const text = [
      'Please continue from previous work.',
      full,
      'Also note [agent-handoff:hf_20261215_deadbeef]',
    ].join('\n');

    const parsed = parseHandoffStamps(text);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      handoffId: 'hf_20261217_a1b2c3d4',
      sourceAgent: 'codex',
      sourceSessionId: 'sess:alpha-1',
      turns: { start: 2, end: 5 },
      parentHandoffId: 'hf_20261216_00112233',
      raw: full,
    });
    expect(parsed[1]).toEqual({
      handoffId: 'hf_20261215_deadbeef',
      raw: '[agent-handoff:hf_20261215_deadbeef]',
    });

    const stripped = stripHandoffStamps(text);
    expect(stripped).not.toContain('agent-handoff:');
    expect(stripped).toContain('Please continue from previous work.');
    expect(stripped).toContain('Also note');
  });

  it('extracts deduplicated local export directory hints from main.md paths', () => {
    const text = [
      '- 主会话入口：C:\\Users\\alice\\.agent-handoff\\exports\\codex-proj-123\\main.md',
      'Also check `/home/alice/.agent-handoff/exports/claude-proj-456/main.md`.',
      'Duplicate: "C:\\Users\\alice\\.agent-handoff\\exports\\codex-proj-123\\main.md"',
      'Link: [main.md](D:/work/exports/dsh-app-1/main.md)',
    ].join('\n');

    const hints = extractExportDirHints(text);
    expect(hints).toEqual([
      'C:\\Users\\alice\\.agent-handoff\\exports\\codex-proj-123',
      '/home/alice/.agent-handoff/exports/claude-proj-456',
      'D:/work/exports/dsh-app-1',
    ]);
  });
});

describe('extractSessionTurns', () => {
  it('flattens preCompactionHistory + mainChain, deduplicates overlapping segments, and computes normalized hashes', () => {
    const session = mergeSession({
      meta: {
        agent: 'codex',
        sessionId: 'turn-test-1',
        cwd: '/workspace/app',
        sourcePath: '/tmp/turn-test-1.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        { id: 'sys-0', kind: 'notice', text: '[系统提示词 · base]\nFollow repo rules.' },
        { id: 'u1', parentId: 'sys-0', kind: 'user', text: 'First pre-compaction request' },
        { id: 'a1', parentId: 'u1', kind: 'assistant', text: 'Pre-compaction answer.' },
        {
          id: 'cmp-1',
          parentId: 'a1',
          kind: 'compact',
          compactSummary: 'Compacted turn 1.',
          compactCoversCount: 2,
        },
        {
          id: 'u2',
          parentId: 'cmp-1',
          kind: 'user',
          text: '\u001b[32m  Implement   Feature X  \u001b[0m\n[agent-handoff:hf_20261217_aabbccdd|src=claude:c1|turns=1..3]\n/tmp/exp-1/main.md',
        },
        { id: 'a2-mid', parentId: 'u2', kind: 'assistant', text: 'Working on it...' },
        {
          id: 'c2',
          parentId: 'a2-mid',
          kind: 'call',
          toolRaw: 'Bash',
          shell: 'pnpm test',
          callId: 'call-2',
          result: 'ok',
        },
        { id: 'a2-final', parentId: 'c2', kind: 'assistant', text: 'Implemented Feature X cleanly.' },
        { id: 'n2-tail', parentId: 'a2-final', kind: 'notice', text: '[上下文注入 · tail]\nIgnored tail notice' },
      ],
    });

    // Simulate overlapping item id inside a second preCompactionHistory segment
    session.preCompactionHistory.push({
      index: 2,
      anchorId: 'compact-2',
      summary: 'Nested duplicate',
      items: [
        ...session.preCompactionHistory[0].items,
        { id: 'cmp-nested', kind: 'compact', anchorId: 'compact-nested', text: 'nested' },
      ],
    });

    const turns = extractSessionTurns(session);
    expect(turns).toHaveLength(2);

    expect(turns[0].turnIndex).toBe(1);
    expect(turns[0].inMainChain).toBe(false);
    expect(turns[0].mainChainStartIndex).toBeUndefined();
    expect(turns[0].userPreview).toBe('First pre-compaction request');

    expect(turns[1].turnIndex).toBe(2);
    expect(turns[1].inMainChain).toBe(true);
    expect(turns[1].mainChainStartIndex).toBe(2); // [sys-0, cmp-1, u2, ...]
    expect(turns[1].mainChainEndIndex).toBe(session.mainChain.length);
    expect(turns[1].stamps).toHaveLength(1);
    expect(turns[1].stamps[0].handoffId).toBe('hf_20261217_aabbccdd');
    expect(turns[1].exportDirHints).toEqual(['/tmp/exp-1']);
    expect(turns[1].userPreview).not.toContain('\u001b');
    expect(turns[1].userPreview).not.toContain('agent-handoff:');
    expect(turns[1].userPreview.length).toBeLessThanOrEqual(80);
  });

  it('keeps dialogHash stable across conversation / clean / standard projections when tool calls and intermediate narration differ', () => {
    const baseGraph: RawSessionGraph = {
      meta: {
        agent: 'codex',
        sessionId: 'hash-stability',
        cwd: '/workspace/app',
        sourcePath: '/tmp/hash.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [
        { id: 'u1', kind: 'user', text: 'Fix the bug in parser.ts' },
        { id: 'a1-mid', parentId: 'u1', kind: 'assistant', text: 'Let me inspect parser.ts.' },
        {
          id: 'c1',
          parentId: 'a1-mid',
          kind: 'call',
          toolRaw: 'Read',
          input: 'src/parser.ts',
          callId: 'c1',
          result: 'file contents',
        },
        { id: 'n1', parentId: 'c1', kind: 'notice', text: '[上下文注入 · hint]\nReminder' },
        { id: 'a1-final', parentId: 'n1', kind: 'assistant', text: 'Fixed the off-by-one bug in parser.ts.' },
      ],
    };

    const standardSession = mergeSession(baseGraph);
    const conversationSession = mergeSession({
      ...baseGraph,
      meta: { ...baseGraph.meta, agent: 'claude', sessionId: 'conv-copy' },
      nodes: [
        {
          id: 'u1',
          kind: 'user',
          text: 'Fix the bug in parser.ts\n[agent-handoff:hf_20261217_11223344|src=codex:s0|turns=1..1]',
        },
        { id: 'a1-final', parentId: 'u1', kind: 'assistant', text: 'Fixed the off-by-one bug in parser.ts.' },
      ],
    });

    const stdTurns = extractSessionTurns(standardSession);
    const convTurns = extractSessionTurns(conversationSession);

    expect(stdTurns).toHaveLength(1);
    expect(convTurns).toHaveLength(1);
    expect(convTurns[0].userHash).toBe(stdTurns[0].userHash);
    expect(convTurns[0].dialogHash).toBe(stdTurns[0].dialogHash);
    expect(convTurns[0].execHash).not.toBe(stdTurns[0].execHash);
  });

  it('truncates long userPreview cleanly to <= 80 chars', () => {
    const longText = 'A'.repeat(150);
    const session = mergeSession({
      meta: {
        agent: 'dsh',
        sessionId: 'long-preview',
        cwd: '/tmp/app',
        sourcePath: '/tmp/long.jsonl',
        parserVersion: '1.0.0',
      },
      nodes: [{ id: 'u1', kind: 'user', text: longText }],
    });

    const turns = extractSessionTurns(session);
    expect(turns[0].userPreview.length).toBeLessThanOrEqual(80);
    expect(turns[0].userPreview.endsWith('…')).toBe(true);
  });
});
