// @vitest-environment happy-dom

import type { NormalizedSession, SessionSummary } from '@agent-handoff/core';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App';
import { ChatView } from '../src/components/ChatView';
import { SessionList } from '../src/components/SessionList';
import { ToolCard } from '../src/components/ToolCard';
import { TreeBar } from '../src/components/TreeBar';

function makeSessionSummaries(): SessionSummary[] {
  return [
    {
      id: 'sess-claude-1',
      agent: 'claude-code',
      title: 'Fix auth token middleware',
      cwd: '/workspace/app-alpha',
      updatedAt: '2026-12-07T08:00:00Z',
      sourcePath: '/tmp/claude-1.jsonl',
      hasCompaction: true,
      subagentCount: 2,
      pendingCallCount: 1,
      forkOf: 'sess-claude-0',
    },
    {
      id: 'sess-codex-2',
      agent: 'codex',
      title: 'Refactor database pool',
      cwd: '/workspace/db-service',
      updatedAt: '2026-12-07T07:30:00Z',
      sourcePath: '/tmp/codex-2.jsonl',
      hasCompaction: false,
      subagentCount: 0,
      pendingCallCount: 0,
    },
  ];
}

function makeRichNormalizedSession(): NormalizedSession {
  const nestedSubSubSession: NormalizedSession = {
    meta: {
      agent: 'claude-code',
      sessionId: 'sub-2',
      title: 'Nested sub-subagent',
      cwd: '/workspace/app-alpha',
      sourcePath: '/tmp/sub-2.jsonl',
      parserVersion: '1.0.0',
    },
    mainChain: [
      {
        id: 'ss-u1',
        kind: 'user',
        anchorId: 'user-1',
        time: '2026-12-07T08:02:00Z',
        text: 'Inspect nested leaf config',
      },
      {
        id: 'ss-a1',
        kind: 'assistant',
        anchorId: 'assistant-1',
        time: '2026-12-07T08:02:05Z',
        text: 'Nested sub-subagent found tsconfig issue.',
      },
    ],
    preCompactionHistory: [],
    abandonedBranches: [],
    subagents: [],
    tree: {
      leaves: ['ss-a1'],
      chosenLeafId: 'ss-a1',
      nodeCount: 2,
    },
    losses: [],
  };

  const sub1Session: NormalizedSession = {
    meta: {
      agent: 'claude-code',
      sessionId: 'sub-1',
      title: 'Subagent 01',
      cwd: '/workspace/app-alpha',
      sourcePath: '/tmp/sub-1.jsonl',
      parserVersion: '1.0.0',
    },
    mainChain: [
      {
        id: 's1-u1',
        kind: 'user',
        anchorId: 'user-1',
        time: '2026-12-07T08:01:00Z',
        text: 'Check auth middleware tests',
      },
      {
        id: 's1-a1',
        kind: 'assistant',
        anchorId: 'assistant-1',
        time: '2026-12-07T08:01:10Z',
        text: 'Subagent 01 delegated deeper inspection.',
      },
    ],
    preCompactionHistory: [],
    abandonedBranches: [],
    subagents: [
      {
        id: 'sub-2',
        role: 'deep-inspector',
        task: 'Inspect nested leaf config',
        status: 'done',
        session: nestedSubSubSession,
      },
    ],
    tree: {
      leaves: ['s1-a1'],
      chosenLeafId: 's1-a1',
      nodeCount: 2,
    },
    losses: [],
  };

  return {
    meta: {
      agent: 'claude-code',
      sessionId: 'sess-claude-1',
      title: 'Fix auth token middleware',
      cwd: '/workspace/app-alpha',
      gitBranch: 'feat/auth',
      sourcePath: '/tmp/claude-1.jsonl',
      startedAt: '2026-12-07T07:50:00Z',
      updatedAt: '2026-12-07T08:05:00Z',
      parserVersion: '1.0.0',
      forkOf: 'sess-claude-0',
    },
    mainChain: [
      {
        id: 'm1',
        kind: 'compact',
        anchorId: 'compact-1',
        time: '2026-12-07T07:55:00Z',
        text: 'Summary of earlier auth analysis',
        compactSummary: 'Analyzed JWT expiry handling before compaction.',
        compactCoversCount: 2,
      },
      {
        id: 'm2',
        kind: 'user',
        anchorId: 'user-1',
        time: '2026-12-07T07:56:00Z',
        text: 'Run the auth test suite and fix the failing assertion.',
      },
      {
        id: 'm3',
        kind: 'assistant',
        anchorId: 'assistant-1',
        time: '2026-12-07T07:56:15Z',
        text: 'I will execute vitest to reproduce the failure.',
        thinking: 'Checking whether clock skew affects JWT verification.',
      },
      {
        id: 'm4',
        kind: 'call',
        anchorId: 'call-1',
        time: '2026-12-07T07:56:20Z',
        text: '',
        tool: 'shell',
        toolRaw: 'Bash',
        shell: 'pnpm test auth.test.ts',
        input: JSON.stringify({ command: 'pnpm test auth.test.ts' }),
        status: 'ok',
        result: Array.from({ length: 20 }, (_, i) => `line ${i + 1}: test output detail`).join('\n') + '\nRAW_FINAL_LINE_MARKER',
      },
      {
        id: 'm5',
        kind: 'call',
        anchorId: 'call-2',
        time: '2026-12-07T07:57:00Z',
        text: '',
        tool: 'edit',
        toolRaw: 'Edit',
        input: JSON.stringify({ file: 'src/auth.ts' }),
        status: 'pending',
      },
    ],
    preCompactionHistory: [
      {
        index: 1,
        anchorId: 'compact-1',
        time: '2026-12-07T07:55:00Z',
        summary: 'Analyzed JWT expiry handling before compaction.',
        items: [
          {
            id: 'pre-1',
            kind: 'user',
            anchorId: 'pre-user-1',
            time: '2026-12-07T07:50:00Z',
            text: 'PRE_COMPACTION_ORIGINAL_USER_MESSAGE',
          },
          {
            id: 'pre-2',
            kind: 'assistant',
            anchorId: 'pre-assistant-1',
            time: '2026-12-07T07:51:00Z',
            text: 'PRE_COMPACTION_ORIGINAL_ASSISTANT_REPLY',
          },
        ],
      },
    ],
    abandonedBranches: [
      {
        id: 'branch-1',
        leafId: 'ab-leaf-99',
        forkPointId: 'm2',
        messageCount: 1,
        items: [
          {
            id: 'ab-1',
            kind: 'assistant',
            anchorId: 'ab-assistant-1',
            text: 'ABANDONED_BRANCH_ATTEMPT',
          },
        ],
      },
    ],
    subagents: [
      {
        id: 'sub-1',
        role: 'tester',
        task: 'Check auth middleware tests',
        status: 'done',
        session: sub1Session,
      },
    ],
    tree: {
      leaves: ['m5', 'ab-leaf-99'],
      chosenLeafId: 'm5',
      nodeCount: 8,
    },
    usage: {
      total: {
        input: 1200,
        output: 450,
        cacheRead: 300,
        cacheWrite: 0,
      },
      lastContextTokens: 1500,
    },
    losses: [],
  };
}

describe('packages/web UI', () => {
  beforeEach(() => {
    sessionStorage.clear();
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('SessionList filters sessions by agent, cwd, and query, and displays status badges', () => {
    const sessions = makeSessionSummaries();
    const onSelect = vi.fn();

    render(
      <SessionList
        sessions={sessions}
        agents={['claude-code', 'codex']}
        onSelect={onSelect}
      />,
    );

    // Initially renders both sessions and badges for the first session
    expect(screen.getByText('Fix auth token middleware')).toBeTruthy();
    expect(screen.getByText('Refactor database pool')).toBeTruthy();
    expect(screen.getByText(/⊘ 压缩/)).toBeTruthy();
    expect(screen.getByText(/◌ 2 子代理/)).toBeTruthy();
    expect(screen.getByText(/⚠ 1 未完成/)).toBeTruthy();
    expect(screen.getByText(/⑂ fork/)).toBeTruthy();

    // Filter by agent
    const agentSelect = screen.getByLabelText('Agent 筛选');
    fireEvent.change(agentSelect, { target: { value: 'codex' } });
    expect(screen.queryByText('Fix auth token middleware')).toBeNull();
    expect(screen.getByText('Refactor database pool')).toBeTruthy();

    // Reset agent, filter by cwd
    fireEvent.change(agentSelect, { target: { value: '' } });
    const cwdInput = screen.getByPlaceholderText(/按目录/);
    fireEvent.input(cwdInput, { target: { value: 'app-alpha' } });
    expect(screen.getByText('Fix auth token middleware')).toBeTruthy();
    expect(screen.queryByText('Refactor database pool')).toBeNull();

    // Clear cwd, filter by query
    fireEvent.input(cwdInput, { target: { value: '' } });
    const queryInput = screen.getByPlaceholderText(/搜索/);
    fireEvent.input(queryInput, { target: { value: 'database' } });
    expect(screen.queryByText('Fix auth token middleware')).toBeNull();
    expect(screen.getByText('Refactor database pool')).toBeTruthy();

    // Selecting a session triggers callback
    fireEvent.click(screen.getByText('Refactor database pool'));
    expect(onSelect).toHaveBeenCalledWith(sessions[1]);
  });

  it('SessionList puts sessions without projectName into 未分组 (not folder basename), sorts named projects first, and toggles collapse', () => {
    const groupedSessions: SessionSummary[] = [
      {
        id: 'old-proj-1',
        agent: 'codex',
        title: 'Old project session',
        cwd: '/workspace/older-proj',
        updatedAt: '2026-12-07T05:00:00Z',
        sourcePath: '/tmp/old.jsonl',
      },
      {
        id: 'win-1',
        agent: 'dsh',
        title: 'Older session in agent-handoff',
        cwd: 'C:\\Users\\alice\\agent-handoff\\',
        updatedAt: '2026-12-07T07:00:00Z',
        sourcePath: '/tmp/win1.jsonl',
      },
      {
        id: 'win-2',
        agent: 'claude-code',
        title: 'Newest session in agent-handoff',
        cwd: 'c:/Users/alice/agent-handoff',
        updatedAt: '2026-12-07T09:00:00Z',
        sourcePath: '/tmp/win2.jsonl',
      },
      {
        id: 'empty-cwd-1',
        agent: 'codex',
        title: 'Session without cwd',
        cwd: '',
        updatedAt: '2026-12-07T06:00:00Z',
        sourcePath: '/tmp/empty.jsonl',
      },
    ];

    const { container } = render(
      <SessionList sessions={groupedSessions} onSelect={vi.fn()} />,
    );

    const headers = Array.from(container.querySelectorAll('.project-group-header'));
    expect(headers.length).toBe(1);

    // All sessions without projectName are grouped into a single 未分组 bucket
    expect(headers[0].textContent).toContain('📁');
    expect(headers[0].querySelector('.project-group-name')?.textContent).toBe('未分组');
    expect(headers[0].querySelector('.project-group-count')?.textContent).toBe('4');
    expect(headers[0].textContent).not.toContain('agent-handoff');
    expect(headers[0].textContent).not.toContain('older-proj');
    expect(headers[0].getAttribute('aria-expanded')).toBe('true');

    // Within 未分组, newest session appears first
    const ungrouped = headers[0].closest('.project-group')!;
    const cardTitles = Array.from(ungrouped.querySelectorAll('.session-card-title')).map(
      (el) => el.textContent,
    );
    expect(cardTitles).toEqual([
      'Newest session in agent-handoff',
      'Older session in agent-handoff',
      'Session without cwd',
      'Old project session',
    ]);

    // Collapse group
    fireEvent.click(headers[0]);
    expect(headers[0].getAttribute('aria-expanded')).toBe('false');
    expect(headers[0].textContent).toContain('▸');
    expect(screen.queryByText('Newest session in agent-handoff')).toBeNull();

    // Expand again
    fireEvent.click(headers[0]);
    expect(headers[0].getAttribute('aria-expanded')).toBe('true');
    expect(headers[0].textContent).toContain('▾');
    expect(screen.getByText('Newest session in agent-handoff')).toBeTruthy();
  });

  it('SessionList groups sessions by agent projectName and places 未分组 last even with newer timestamps', () => {
    const projectSessions: SessionSummary[] = [
      {
        id: 'dev-1',
        agent: 'dsh',
        title: 'Build feature A',
        cwd: 'C:\\Users\\alice\\shared-workspace',
        projectId: 'proj-dev',
        projectName: '项目开发',
        updatedAt: '2026-12-07T10:00:00Z',
        sourcePath: '/tmp/dev-1.jsonl',
      },
      {
        id: 'dev-2',
        agent: 'dsh',
        title: 'Fix bug B in other dir',
        cwd: 'C:\\Users\\alice\\other-dir',
        projectId: 'proj-dev',
        projectName: '项目开发',
        updatedAt: '2026-12-07T08:00:00Z',
        sourcePath: '/tmp/dev-2.jsonl',
      },
      {
        id: 'edge-1',
        agent: 'dsh',
        title: 'Edge Hardware Planning',
        cwd: 'C:\\Users\\alice\\shared-workspace',
        projectId: 'proj-edge',
        projectName: 'Edge Planning',
        updatedAt: '2026-12-07T09:00:00Z',
        sourcePath: '/tmp/edge-1.jsonl',
      },
      {
        id: 'cwd-only-1',
        agent: 'codex',
        title: 'Unassigned newer session',
        cwd: '/workspace/plain-folder',
        updatedAt: '2026-12-07T12:00:00Z',
        sourcePath: '/tmp/cwd-1.jsonl',
      },
      {
        id: 'cwd-only-2',
        agent: 'claude-code',
        title: 'Blank projectName unassigned',
        cwd: '/workspace/another-folder',
        projectName: '   ',
        updatedAt: '2026-12-07T06:00:00Z',
        sourcePath: '/tmp/cwd-2.jsonl',
      },
    ];

    const { container } = render(
      <SessionList sessions={projectSessions} onSelect={vi.fn()} />,
    );

    const headers = Array.from(container.querySelectorAll('.project-group-header'));
    expect(headers.length).toBe(3);

    // Group 1: 项目开发 (latest 10:00), combines sessions with different cwds under same projectName
    expect(headers[0].querySelector('.project-group-name')?.textContent).toBe('项目开发');
    expect(headers[0].querySelector('.project-group-count')?.textContent).toBe('2');
    const devGroup = headers[0].closest('.project-group')!;
    expect(
      Array.from(devGroup.querySelectorAll('.session-card-title')).map((el) => el.textContent),
    ).toEqual(['Build feature A', 'Fix bug B in other dir']);

    // Group 2: Edge Planning (latest 09:00), separate from 项目开发 despite sharing cwd, shows common cwd subtitle/tooltip
    expect(headers[1].querySelector('.project-group-name')?.textContent).toBe('Edge Planning');
    expect(headers[1].querySelector('.project-group-count')?.textContent).toBe('1');
    expect(headers[1].getAttribute('title')).toContain('shared-workspace');
    expect(headers[1].querySelector('.project-group-subtitle')?.textContent).toContain('shared-workspace');

    // Group 3: 未分组 (placed last even though Unassigned newer session has 12:00)
    expect(headers[2].querySelector('.project-group-name')?.textContent).toBe('未分组');
    expect(headers[2].querySelector('.project-group-count')?.textContent).toBe('2');
    const ungrouped = headers[2].closest('.project-group')!;
    expect(
      Array.from(ungrouped.querySelectorAll('.session-card-title')).map((el) => el.textContent),
    ).toEqual(['Unassigned newer session', 'Blank projectName unassigned']);
  });

  it('ChatView renders messages, thinking, ToolCard raw toggle, compaction history, pending warning, and recursive subagent breadcrumb', () => {
    const session = makeRichNormalizedSession();
    render(<ChatView session={session} />);

    // User & assistant messages
    expect(screen.getByText('Run the auth test suite and fix the failing assertion.')).toBeTruthy();
    expect(screen.getByText('I will execute vitest to reproduce the failure.')).toBeTruthy();

    // Collapsible thinking block
    expect(screen.getByText(/💭 思考过程/)).toBeTruthy();
    expect(screen.getByText('Checking whether clock skew affects JWT verification.')).toBeTruthy();

    // ToolCard raw output toggle
    expect(screen.getByText('Bash')).toBeTruthy();
    expect(screen.getByText(/pnpm test auth\.test\.ts/)).toBeTruthy();
    expect(screen.queryByText(/RAW_FINAL_LINE_MARKER/)).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: /展开原始输出/ })[0]);
    expect(screen.getByText(/RAW_FINAL_LINE_MARKER/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /收起/ })).toBeTruthy();

    // Abandoned branches collapsible section
    expect(screen.getByText(/⑂ 放弃的分支/)).toBeTruthy();
    expect(screen.getByText('ABANDONED_BRANCH_ATTEMPT')).toBeTruthy();

    // Pending call warning
    expect(screen.getByText('Edit')).toBeTruthy();
    expect(screen.getAllByText(/⚠️ 未完成/).length).toBeGreaterThan(0);

    // Inline compaction divider expanding pre-compaction history fence
    expect(screen.getByText(/【压缩点】/)).toBeTruthy();
    expect(screen.queryByText('PRE_COMPACTION_ORIGINAL_USER_MESSAGE')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '展开压缩前内容' }));
    expect(screen.getByText('PRE_COMPACTION_ORIGINAL_USER_MESSAGE')).toBeTruthy();
    expect(screen.getByText('PRE_COMPACTION_ORIGINAL_ASSISTANT_REPLY')).toBeTruthy();

    // Drill down into subagent -> sub-subagent -> breadcrumb back to root
    fireEvent.click(screen.getByRole('button', { name: /查看子代理对话/ }));
    expect(screen.getByText('Subagent 01 delegated deeper inspection.')).toBeTruthy();
    expect(screen.getByRole('button', { name: '主会话' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /查看子代理对话/ }));
    expect(screen.getByText('Nested sub-subagent found tsconfig issue.')).toBeTruthy();

    // Navigate back to root via breadcrumb
    fireEvent.click(screen.getByRole('button', { name: '主会话' }));
    expect(screen.getByText('Run the auth test suite and fix the failing assertion.')).toBeTruthy();
  });

  it('ChatView parses system/context notices cleanly without raw Notice and renders turn execution summary', () => {
    const dshSession: NormalizedSession = {
      meta: {
        agent: 'dsh',
        sessionId: 'dsh-1',
        title: 'DSH context and steps',
        cwd: 'C:\\projects\\agent-handoff',
        sourcePath: '/tmp/dsh-1.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        {
          id: 'n-sys',
          kind: 'notice',
          anchorId: 'n-sys',
          time: '2026-12-07T09:00:00Z',
          text: '[系统提示词 · system]\nYou are a careful coding assistant.',
        },
        {
          id: 'n-rt',
          kind: 'notice',
          anchorId: 'n-rt',
          text: '[上下文注入 · runtime-context]\nOS: Windows 11',
        },
        {
          id: 'n-env',
          kind: 'notice',
          anchorId: 'n-env',
          text: '<environment_context><cwd>/repo</cwd></environment_context>',
        },
        {
          id: 'n-rem',
          kind: 'notice',
          anchorId: 'n-rem',
          text: '<system-reminder>Always verify tests.</system-reminder>',
        },
        {
          id: 'n-agents',
          kind: 'notice',
          anchorId: 'n-agents',
          text: '# AGENTS.md\nFollow strict TDD.',
        },
        {
          id: 'n-plain',
          kind: 'notice',
          anchorId: 'n-plain',
          text: 'Inherited seed history boundary',
        },
        {
          id: 'u1',
          kind: 'user',
          anchorId: 'u1',
          text: 'Check package scripts and summarize.',
        },
        {
          id: 'n-skill',
          kind: 'notice',
          anchorId: 'n-skill',
          text: '[上下文注入 · app-context]\nWorkspace packages: core, web',
        },
        {
          id: 'a-think-1',
          kind: 'assistant',
          anchorId: 'a-think-1',
          text: '',
          thinking: 'Step 1 reasoning: inspect package.json first.',
        },
        {
          id: 'c1',
          kind: 'call',
          anchorId: 'c1',
          tool: 'read',
          toolRaw: 'Read',
          text: '',
          input: '{"path":"package.json"}',
          status: 'ok',
          result: '{"name":"agent-handoff"}',
        },
        {
          id: 'a-think-2',
          kind: 'assistant',
          anchorId: 'a-think-2',
          text: '',
          thinking: 'Step 2 reasoning: compose concise summary.',
        },
        {
          id: 'a-final-1',
          kind: 'assistant',
          anchorId: 'a-final-1',
          text: 'The workspace contains core and web packages.',
        },
        {
          id: 'u2',
          kind: 'user',
          anchorId: 'u2',
          text: 'Thanks!',
        },
        {
          id: 'a-final-2',
          kind: 'assistant',
          anchorId: 'a-final-2',
          text: 'You are welcome!',
        },
      ],
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: [],
      tree: {
        leaves: ['a-final-2'],
        chosenLeafId: 'a-final-2',
        nodeCount: 14,
      },
      losses: [],
    };

    const { container } = render(<ChatView session={dshSession} />);

    // Never displays raw cryptic "Notice"
    expect(screen.queryByText(/Notice/)).toBeNull();

    // Explicit bracket labels and bodies
    const sysLabel = screen.getByText('系统提示词 · system');
    expect(sysLabel.className).toContain('context-pill--system');
    expect(screen.getByText('You are a careful coding assistant.')).toBeTruthy();

    const rtLabel = screen.getByText('上下文注入 · runtime-context');
    expect(rtLabel.className).toContain('context-pill--context');
    expect(screen.getByText('OS: Windows 11')).toBeTruthy();

    // Inferred labels
    expect(screen.getByText('上下文注入 · environment-context')).toBeTruthy();
    expect(screen.getByText('上下文注入 · system-reminder')).toBeTruthy();
    expect(screen.getByText('上下文注入 · AGENTS.md')).toBeTruthy();
    expect(screen.getByText('系统记录')).toBeTruthy();

    // Context rows are collapsed by default
    const contextRows = Array.from(container.querySelectorAll('details.context-row'));
    expect(contextRows.length).toBe(7);
    expect(contextRows.every((el) => !el.hasAttribute('open'))).toBe(true);

    // Turn execution summary appears once (for turn 1, not simple turn 2)
    const turnSummaries = Array.from(container.querySelectorAll('details.turn-steps'));
    expect(turnSummaries.length).toBe(1);
    const summaryHeader = turnSummaries[0].querySelector('summary')!;
    expect(summaryHeader.textContent).toContain('执行过程：');
    expect(summaryHeader.textContent).toContain('2 次思考');
    expect(summaryHeader.textContent).toContain('1 次工具调用');
    expect(summaryHeader.textContent).toContain('1 条上下文注入');

    // Final replies and user turns remain prominent outside turn-steps
    expect(screen.getByText('The workspace contains core and web packages.')).toBeTruthy();
    expect(screen.getByText('You are welcome!')).toBeTruthy();
    expect(
      screen.getByText('The workspace contains core and web packages.').closest('details.turn-steps'),
    ).toBeNull();
  });

  it('App bootstraps token, exports session on click, and copies handoff prompt', async () => {
    window.history.replaceState({}, '', '/?token=secret-token-123');
    const sessions = makeSessionSummaries();
    const detailSession = makeRichNormalizedSession();

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer secret-token-123');

      if (url.startsWith('/api/plugins')) {
        return new Response(
          JSON.stringify({
            plugins: [
              { id: 'claude-code', displayName: 'Claude Code', version: '1.0.0', source: 'builtin', detected: true },
              { id: 'codex', displayName: 'Codex', version: '1.0.0', source: 'builtin', detected: true },
            ],
            loadErrors: [],
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions/claude-code/sess-claude-1/export') && init?.method === 'POST') {
        return new Response(
          JSON.stringify({
            exportDir: '/tmp/exports/claude-sess-1',
            mainMdPath: '/tmp/exports/claude-sess-1/main.md',
            historyFullMdPath: '/tmp/exports/claude-sess-1/history-full.md',
            manifestPath: '/tmp/exports/claude-sess-1/manifest.json',
            prompt: 'HANDOFF_PROMPT_CONTENT_FOR_AGENT',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: {
                leaves: ['m5', 'ab-leaf-99'],
                chosenLeafId: 'm5',
                branchCount: 1,
                compactionCount: 1,
              },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
            verify: { ok: true, checks: [] },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        return new Response(
          JSON.stringify({
            session: detailSession,
            mainMd: '# Session Handoff — Fix auth token middleware\n',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: {
                leaves: ['m5', 'ab-leaf-99'],
                chosenLeafId: 'm5',
                branchCount: 1,
                compactionCount: 1,
              },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    // Wait for session list and auto-loaded or selected session detail
    await waitFor(() => {
      expect(screen.getAllByText('Fix auth token middleware').length).toBeGreaterThan(0);
    });

    // Click session card if not auto-selected, or ensure detail is loaded
    fireEvent.click(screen.getAllByText('Fix auth token middleware')[0]);
    await waitFor(() => {
      expect(screen.getByText('Run the auth test suite and fix the failing assertion.')).toBeTruthy();
    });

    // Switch to Markdown preview and back
    fireEvent.click(screen.getByRole('button', { name: 'Markdown 预览' }));
    expect(screen.getByText(/# Session Handoff — Fix auth token middleware/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '对话视图' }));

    // Export session
    fireEvent.click(screen.getByRole('button', { name: '导出到共享目录' }));
    await waitFor(() => {
      expect(screen.getAllByText(/\/tmp\/exports\/claude-sess-1/).length).toBeGreaterThan(0);
    });
    expect(window.location.search).toBe('');

    // Copy prompt
    fireEvent.click(screen.getByRole('button', { name: '复制引导词' }));
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('HANDOFF_PROMPT_CONTENT_FOR_AGENT');
    });
  });

  it('ignores stale out-of-order session detail responses when switching sessions quickly', async () => {
    const sessions = makeSessionSummaries();
    const detailSessionA = makeRichNormalizedSession();
    const detailSessionB: NormalizedSession = {
      meta: {
        agent: 'codex',
        sessionId: 'sess-codex-2',
        title: 'Refactor database pool',
        cwd: '/workspace/db-service',
        sourcePath: '/tmp/codex-2.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        {
          id: 'b-u1',
          kind: 'user',
          anchorId: 'user-1',
          text: 'SESSION_B_DETAIL_MESSAGE',
        },
      ],
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: [],
      tree: {
        leaves: ['b-u1'],
        chosenLeafId: 'b-u1',
        nodeCount: 1,
      },
      losses: [],
    };

    let resolveDetailA!: (res: Response) => void;
    const detailAPromise = new Promise<Response>((resolve) => {
      resolveDetailA = resolve;
    });

    const manifestStub = (agent: string, sessionId: string, cwd: string) => ({
      format: 'agent-handoff/1',
      exportedAt: '2026-12-07T08:10:00Z',
      source: {
        agent,
        sessionId,
        path: `/tmp/${sessionId}.jsonl`,
        cwd,
        parserVersion: '1.0.0',
      },
      tree: {
        leaves: [],
        chosenLeafId: '',
        branchCount: 0,
        compactionCount: 0,
      },
      subagents: [],
      losses: [],
      verify: { ok: true, checks: [] },
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.startsWith('/api/plugins')) {
        return new Response(JSON.stringify({ plugins: [], loadErrors: [] }), { status: 200 });
      }

      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        return detailAPromise;
      }

      if (url.startsWith('/api/sessions/codex/sess-codex-2')) {
        return new Response(
          JSON.stringify({
            session: detailSessionB,
            mainMd: '# Session B\n',
            manifest: manifestStub('codex', 'sess-codex-2', '/workspace/db-service'),
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    // Wait for list to render (auto-selected Session A detail is still pending)
    await waitFor(() => {
      expect(screen.getByText('Refactor database pool')).toBeTruthy();
    });

    // Quickly switch to Session B before Session A resolves
    fireEvent.click(screen.getByText('Refactor database pool'));
    await waitFor(() => {
      expect(screen.getByText('SESSION_B_DETAIL_MESSAGE')).toBeTruthy();
    });

    // Now Session A's slow response resolves late
    resolveDetailA(
      new Response(
        JSON.stringify({
          session: detailSessionA,
          mainMd: '# Session A\n',
          manifest: manifestStub('claude-code', 'sess-claude-1', '/workspace/app-alpha'),
        }),
        { status: 200 },
      ),
    );

    // Give microtasks a chance to settle, then verify Session B remains active
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByText('SESSION_B_DETAIL_MESSAGE')).toBeTruthy();
    expect(screen.queryByText('Run the auth test suite and fix the failing assertion.')).toBeNull();
  });

  it('ChatView renders expanded pre-compaction items before the compaction summary inside 压缩点 #1 开始 and 压缩点 #1 结束 fences, and toggles collapse cleanly', () => {
    const session = makeRichNormalizedSession();
    const { container } = render(<ChatView session={session} />);

    const fenceWrapper = container.querySelector('#compact-fence-1');
    expect(fenceWrapper).toBeTruthy();
    expect(screen.getByText(/压缩点 #1（已压缩 2 条历史）/)).toBeTruthy();
    expect(screen.queryByText(/压缩点 #1 开始/)).toBeNull();
    expect(screen.queryByText('PRE_COMPACTION_ORIGINAL_USER_MESSAGE')).toBeNull();

    // Expand pre-compaction fence
    fireEvent.click(screen.getByRole('button', { name: '展开压缩前内容' }));

    const fenceEl = container.querySelector('#compact-fence-1 .compaction-fence')!;
    expect(fenceEl).toBeTruthy();
    const startEdge = screen.getByText(/压缩点 #1 开始（共 2 条压缩前历史）/);
    const preUserMsg = screen.getByText('PRE_COMPACTION_ORIGINAL_USER_MESSAGE');
    const preAssistantMsg = screen.getByText('PRE_COMPACTION_ORIGINAL_ASSISTANT_REPLY');
    const endEdge = screen.getByText(/压缩点 #1 结束 · 以下为压缩摘要与后续对话/);
    const summaryBanner = container.querySelector('#compact-fence-1 .compact-banner')!;

    // Verify chronological DOM order: start fence -> pre items -> end fence -> summary card
    expect(startEdge.compareDocumentPosition(preUserMsg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(preUserMsg.compareDocumentPosition(preAssistantMsg) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(preAssistantMsg.compareDocumentPosition(endEdge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(endEdge.compareDocumentPosition(summaryBanner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(summaryBanner.textContent).toContain('Analyzed JWT expiry handling before compaction.');

    // Toggle collapse cleanly via 收起 button
    const collapseBtns = screen.getAllByRole('button', { name: '收起' });
    expect(collapseBtns.length).toBe(2);
    fireEvent.click(collapseBtns[0]);
    expect(screen.queryByText(/压缩点 #1 开始/)).toBeNull();
    expect(screen.queryByText('PRE_COMPACTION_ORIGINAL_USER_MESSAGE')).toBeNull();
    expect(screen.getByRole('button', { name: '展开压缩前内容' })).toBeTruthy();
  });

  it('clicking a compaction chip in TreeBar expands the corresponding compaction fence and scrolls to it, and branch/subagent chips navigate cleanly', async () => {
    const sessions = makeSessionSummaries();
    const detailSession = makeRichNormalizedSession();
    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/plugins')) {
        return new Response(JSON.stringify({ plugins: [], loadErrors: [] }), { status: 200 });
      }
      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        return new Response(
          JSON.stringify({
            session: detailSession,
            mainMd: '# Session\n',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: {
                leaves: ['m5', 'ab-leaf-99'],
                chosenLeafId: 'm5',
                branchCount: 1,
                compactionCount: 1,
              },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Run the auth test suite and fix the failing assertion.')).toBeTruthy();
    });

    // Expand TreeBar
    fireEvent.click(screen.getByRole('button', { name: '展开结构' }));

    const compactionChip = screen.getByRole('button', { name: /⊘ 压缩点 #1 \(2 条\)/ });
    const subagentChip = screen.getByRole('button', { name: /◌ tester \[done\]/ });
    const branchChip = screen.getByRole('button', { name: /⑂ 分支 #1 \(1 条\)/ });
    expect(compactionChip).toBeTruthy();
    expect(subagentChip).toBeTruthy();
    expect(branchChip).toBeTruthy();

    // Click compaction chip -> expands fence #1 and scrolls to #compact-fence-1
    expect(screen.queryByText('PRE_COMPACTION_ORIGINAL_USER_MESSAGE')).toBeNull();
    fireEvent.click(compactionChip);
    expect(screen.getByText(/压缩点 #1 开始/)).toBeTruthy();
    expect(screen.getByText('PRE_COMPACTION_ORIGINAL_USER_MESSAGE')).toBeTruthy();
    expect(scrollSpy).toHaveBeenCalled();

    // Click branch chip -> expands branches section and branch #1
    fireEvent.click(branchChip);
    const branchesSection = container.querySelector('.branches-section') as HTMLDetailsElement;
    const branchDetails = container.querySelector('#branch-section-1') as HTMLDetailsElement;
    expect(branchesSection.open).toBe(true);
    expect(branchDetails.open).toBe(true);

    // Click subagent chip -> drills into subagent conversation
    fireEvent.click(subagentChip);
    expect(screen.getByText('Subagent 01 delegated deeper inspection.')).toBeTruthy();
  });

  it('ChatView supports 3-level recursive compaction expansion with depth styling, inner hints, and cycle protection', () => {
    const recursiveSession: NormalizedSession = {
      meta: {
        agent: 'claude-code',
        sessionId: 'sess-nested-3',
        title: 'Three-level recursive compaction',
        cwd: '/workspace/nested',
        sourcePath: '/tmp/nested.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        {
          id: 'c3',
          kind: 'compact',
          anchorId: 'compact-3',
          time: '2026-12-07T10:30:00Z',
          text: 'Summary at C3',
          compactSummary: 'Summary at C3',
          compactCoversCount: 2,
        },
        {
          id: 'm3',
          kind: 'user',
          anchorId: 'u-m3',
          time: '2026-12-07T10:31:00Z',
          text: 'MSG_M3_MAIN_CHAIN',
        },
      ],
      preCompactionHistory: [
        {
          index: 1,
          anchorId: 'compact-1',
          time: '2026-12-07T10:10:00Z',
          summary: 'Summary at C1',
          items: [
            {
              id: 'm0',
              kind: 'user',
              anchorId: 'u-m0',
              time: '2026-12-07T10:00:00Z',
              text: 'MSG_M0_INNERMOST',
            },
          ],
        },
        {
          index: 2,
          anchorId: 'compact-2',
          time: '2026-12-07T10:20:00Z',
          summary: 'Summary at C2',
          items: [
            {
              id: 'c1',
              kind: 'compact',
              anchorId: 'compact-1',
              time: '2026-12-07T10:10:00Z',
              text: 'Summary at C1',
              compactSummary: 'Summary at C1',
              compactCoversCount: 1,
            },
            {
              id: 'm1',
              kind: 'assistant',
              anchorId: 'a-m1',
              time: '2026-12-07T10:15:00Z',
              text: 'MSG_M1_BETWEEN_C1_C2',
            },
          ],
        },
        {
          index: 3,
          anchorId: 'compact-3',
          time: '2026-12-07T10:30:00Z',
          summary: 'Summary at C3',
          items: [
            {
              id: 'c2',
              kind: 'compact',
              anchorId: 'compact-2',
              time: '2026-12-07T10:20:00Z',
              text: 'Summary at C2',
              compactSummary: 'Summary at C2',
              compactCoversCount: 2,
            },
            {
              id: 'm2',
              kind: 'user',
              anchorId: 'u-m2',
              time: '2026-12-07T10:25:00Z',
              text: 'MSG_M2_BETWEEN_C2_C3',
            },
          ],
        },
      ],
      abandonedBranches: [],
      subagents: [],
      tree: {
        leaves: ['m3'],
        chosenLeafId: 'm3',
        nodeCount: 7,
      },
      losses: [],
    };

    const { container } = render(<ChatView session={recursiveSession} />);

    // 1. Initially only 压缩点 #3 is visible (not #2 or #1)
    expect(screen.getByText('MSG_M3_MAIN_CHAIN')).toBeTruthy();
    expect(screen.getByText(/压缩点 #3.*含更早压缩点/)).toBeTruthy();
    expect(container.querySelector('#compact-fence-3')).toBeTruthy();
    expect(container.querySelector('#compact-fence-2')).toBeNull();
    expect(container.querySelector('#compact-fence-1')).toBeNull();
    expect(screen.queryByText('MSG_M2_BETWEEN_C2_C3')).toBeNull();
    expect(screen.queryByText('MSG_M1_BETWEEN_C1_C2')).toBeNull();
    expect(screen.queryByText('MSG_M0_INNERMOST')).toBeNull();

    // 2. Clicking expand on #3 reveals 压缩点 #2 + M2 inside #3's fence (still not #1)
    fireEvent.click(screen.getByRole('button', { name: '展开压缩前内容' }));
    const fence3 = container.querySelector('#compact-fence-3 .compaction-fence')!;
    expect(fence3).toBeTruthy();
    expect(fence3.getAttribute('data-depth')).toBe('0');
    expect(fence3.textContent).toContain('MSG_M2_BETWEEN_C2_C3');
    expect(fence3.textContent).toContain('压缩点 #2');
    expect(fence3.textContent).toContain('含更早压缩点');
    expect(container.querySelector('#compact-fence-3 #compact-fence-2')).toBeTruthy();
    expect(container.querySelector('#compact-fence-1')).toBeNull();
    expect(screen.queryByText('MSG_M1_BETWEEN_C1_C2')).toBeNull();
    expect(screen.queryByText('MSG_M0_INNERMOST')).toBeNull();

    // 3. Clicking expand on #2 reveals 压缩点 #1 + M1 inside #2's fence
    const expandBtn2 = container.querySelector('#compact-fence-2 .compaction-divider button')!;
    fireEvent.click(expandBtn2);
    const fence2 = container.querySelector('#compact-fence-2 .compaction-fence')!;
    expect(fence2).toBeTruthy();
    expect(fence2.getAttribute('data-depth')).toBe('1');
    expect(fence2.className).toContain('compaction-fence--depth-1');
    expect(fence2.textContent).toContain('MSG_M1_BETWEEN_C1_C2');
    expect(fence2.textContent).toContain('压缩点 #1');
    expect(container.querySelector('#compact-fence-2 #compact-fence-1')).toBeTruthy();
    expect(screen.queryByText('MSG_M0_INNERMOST')).toBeNull();

    // 4. Clicking expand on #1 reveals M0
    const expandBtn1 = container.querySelector('#compact-fence-1 .compaction-divider button')!;
    fireEvent.click(expandBtn1);
    const fence1 = container.querySelector('#compact-fence-1 .compaction-fence')!;
    expect(fence1).toBeTruthy();
    expect(fence1.getAttribute('data-depth')).toBe('2');
    expect(fence1.className).toContain('compaction-fence--depth-2');
    expect(fence1.textContent).toContain('MSG_M0_INNERMOST');
  });

  it('clicking 压缩点 #1 in TreeBar when all nested compactions are collapsed auto-expands #3, #2, and #1 and scrolls to #compact-fence-1', async () => {
    const sessions: SessionSummary[] = [
      {
        id: 'sess-nested-3',
        agent: 'claude-code',
        title: 'Three-level recursive compaction',
        cwd: '/workspace/nested',
        updatedAt: '2026-12-07T10:31:00Z',
        sourcePath: '/tmp/nested.jsonl',
        hasCompaction: true,
      },
    ];
    const recursiveSession: NormalizedSession = {
      meta: {
        agent: 'claude-code',
        sessionId: 'sess-nested-3',
        title: 'Three-level recursive compaction',
        cwd: '/workspace/nested',
        sourcePath: '/tmp/nested.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        {
          id: 'c3',
          kind: 'compact',
          anchorId: 'compact-3',
          time: '2026-12-07T10:30:00Z',
          text: 'Summary at C3',
          compactSummary: 'Summary at C3',
          compactCoversCount: 2,
        },
        {
          id: 'm3',
          kind: 'user',
          anchorId: 'u-m3',
          time: '2026-12-07T10:31:00Z',
          text: 'MSG_M3_MAIN_CHAIN',
        },
      ],
      preCompactionHistory: [
        {
          index: 1,
          anchorId: 'compact-1',
          time: '2026-12-07T10:10:00Z',
          summary: 'Summary at C1',
          items: [
            {
              id: 'm0',
              kind: 'user',
              anchorId: 'u-m0',
              text: 'MSG_M0_INNERMOST',
            },
          ],
        },
        {
          index: 2,
          anchorId: 'compact-2',
          time: '2026-12-07T10:20:00Z',
          summary: 'Summary at C2',
          items: [
            {
              id: 'c1',
              kind: 'compact',
              anchorId: 'compact-1',
              text: 'Summary at C1',
              compactSummary: 'Summary at C1',
              compactCoversCount: 1,
            },
            {
              id: 'm1',
              kind: 'assistant',
              anchorId: 'a-m1',
              text: 'MSG_M1_BETWEEN_C1_C2',
            },
          ],
        },
        {
          index: 3,
          anchorId: 'compact-3',
          time: '2026-12-07T10:30:00Z',
          summary: 'Summary at C3',
          items: [
            {
              id: 'c2',
              kind: 'compact',
              anchorId: 'compact-2',
              text: 'Summary at C2',
              compactSummary: 'Summary at C2',
              compactCoversCount: 2,
            },
            {
              id: 'm2',
              kind: 'user',
              anchorId: 'u-m2',
              text: 'MSG_M2_BETWEEN_C2_C3',
            },
          ],
        },
      ],
      abandonedBranches: [],
      subagents: [],
      tree: {
        leaves: ['m3'],
        chosenLeafId: 'm3',
        nodeCount: 7,
      },
      losses: [],
    };

    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.startsWith('/api/plugins')) {
        return new Response(JSON.stringify({ plugins: [], loadErrors: [] }), { status: 200 });
      }
      if (url.startsWith('/api/sessions/claude-code/sess-nested-3')) {
        return new Response(
          JSON.stringify({
            session: recursiveSession,
            mainMd: '# Nested\n',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T10:35:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-nested-3',
                path: '/tmp/nested.jsonl',
                cwd: '/workspace/nested',
                parserVersion: '1.0.0',
              },
              tree: {
                leaves: ['m3'],
                chosenLeafId: 'm3',
                branchCount: 0,
                compactionCount: 3,
              },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const { container } = render(<App />);

    await waitFor(() => {
      expect(screen.getByText('MSG_M3_MAIN_CHAIN')).toBeTruthy();
    });

    // Initially all compactions are collapsed
    expect(container.querySelector('#compact-fence-2')).toBeNull();
    expect(container.querySelector('#compact-fence-1')).toBeNull();

    // Expand TreeBar and click 压缩点 #1
    fireEvent.click(screen.getByRole('button', { name: '展开结构' }));
    const chip1 = screen.getByRole('button', { name: /⊘ 压缩点 #1 \(1 条\)/ });
    fireEvent.click(chip1);

    // #3, #2, and #1 auto-expand together
    expect(container.querySelector('#compact-fence-3 .compaction-fence')).toBeTruthy();
    expect(container.querySelector('#compact-fence-2 .compaction-fence')).toBeTruthy();
    expect(container.querySelector('#compact-fence-1 .compaction-fence')).toBeTruthy();
    expect(screen.getByText('MSG_M2_BETWEEN_C2_C3')).toBeTruthy();
    expect(screen.getByText('MSG_M1_BETWEEN_C1_C2')).toBeTruthy();
    expect(screen.getByText('MSG_M0_INNERMOST')).toBeTruthy();

    await waitFor(() => {
      expect(scrollSpy).toHaveBeenCalled();
    });
    const scrolledTargets = scrollSpy.mock.contexts.map((ctx) => (ctx as HTMLElement).id);
    expect(scrolledTargets).toContain('compact-fence-1');
  });

  it('ChatView guards against cyclic compaction anchor references without infinite recursion', () => {
    const cyclicSession: NormalizedSession = {
      meta: {
        agent: 'claude-code',
        sessionId: 'sess-cycle',
        title: 'Cyclic compaction guard',
        cwd: '/workspace/cycle',
        sourcePath: '/tmp/cycle.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        {
          id: 'c1',
          kind: 'compact',
          anchorId: 'compact-cycle-1',
          text: 'Outer summary',
          compactSummary: 'Outer summary',
        },
      ],
      preCompactionHistory: [
        {
          index: 1,
          anchorId: 'compact-cycle-1',
          summary: 'Outer summary',
          items: [
            {
              id: 'c2-ref',
              kind: 'compact',
              anchorId: 'compact-cycle-2',
              text: 'Inner summary',
              compactSummary: 'Inner summary',
            },
            {
              id: 'u-cycle-1',
              kind: 'user',
              anchorId: 'u-cycle-1',
              text: 'MSG_IN_CYCLIC_SEGMENT_1',
            },
          ],
        },
        {
          index: 2,
          anchorId: 'compact-cycle-2',
          summary: 'Inner summary',
          items: [
            {
              id: 'c1-back-ref',
              kind: 'compact',
              anchorId: 'compact-cycle-1',
              text: 'Back-edge summary',
              compactSummary: 'Back-edge summary',
            },
            {
              id: 'u-cycle-2',
              kind: 'user',
              anchorId: 'u-cycle-2',
              text: 'MSG_IN_CYCLIC_SEGMENT_2',
            },
          ],
        },
      ],
      abandonedBranches: [],
      subagents: [],
      tree: {
        leaves: ['c1'],
        chosenLeafId: 'c1',
        nodeCount: 4,
      },
      losses: [],
    };

    const { container } = render(
      <ChatView session={cyclicSession} expandedCompacts={{ 1: true, 2: true }} />,
    );

    expect(screen.getByText('MSG_IN_CYCLIC_SEGMENT_1')).toBeTruthy();
    expect(screen.getByText('MSG_IN_CYCLIC_SEGMENT_2')).toBeTruthy();
    expect(screen.getByText(/检测到循环引用/)).toBeTruthy();
    // Should render fence #1 and #2, then stop at the back-edge to #1
    expect(container.querySelectorAll('.compaction-fence').length).toBe(2);
    expect(
      container.querySelectorAll('#compact-fence-2 .compaction-fence .compaction-divider button').length,
    ).toBe(0);
  });

  it('App uses cached /api/sessions on initial load & filters, and sends refresh=1 when clicking 刷新', async () => {
    const initialSessions = makeSessionSummaries();
    const refreshedSessions: SessionSummary[] = [
      {
        ...initialSessions[0],
        title: 'Fix auth token middleware (updated)',
      },
      initialSessions[1],
    ];
    let sessionListRequests = 0;
    let detailFetchCount = 0;
    const requestedSessionUrls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.startsWith('/api/plugins')) {
        return new Response(
          JSON.stringify({
            plugins: [
              { id: 'claude-code', displayName: 'Claude Code', version: '1.0.0', source: 'builtin', detected: true },
              { id: 'codex', displayName: 'Codex', version: '1.0.0', source: 'builtin', detected: true },
            ],
            loadErrors: [],
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        detailFetchCount++;
        const detail = makeRichNormalizedSession();
        if (detailFetchCount > 1) {
          detail.meta.title = 'Fix auth token middleware (updated)';
        }
        return new Response(
          JSON.stringify({
            session: detail,
            mainMd: '# Session\n',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: {
                leaves: ['m5'],
                chosenLeafId: 'm5',
                branchCount: 0,
                compactionCount: 1,
              },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions')) {
        sessionListRequests++;
        requestedSessionUrls.push(url);
        const parsed = new URL(url, 'http://127.0.0.1');
        const isRefresh = parsed.searchParams.get('refresh') === '1';
        const list = isRefresh ? refreshedSessions : initialSessions;
        const agent = parsed.searchParams.get('agent');
        const filtered = agent ? list.filter((s) => s.agent === agent) : list;
        return new Response(JSON.stringify({ sessions: filtered }), { status: 200 });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    // Initial load: no refresh=1
    await waitFor(() => {
      expect(screen.getAllByText('Fix auth token middleware').length).toBeGreaterThan(0);
    });
    expect(requestedSessionUrls[0]).toBe('/api/sessions');
    expect(detailFetchCount).toBe(1);

    // Filter by agent: no refresh=1
    const agentSelect = screen.getByLabelText('Agent 筛选');
    fireEvent.change(agentSelect, { target: { value: 'claude-code' } });
    await waitFor(() => {
      expect(sessionListRequests).toBe(2);
      expect(screen.getByRole('button', { name: '刷新' })).toBeTruthy();
    });
    expect(requestedSessionUrls[1]).toBe('/api/sessions?agent=claude-code');

    // Click Refresh button: sends refresh=1 and reloads both list and selected detail
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => {
      expect(screen.getAllByText('Fix auth token middleware (updated)').length).toBeGreaterThan(0);
    });
    expect(requestedSessionUrls[2]).toContain('/api/sessions?');
    const refreshUrl = new URL(requestedSessionUrls[2], 'http://127.0.0.1');
    expect(refreshUrl.searchParams.get('agent')).toBe('claude-code');
    expect(refreshUrl.searchParams.get('refresh')).toBe('1');
    await waitFor(() => {
      expect(detailFetchCount).toBe(2);
    });
  });

  it('ToolCard enters linked subagent via ◌ 查看子代理 and ChatView ↩ 返回调用位置 auto-expands compaction fence, scrolls, and highlights ToolCard', async () => {
    const linkedSession: NormalizedSession = {
      meta: {
        agent: 'codex',
        sessionId: 'root-linked-ui',
        title: 'Bidirectional Subagent Navigation',
        cwd: '/workspace/ui-nav',
        sourcePath: '/tmp/ui-nav.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        {
          id: 'cmp-1',
          kind: 'compact',
          anchorId: 'compact-1',
          time: '2026-12-13T01:05:00Z',
          text: 'Compacted earlier subagent call',
          compactSummary: 'Compacted earlier subagent call',
        },
        {
          id: 'u-main',
          kind: 'user',
          anchorId: 'item-2',
          time: '2026-12-13T01:06:00Z',
          text: 'Continue after compaction',
        },
      ],
      preCompactionHistory: [
        {
          index: 1,
          anchorId: 'compact-1',
          time: '2026-12-13T01:05:00Z',
          summary: 'Compacted earlier subagent call',
          items: [
            {
              id: 'u-pre',
              kind: 'user',
              anchorId: 'item-1',
              text: 'Run early subagent check',
            },
            {
              id: 'c-pre-sub',
              kind: 'call',
              anchorId: '#call-1',
              tool: 'other',
              toolRaw: 'invoke_subagent',
              callId: 'call-sub-pre-1',
              subagentId: 'sub-early-ui',
              text: '',
              input: '{"role":"verifier"}',
              status: 'ok',
              result: '{"conversationId":"sub-early-ui"}',
            },
          ],
        },
      ],
      abandonedBranches: [],
      subagents: [
        {
          id: 'sub-early-ui',
          role: 'verifier',
          task: 'Verify early module',
          spawnCallId: 'call-sub-pre-1',
          spawnAnchorId: '#call-1',
          status: 'done',
          session: {
            meta: {
              agent: 'codex',
              sessionId: 'sub-early-ui',
              cwd: '/workspace/ui-nav',
              sourcePath: '/tmp/sub-early-ui.jsonl',
              parserVersion: '1.0.0',
            },
            mainChain: [
              { id: 'su-1', kind: 'user', anchorId: 'item-1', text: 'SUBAGENT_INNER_PROMPT' },
              { id: 'sa-1', kind: 'assistant', anchorId: 'item-2', text: 'SUBAGENT_INNER_REPLY' },
            ],
            preCompactionHistory: [],
            abandonedBranches: [],
            subagents: [],
            tree: { leaves: ['sa-1'], chosenLeafId: 'sa-1', nodeCount: 2 },
            losses: [],
          },
        },
      ],
      tree: { leaves: ['u-main'], chosenLeafId: 'u-main', nodeCount: 4 },
      losses: [],
    };

    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    const { container } = render(<ChatView session={linkedSession} />);

    // Expand compaction fence to reveal the spawning ToolCard
    fireEvent.click(screen.getByRole('button', { name: '展开压缩前内容' }));

    const toolCardEl = container.querySelector('#call-anchor-call-1');
    expect(toolCardEl).not.toBeNull();

    // Click the inline "◌ 查看子代理 (verifier) →" button on ToolCard
    const enterBtn = screen.getByRole('button', { name: /◌ 查看子代理 \(verifier\) →/ });
    fireEvent.click(enterBtn);

    expect(screen.getByText('SUBAGENT_INNER_REPLY')).toBeTruthy();

    // Collapse compaction fence before returning to verify auto-expand on jump-back
    // (Navigate via breadcrumb or test jump-back directly: first verify ↩ 返回调用位置 is shown)
    const backBtn = screen.getByRole('button', { name: /↩ 返回调用位置/ });
    expect(backBtn).toBeTruthy();

    // Click parent breadcrumb? No, let's test collapse + re-enter via bottom subagent card OR collapse while away?
    // Even simpler: click backBtn now, verify it returns to parent, targets #call-anchor-call-1, scrolls, and highlights!
    fireEvent.click(backBtn);

    await waitFor(() => {
      expect(screen.getByText('Continue after compaction')).toBeTruthy();
      const returnedCard = container.querySelector('#call-anchor-call-1');
      expect(returnedCard).not.toBeNull();
      expect(returnedCard?.className).toContain('tool-card--highlight');
      expect(scrollSpy).toHaveBeenCalled();
    });

    // Now collapse the compaction fence, enter via bottom subagent card, and click ↩ 返回调用位置
    fireEvent.click(screen.getAllByRole('button', { name: '收起' })[0]);
    expect(container.querySelector('#call-anchor-call-1')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /查看子代理对话/ }));
    expect(screen.getByText('SUBAGENT_INNER_REPLY')).toBeTruthy();

    scrollSpy.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /↩ 返回调用位置/ }));

    await waitFor(() => {
      const autoExpandedCard = container.querySelector('#call-anchor-call-1');
      expect(autoExpandedCard).not.toBeNull();
      expect(autoExpandedCard?.className).toContain('tool-card--highlight');
      expect(scrollSpy).toHaveBeenCalled();
    });
  });

  it('ToolCard renders multiple subagent buttons for parallel spawns and returns to ToolCard via ↩ 返回调用位置', async () => {
    const multiSubSession: NormalizedSession = {
      meta: {
        agent: 'codex',
        sessionId: 'root-multi-sub-ui',
        title: 'Parallel Codex Exec Subagents',
        cwd: '/workspace/multi-ui',
        sourcePath: '/tmp/multi-ui.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        {
          id: 'u-1',
          kind: 'user',
          anchorId: 'item-1',
          text: 'Spawn two parallel subagents',
        },
        {
          id: 'c-exec-1',
          kind: 'call',
          anchorId: '#call-1',
          tool: 'other',
          toolRaw: 'exec',
          callId: 'call-exec-spawn',
          subagentId: 'sub-alpha',
          subagentIds: ['sub-alpha', 'sub-beta'],
          text: '',
          input: 'Promise.all([spawn_agent(...), spawn_agent(...)])',
          status: 'ok',
          result: '{"ok":true}',
        } as NormalizedSession['mainChain'][number],
      ],
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: [
        {
          id: 'sub-alpha',
          role: 'Aristotle',
          task: 'Audit A',
          spawnCallId: 'call-exec-spawn',
          spawnAnchorId: '#call-1',
          status: 'done',
          session: {
            meta: {
              agent: 'codex',
              sessionId: 'sub-alpha',
              cwd: '/workspace/multi-ui',
              sourcePath: '/tmp/sub-alpha.jsonl',
              parserVersion: '1.0.0',
            },
            mainChain: [
              { id: 'a-u1', kind: 'user', anchorId: 'item-1', text: 'Audit A' },
              { id: 'a-a1', kind: 'assistant', anchorId: 'item-2', text: 'ALPHA_REPLY_TEXT' },
            ],
            preCompactionHistory: [],
            abandonedBranches: [],
            subagents: [],
            tree: { leaves: ['a-a1'], chosenLeafId: 'a-a1', nodeCount: 2 },
            losses: [],
          },
        },
        {
          id: 'sub-beta',
          role: 'Bohr',
          task: 'Audit B',
          spawnCallId: 'call-exec-spawn',
          spawnAnchorId: '#call-1',
          status: 'done',
          session: {
            meta: {
              agent: 'codex',
              sessionId: 'sub-beta',
              cwd: '/workspace/multi-ui',
              sourcePath: '/tmp/sub-beta.jsonl',
              parserVersion: '1.0.0',
            },
            mainChain: [
              { id: 'b-u1', kind: 'user', anchorId: 'item-1', text: 'Audit B' },
              { id: 'b-a1', kind: 'assistant', anchorId: 'item-2', text: 'BETA_REPLY_TEXT' },
            ],
            preCompactionHistory: [],
            abandonedBranches: [],
            subagents: [],
            tree: { leaves: ['b-a1'], chosenLeafId: 'b-a1', nodeCount: 2 },
            losses: [],
          },
        },
      ],
      tree: { leaves: ['c-exec-1'], chosenLeafId: 'c-exec-1', nodeCount: 2 },
      losses: [],
    };

    const scrollSpy = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollSpy;

    const { container } = render(<ChatView session={multiSubSession} />);

    const toolCardEl = container.querySelector('#call-anchor-call-1');
    expect(toolCardEl).not.toBeNull();

    const subButtons = toolCardEl!.querySelectorAll('.tool-subagent-btn');
    expect(subButtons).toHaveLength(2);
    expect(screen.getByRole('button', { name: /◌ 查看子代理 \(Aristotle\) →/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /◌ 查看子代理 \(Bohr\) →/ })).toBeTruthy();

    // Enter second subagent (Bohr) directly from the shared ToolCard
    fireEvent.click(screen.getByRole('button', { name: /◌ 查看子代理 \(Bohr\) →/ }));
    expect(screen.getByText('BETA_REPLY_TEXT')).toBeTruthy();

    // Return via ↩ 返回调用位置 and verify highlight + scroll on the shared ToolCard
    fireEvent.click(screen.getByRole('button', { name: /↩ 返回调用位置/ }));
    await waitFor(() => {
      const returnedCard = container.querySelector('#call-anchor-call-1');
      expect(returnedCard).not.toBeNull();
      expect(returnedCard?.className).toContain('tool-card--highlight');
      expect(scrollSpy).toHaveBeenCalled();
    });
  });

  it('ChatView keeps Antigravity final assistant reply outside collapsed turn-steps when trailing metadata notice follows it', () => {
    const antigravitySession: NormalizedSession = {
      meta: {
        agent: 'antigravity',
        sessionId: 'ag-trailing-notice',
        title: 'Antigravity trailing notice turn',
        cwd: '/workspace/ag',
        sourcePath: '/tmp/ag.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        {
          id: 'u1',
          kind: 'user',
          anchorId: 'u1',
          text: 'Check status and summarize',
        },
        {
          id: 'a-think',
          kind: 'assistant',
          anchorId: 'a-think',
          text: '',
          thinking: 'Let me run a check first.',
        },
        {
          id: 'c1',
          kind: 'call',
          anchorId: 'c1',
          tool: 'shell',
          toolRaw: 'run_command',
          text: '',
          input: '{"CommandLine":"git status"}',
          status: 'ok',
          result: 'clean',
        },
        {
          id: 'a-final',
          kind: 'assistant',
          anchorId: 'a-final',
          text: 'Everything in the repository is clean.',
        },
        {
          id: 'n-meta',
          kind: 'notice',
          anchorId: 'n-meta',
          text: '[上下文注入 · metadata]\n{"model":"gemini"}',
        },
        {
          id: 'u2',
          kind: 'user',
          anchorId: 'u2',
          text: 'Great, next task',
        },
      ],
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: [],
      tree: {
        leaves: ['u2'],
        chosenLeafId: 'u2',
        nodeCount: 6,
      },
      losses: [],
    };

    const { container } = render(<ChatView session={antigravitySession} />);

    // Turn steps should still fold thinking + tool call
    const turnSteps = container.querySelectorAll('details.turn-steps');
    expect(turnSteps).toHaveLength(1);
    expect(turnSteps[0].hasAttribute('open')).toBe(false);

    // Final assistant reply must be outside collapsed turn-steps
    const finalReplyEl = screen.getByText('Everything in the repository is clean.');
    expect(finalReplyEl).toBeTruthy();
    expect(finalReplyEl.closest('details.turn-steps')).toBeNull();

    // Trailing metadata notice must also render outside turn-steps and after the final reply
    const metaPill = screen.getByText('上下文注入 · metadata');
    expect(metaPill.closest('details.turn-steps')).toBeNull();
    expect(
      Boolean(finalReplyEl.compareDocumentPosition(metaPill) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it('ChatView renders thinking block before assistant reply text in DOM order', () => {
    const session: NormalizedSession = {
      meta: {
        agent: 'dsh',
        sessionId: 'think-order-1',
        title: 'Thinking order',
        cwd: '/workspace/app',
        sourcePath: '/tmp/think.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        {
          id: 'u1',
          kind: 'user',
          anchorId: 'u1',
          text: 'Explain why',
        },
        {
          id: 'a1',
          kind: 'assistant',
          anchorId: 'a1',
          text: 'Here is the concise final answer.',
          thinking: 'First I verify the invariants step by step.',
        },
      ],
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: [],
      tree: {
        leaves: ['a1'],
        chosenLeafId: 'a1',
        nodeCount: 2,
      },
      losses: [],
    };

    render(<ChatView session={session} />);

    const thinkingBox = screen.getByText(/💭 思考过程/).closest('details')!;
    const replyText = screen.getByText('Here is the concise final answer.');
    expect(thinkingBox).toBeTruthy();
    expect(
      Boolean(thinkingBox.compareDocumentPosition(replyText) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it('ToolCard renders ⏹ 已中断 without ⚠️ 未完成 for status: interrupted, and TreeBar/ChatView exclude interrupted calls from pending counts', () => {
    const { container } = render(
      <ToolCard
        item={{
          id: 'call-int-1',
          kind: 'call',
          anchorId: '#call-1',
          tool: 'shell',
          toolRaw: 'run_command',
          shell: 'sleep 30',
          text: '',
          status: 'interrupted',
        }}
      />,
    );

    expect(screen.getByText('⏹ 已中断')).toBeTruthy();
    expect(screen.getByText(/该调用当时未返回结果，后续对话已继续/)).toBeTruthy();
    expect(screen.queryByText(/⚠️ 未完成/)).toBeNull();
    expect(container.querySelector('.pending-warning')).toBeNull();

    const sessionWithInterrupted: NormalizedSession = {
      meta: {
        agent: 'antigravity',
        sessionId: 'ui-interrupted-1',
        title: 'Interrupted call test',
        cwd: '/workspace/app',
        sourcePath: '/tmp/ui-int.jsonl',
        parserVersion: '1.0.0',
      },
      mainChain: [
        { id: 'u1', kind: 'user', anchorId: 'item-1', text: 'Run step' },
        {
          id: 'c1',
          kind: 'call',
          anchorId: 'call-1',
          tool: 'shell',
          toolRaw: 'run_command',
          shell: 'echo 1',
          text: '',
          status: 'interrupted',
        },
        { id: 'a1', kind: 'assistant', anchorId: 'item-2', text: 'Continued cleanly.' },
      ],
      preCompactionHistory: [],
      abandonedBranches: [],
      subagents: [],
      tree: { leaves: ['a1'], chosenLeafId: 'a1', nodeCount: 3 },
      losses: [],
    };

    render(<TreeBar session={sessionWithInterrupted} />);
    expect(screen.queryByText(/未完成调用/)).toBeNull();

    render(<ChatView session={sessionWithInterrupted} />);
    expect(screen.queryByText(/未完成/)).toBeNull();
  });

  it('ToolCard displays compressed output and badge when compressedOutput.compressed is true, and toggles raw output cleanly', () => {
    const rawLines = Array.from({ length: 30 }, (_, i) => `raw line ${i + 1}`).join('\n') + '\nFULL_RAW_END_MARKER';
    render(
      <ToolCard
        item={{
          id: 'call-comp-1',
          kind: 'call',
          anchorId: 'call-comp-1',
          tool: 'shell',
          toolRaw: 'Bash',
          shell: 'pnpm test',
          text: '',
          input: '{"command":"pnpm test"}',
          status: 'ok',
          result: rawLines,
        }}
        compressedOutput={{
          text: 'PASS 12 tests\n... (omitted 28 lines)',
          compressed: true,
          originalLines: 31,
          keptLines: 2,
          engine: 'builtin',
        }}
      />,
    );

    expect(screen.getByText('已压缩 (builtin) · 31 → 2 行')).toBeTruthy();
    expect(screen.getByText(/PASS 12 tests/)).toBeTruthy();
    expect(screen.queryByText(/FULL_RAW_END_MARKER/)).toBeNull();

    const expandBtn = screen.getByRole('button', { name: '展开原文' });
    fireEvent.click(expandBtn);

    expect(screen.getByText(/FULL_RAW_END_MARKER/)).toBeTruthy();
    const collapseBtn = screen.getByRole('button', { name: '收起压缩视图' });
    fireEvent.click(collapseBtn);

    expect(screen.queryByText(/FULL_RAW_END_MARKER/)).toBeNull();
    expect(screen.getByText(/PASS 12 tests/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '展开原文' })).toBeTruthy();
  });

  it('ToolCard resets expanded state when item.id or item.anchorId changes at the same DOM slot', () => {
    const firstItem = {
      id: 'item-a',
      kind: 'call' as const,
      anchorId: 'call-a',
      tool: 'shell' as const,
      toolRaw: 'Bash',
      shell: 'echo a',
      text: '',
      status: 'ok' as const,
      result: 'LINE_A_1\nLINE_A_2\nLINE_A_3\nLINE_A_4\nLINE_A_5\nLINE_A_6\nRAW_A_END',
    };
    const secondItem = {
      id: 'item-b',
      kind: 'call' as const,
      anchorId: 'call-b',
      tool: 'shell' as const,
      toolRaw: 'Bash',
      shell: 'echo b',
      text: '',
      status: 'ok' as const,
      result: 'LINE_B_1\nLINE_B_2\nLINE_B_3\nLINE_B_4\nLINE_B_5\nLINE_B_6\nRAW_B_END',
    };

    const { rerender } = render(<ToolCard item={firstItem} />);
    expect(screen.queryByText('原始输出 (Output)')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '展开原始输出' }));
    expect(screen.getByText('原始输出 (Output)')).toBeTruthy();
    expect(screen.getByText(/RAW_A_END/)).toBeTruthy();

    rerender(<ToolCard item={secondItem} />);
    expect(screen.queryByText('原始输出 (Output)')).toBeNull();
    expect(screen.queryByText(/RAW_B_END/)).toBeNull();
    expect(screen.getByRole('button', { name: '展开原始输出' })).toBeTruthy();
  });

  it('App opens SettingsModal via ⚙ 设置, displays RTK detection status, saves config via PUT /api/config, and reloads session detail', async () => {
    const sessions = makeSessionSummaries();
    let detailFetchCount = 0;
    let savedPayload: unknown = null;

    const currentConfig = {
      export: {
        detail: 'standard',
        profile: {
          preset: 'standard',
          toolCalls: 'all',
          toolOutputs: 'compressed',
          includeFailedCalls: true,
          includeThinking: false,
          includeNotices: true,
          onlyFinalAssistant: false,
        },
        rawOutputs: false,
      },
      compressor: {
        mode: 'builtin',
        rtkPath: 'rtk',
        minLinesForRtk: 20,
        timeoutMs: 3000,
        externalCommand: [],
      },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === '/api/config' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            config: currentConfig,
            rtk: { available: false, path: 'rtk' },
          }),
          { status: 200 },
        );
      }

      if (url === '/api/config' && init?.method === 'PUT') {
        savedPayload = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            config: savedPayload,
            rtk: { available: true, path: 'rtk', version: '0.9.1' },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/plugins')) {
        return new Response(JSON.stringify({ plugins: [], loadErrors: [] }), { status: 200 });
      }

      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        detailFetchCount++;
        const detail = makeRichNormalizedSession();
        const compressedText =
          detailFetchCount > 1 ? 'RTK_COMPRESSED_AFTER_SAVE' : 'BUILTIN_COMPRESSED_INITIAL';
        return new Response(
          JSON.stringify({
            session: detail,
            mainMd: '# Session\n',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: {
                leaves: ['m5'],
                chosenLeafId: 'm5',
                branchCount: 0,
                compactionCount: 1,
              },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
            compressedOutputs: {
              'call-1': {
                text: compressedText,
                compressed: true,
                originalLines: 21,
                keptLines: 1,
                engine: detailFetchCount > 1 ? 'rtk-log' : 'builtin',
              },
            },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Run the auth test suite and fix the failing assertion.')).toBeTruthy();
      expect(screen.getByText(/BUILTIN_COMPRESSED_INITIAL/)).toBeTruthy();
    });
    expect(detailFetchCount).toBe(1);

    // Open settings modal
    fireEvent.click(screen.getByRole('button', { name: /设置/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeTruthy();
    expect(screen.getByText(/未检测到本地 rtk/)).toBeTruthy();

    // Change compressor mode and advanced toolOutputs to raw (which makes preset 'custom')
    fireEvent.change(screen.getByLabelText('压缩器模式'), { target: { value: 'rtk-log' } });
    fireEvent.change(screen.getByLabelText('工具输出方式'), { target: { value: 'raw' } });
    expect((screen.getByLabelText('默认导出详细度') as HTMLSelectElement).value).toBe('custom');

    // Save settings
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    expect(savedPayload).toEqual({
      export: {
        detail: 'custom',
        profile: {
          preset: 'custom',
          toolCalls: 'all',
          toolOutputs: 'raw',
          includeFailedCalls: true,
          includeThinking: false,
          includeNotices: true,
          onlyFinalAssistant: false,
        },
        rawOutputs: true,
      },
      compressor: {
        mode: 'rtk-log',
        rtkPath: 'rtk',
        minLinesForRtk: 20,
        timeoutMs: 3000,
        externalCommand: [],
      },
    });

    await waitFor(() => {
      expect(detailFetchCount).toBe(2);
      expect(screen.getByText(/RTK_COMPRESSED_AFTER_SAVE/)).toBeTruthy();
    });

    const detailSelect = screen.getByLabelText('导出详细度') as HTMLSelectElement;
    expect(detailSelect.value).toBe('custom');

    // Re-open settings modal: shows detected RTK version + external command field + Escape close
    fireEvent.click(screen.getByRole('button', { name: /设置/ }));
    await screen.findByRole('dialog');
    expect(screen.getByText(/✓ 已检测到本地 RTK/)).toBeTruthy();
    expect(screen.getByText(/0\.9\.1/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('压缩器模式'), { target: { value: 'external' } });
    expect(screen.getByLabelText('外部命令')).toBeTruthy();
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  it('App renders 导出详细度 selector without 导出原文 checkbox, links detail changes live to Markdown preview, and sends detail on export', async () => {
    const sessions = makeSessionSummaries();
    const detailSession = makeRichNormalizedSession();
    const detailUrls: string[] = [];
    const exportBodies: Array<Record<string, unknown>> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === '/api/config') {
        return new Response(
          JSON.stringify({
            config: {
              export: {
                detail: 'standard',
                profile: {
                  preset: 'standard',
                  toolCalls: 'all',
                  toolOutputs: 'compressed',
                  includeFailedCalls: true,
                  includeThinking: false,
                  includeNotices: true,
                  onlyFinalAssistant: false,
                },
                rawOutputs: false,
              },
              compressor: {
                mode: 'builtin',
                rtkPath: 'rtk',
                minLinesForRtk: 20,
                timeoutMs: 3000,
                externalCommand: [],
              },
            },
            rtk: { available: false, path: 'rtk' },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/plugins')) {
        return new Response(JSON.stringify({ plugins: [], loadErrors: [] }), { status: 200 });
      }

      if (url.startsWith('/api/sessions/claude-code/sess-claude-1/export') && init?.method === 'POST') {
        exportBodies.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({
            exportDir: '/tmp/exports/claude-sess-1',
            mainMdPath: '/tmp/exports/claude-sess-1/main.md',
            historyFullMdPath: '/tmp/exports/claude-sess-1/history-full.md',
            manifestPath: '/tmp/exports/claude-sess-1/manifest.json',
            prompt: 'PROMPT',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: {
                leaves: ['m5'],
                chosenLeafId: 'm5',
                branchCount: 0,
                compactionCount: 1,
              },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
            verify: { ok: true, checks: [] },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        detailUrls.push(url);
        const parsed = new URL(url, 'http://127.0.0.1');
        const detailParam = parsed.searchParams.get('detail');
        const mainMd =
          detailParam === 'conversation'
            ? '# Conversation Only Preview\n\nClean user + final reply.'
            : '# Standard Preview\n\nIncludes tool calls.';
        return new Response(
          JSON.stringify({
            session: detailSession,
            mainMd,
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: {
                leaves: ['m5'],
                chosenLeafId: 'm5',
                branchCount: 0,
                compactionCount: 1,
              },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '导出到共享目录' })).toBeTruthy();
      expect(screen.getByText('Run the auth test suite and fix the failing assertion.')).toBeTruthy();
    });

    // Header renders 导出详细度 selector and does NOT render 导出原文 checkbox
    expect(screen.queryByLabelText(/导出原文/)).toBeNull();
    const detailSelect = screen.getByLabelText('导出详细度') as HTMLSelectElement;
    expect(detailSelect.value).toBe('standard');

    // Switch to Markdown preview and verify initial preview content
    fireEvent.click(screen.getByRole('button', { name: 'Markdown 预览' }));
    expect(screen.getByText(/# Standard Preview/)).toBeTruthy();

    // Switch detail selector to conversation -> fetches ?detail=conversation silently and updates Markdown Preview live
    fireEvent.change(detailSelect, { target: { value: 'conversation' } });
    expect(detailSelect.value).toBe('conversation');
    // Silent reload should NOT flash the loading blank state
    expect(screen.queryByText('加载会话详情中…')).toBeNull();

    await waitFor(() => {
      expect(detailUrls).toContain('/api/sessions/claude-code/sess-claude-1?detail=conversation');
      expect(screen.getByText(/# Conversation Only Preview/)).toBeTruthy();
    });

    // Clicking 导出到共享目录 sends { detail: 'conversation' }
    fireEvent.click(screen.getByRole('button', { name: '导出到共享目录' }));
    await waitFor(() => {
      expect(exportBodies.length).toBe(1);
    });
    expect(exportBodies[0]).toEqual({ detail: 'conversation' });
  });

  it('SettingsModal switches default detail preset and toggles advanced switches into custom mode', async () => {
    const sessions = makeSessionSummaries();
    const detailSession = makeRichNormalizedSession();
    const savedConfigs: unknown[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url === '/api/config' && (!init?.method || init.method === 'GET')) {
        return new Response(
          JSON.stringify({
            config: {
              export: {
                detail: 'standard',
                profile: {
                  preset: 'standard',
                  toolCalls: 'all',
                  toolOutputs: 'compressed',
                  includeFailedCalls: true,
                  includeThinking: false,
                  includeNotices: true,
                  onlyFinalAssistant: false,
                },
                rawOutputs: false,
              },
              compressor: {
                mode: 'builtin',
                rtkPath: 'rtk',
                minLinesForRtk: 20,
                timeoutMs: 3000,
                externalCommand: [],
              },
            },
            rtk: { available: false, path: 'rtk' },
          }),
          { status: 200 },
        );
      }

      if (url === '/api/config' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        savedConfigs.push(body);
        return new Response(
          JSON.stringify({
            config: body,
            rtk: { available: false, path: 'rtk' },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/plugins')) {
        return new Response(JSON.stringify({ plugins: [], loadErrors: [] }), { status: 200 });
      }

      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        return new Response(
          JSON.stringify({
            session: detailSession,
            mainMd: '# Session\n',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: {
                leaves: ['m5'],
                chosenLeafId: 'm5',
                branchCount: 0,
                compactionCount: 1,
              },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
          }),
          { status: 200 },
        );
      }

      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }

      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /设置/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /设置/ }));
    await screen.findByRole('dialog');

    const presetSelect = screen.getByLabelText('默认导出详细度') as HTMLSelectElement;
    const toolCallsSelect = screen.getByLabelText('工具调用过滤') as HTMLSelectElement;
    const toolOutputsSelect = screen.getByLabelText('工具输出方式') as HTMLSelectElement;
    const failedCallsCheckbox = screen.getByLabelText('保留失败/中断调用') as HTMLInputElement;
    const thinkingCheckbox = screen.getByLabelText('保留思考内容') as HTMLInputElement;
    const noticesCheckbox = screen.getByLabelText('保留系统记录 (Notice)') as HTMLInputElement;
    const onlyFinalCheckbox = screen.getByLabelText('仅保留每轮最终回复') as HTMLInputElement;

    // Switching preset to 'clean' immediately updates all 6 atomic switches
    fireEvent.change(presetSelect, { target: { value: 'clean' } });
    expect(toolCallsSelect.value).toBe('effective');
    expect(toolOutputsSelect.value).toBe('compressed');
    expect(failedCallsCheckbox.checked).toBe(false);
    expect(thinkingCheckbox.checked).toBe(false);
    expect(noticesCheckbox.checked).toBe(false);
    expect(onlyFinalCheckbox.checked).toBe(false);

    // Save 'clean' preset
    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => {
      expect(savedConfigs.length).toBe(1);
    });
    expect(savedConfigs[0]).toMatchObject({
      export: {
        detail: 'clean',
        profile: {
          preset: 'clean',
          toolCalls: 'effective',
          toolOutputs: 'compressed',
          includeFailedCalls: false,
          includeThinking: false,
          includeNotices: false,
          onlyFinalAssistant: false,
        },
        rawOutputs: false,
      },
    });

    await waitFor(() => {
      expect((screen.getByLabelText('导出详细度') as HTMLSelectElement).value).toBe('clean');
    });

    // Re-open settings and toggle an advanced switch (turning it into 'custom')
    fireEvent.click(screen.getByRole('button', { name: /设置/ }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByLabelText('保留思考内容'));
    expect((screen.getByLabelText('默认导出详细度') as HTMLSelectElement).value).toBe('custom');

    fireEvent.click(screen.getByRole('button', { name: '保存设置' }));
    await waitFor(() => {
      expect(savedConfigs.length).toBe(2);
    });
    expect(savedConfigs[1]).toMatchObject({
      export: {
        detail: 'custom',
        profile: {
          preset: 'custom',
          toolCalls: 'effective',
          toolOutputs: 'compressed',
          includeFailedCalls: false,
          includeThinking: true,
          includeNotices: false,
          onlyFinalAssistant: false,
        },
        rawOutputs: false,
      },
    });
  });

  it('opens TargetBindingModal, binds 1-to-1 partner via PUT /api/bindings, and displays .incremental-bar with match tier and skipped turns summary', async () => {
    const sessions = makeSessionSummaries();
    const detailSession = makeRichNormalizedSession();
    const bindingRequests: Array<{ method: string; body?: unknown }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.startsWith('/api/plugins')) {
        return new Response(JSON.stringify({ plugins: [], loadErrors: [] }), { status: 200 });
      }
      if (url.startsWith('/api/config')) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      }
      if (url.startsWith('/api/bindings')) {
        const method = init?.method ?? 'GET';
        if (method === 'PUT') {
          const body = JSON.parse(String(init?.body));
          bindingRequests.push({ method, body });
          return new Response(
            JSON.stringify({
              binding: {
                id: 1,
                agentA: body.agentA,
                sessionA: body.sessionA,
                agentB: body.agentB,
                sessionB: body.sessionB,
                createdAt: '2026-12-17T01:00:00Z',
                updatedAt: '2026-12-17T01:00:00Z',
              },
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ bindings: [] }), { status: 200 });
      }
      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        const parsed = new URL(url, 'http://127.0.0.1');
        const targetAgent = parsed.searchParams.get('targetAgent');
        const targetSessionId = parsed.searchParams.get('targetSessionId');
        const mode = parsed.searchParams.get('mode');
        const isIncremental = targetAgent === 'codex' && targetSessionId === 'sess-codex-2' && mode !== 'full';

        return new Response(
          JSON.stringify({
            session: detailSession,
            mainMd: isIncremental ? '# Incremental Preview (Turn 3..4)\n' : '# Full Preview\n',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: { leaves: ['m5'], chosenLeafId: 'm5', branchCount: 0, compactionCount: 1 },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
            ...(isIncremental
              ? {
                  intersection: {
                    tier: 'stamp-db',
                    found: true,
                    cutTurnIndex: 2,
                    sinceTurn: 3,
                    totalSourceTurns: 4,
                    matchedHandoffId: 'hoff-123',
                    intermediateHops: [],
                    reason: 'Matched stamp in DB',
                    sourceTurns: [
                      { turnIndex: 1, anchorId: 'u-1', userPreview: 'Init auth' },
                      { turnIndex: 2, anchorId: 'u-2', userPreview: 'Add JWT check' },
                      { turnIndex: 3, anchorId: 'u-3', userPreview: 'Fix auth test suite' },
                      { turnIndex: 4, anchorId: 'u-4', userPreview: 'Clean up middleware' },
                    ],
                  },
                }
              : {}),
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /目标\/绑定/ })).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /目标\/绑定/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toBeTruthy();

    // Candidate list excludes source session and includes codex session
    const candidateBtn = within(dialog).getByRole('button', { name: /Refactor database pool/ });
    fireEvent.click(candidateBtn);

    fireEvent.click(screen.getByRole('button', { name: '绑定为 1 对 1 搭档' }));

    await waitFor(() => {
      expect(bindingRequests.length).toBe(1);
    });
    expect(bindingRequests[0]).toEqual({
      method: 'PUT',
      body: {
        agentA: 'claude-code',
        sessionA: 'sess-claude-1',
        agentB: 'codex',
        sessionB: 'sess-codex-2',
      },
    });

    await waitFor(() => {
      expect(screen.getByText('✓ Stamp 精确匹配')).toBeTruthy();
      expect(screen.getByText(/跳过前 2 轮，导出第 3–4 轮/)).toBeTruthy();
      expect(screen.getByText('已绑定')).toBeTruthy();
    });
  });

  it('updates Markdown Preview live when changing 起始轮次 and switches to mode=full on 改用全量导出', async () => {
    const sessions = makeSessionSummaries();
    const detailSession = makeRichNormalizedSession();
    const detailUrls: string[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.startsWith('/api/plugins')) {
        return new Response(JSON.stringify({ plugins: [], loadErrors: [] }), { status: 200 });
      }
      if (url.startsWith('/api/config')) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      }
      if (url.startsWith('/api/bindings')) {
        return new Response(JSON.stringify({ bindings: [] }), { status: 200 });
      }
      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        detailUrls.push(url);
        const parsed = new URL(url, 'http://127.0.0.1');
        const mode = parsed.searchParams.get('mode');
        const sinceTurnParam = parsed.searchParams.get('sinceTurn');
        const targetAgent = parsed.searchParams.get('targetAgent');

        let mainMd = '# Full Session Preview\n';
        if (targetAgent === 'codex' && mode !== 'full') {
          mainMd =
            sinceTurnParam === '2'
              ? '# Live Preview Since Turn 2\n'
              : '# Live Preview Since Turn 3\n';
        } else if (mode === 'full') {
          mainMd = '# Switched To Full Export Preview\n';
        }

        const effectiveSince = sinceTurnParam ? Number(sinceTurnParam) : 3;
        return new Response(
          JSON.stringify({
            session: detailSession,
            mainMd,
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: { leaves: ['m5'], chosenLeafId: 'm5', branchCount: 0, compactionCount: 1 },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
            ...(targetAgent === 'codex' && mode !== 'full'
              ? {
                  intersection: {
                    tier: sinceTurnParam ? 'manual' : 'stamp-db',
                    found: true,
                    cutTurnIndex: effectiveSince - 1,
                    sinceTurn: effectiveSince,
                    totalSourceTurns: 4,
                    intermediateHops: [],
                    reason: sinceTurnParam ? 'Manual override' : 'Matched stamp',
                    sourceTurns: [
                      { turnIndex: 1, anchorId: 'u-1', userPreview: 'Init auth' },
                      { turnIndex: 2, anchorId: 'u-2', userPreview: 'Add JWT check' },
                      { turnIndex: 3, anchorId: 'u-3', userPreview: 'Fix auth test suite' },
                      { turnIndex: 4, anchorId: 'u-4', userPreview: 'Clean up middleware' },
                    ],
                  },
                }
              : {}),
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /目标\/绑定/ })).toBeTruthy();
    });

    // Pick target without binding
    fireEvent.click(screen.getByRole('button', { name: /目标\/绑定/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: /Refactor database pool/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '仅本次增量到此会话' }));

    await waitFor(() => {
      expect(screen.getByLabelText('起始轮次')).toBeTruthy();
    });

    // Switch to Markdown preview
    fireEvent.click(screen.getByRole('button', { name: 'Markdown 预览' }));
    expect(screen.getByText(/# Live Preview Since Turn 3/)).toBeTruthy();

    // Change 起始轮次 to Turn 2
    const sinceSelect = screen.getByLabelText('起始轮次') as HTMLSelectElement;
    fireEvent.change(sinceSelect, { target: { value: '2' } });

    await waitFor(() => {
      expect(detailUrls.some((u) => u.includes('sinceTurn=2'))).toBe(true);
      expect(screen.getByText(/# Live Preview Since Turn 2/)).toBeTruthy();
      expect(screen.getByText('✎ 手动断点')).toBeTruthy();
    });

    // Switch to full mode via 改用全量导出
    fireEvent.click(screen.getByRole('button', { name: '改用全量导出' }));
    await waitFor(() => {
      expect(detailUrls.some((u) => u.includes('mode=full'))).toBe(true);
      expect(screen.getByText(/# Switched To Full Export Preview/)).toBeTruthy();
      expect(screen.getByText('当前已切换为全量导出（不截断历史）')).toBeTruthy();
    });
  });

  it('sends targetAgent, targetSessionId, mode, and sinceTurn to POST /api/sessions/:agent/:id/export', async () => {
    const sessions = makeSessionSummaries();
    const detailSession = makeRichNormalizedSession();
    const exportBodies: unknown[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();

      if (url.startsWith('/api/plugins')) {
        return new Response(JSON.stringify({ plugins: [], loadErrors: [] }), { status: 200 });
      }
      if (url.startsWith('/api/config')) {
        return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
      }
      if (url.startsWith('/api/bindings')) {
        return new Response(
          JSON.stringify({
            bindings: [
              {
                id: 7,
                agentA: 'claude-code',
                sessionA: 'sess-claude-1',
                agentB: 'codex',
                sessionB: 'sess-codex-2',
                createdAt: '2026-12-17T01:00:00Z',
                updatedAt: '2026-12-17T01:00:00Z',
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/sessions/claude-code/sess-claude-1/export') && init?.method === 'POST') {
        exportBodies.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({
            exportDir: '/tmp/exports/inc-1',
            mainMdPath: '/tmp/exports/inc-1/main.md',
            historyFullMdPath: '/tmp/exports/inc-1/history-full.md',
            manifestPath: '/tmp/exports/inc-1/manifest.json',
            prompt: 'INC_PROMPT',
            handoffId: 'hoff-999',
            mode: 'incremental',
            cutTurnIndex: 1,
            sinceTurn: 2,
            matchedTier: 'manual',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: { leaves: ['m5'], chosenLeafId: 'm5', branchCount: 0, compactionCount: 1 },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
            verify: { ok: true, checks: [] },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/sessions/claude-code/sess-claude-1')) {
        const parsed = new URL(url, 'http://127.0.0.1');
        const targetAgent = parsed.searchParams.get('targetAgent');
        const sinceTurnParam = parsed.searchParams.get('sinceTurn');
        const effectiveSince = sinceTurnParam ? Number(sinceTurnParam) : 3;
        return new Response(
          JSON.stringify({
            session: detailSession,
            mainMd: '# Bound Preview\n',
            manifest: {
              format: 'agent-handoff/1',
              exportedAt: '2026-12-07T08:10:00Z',
              source: {
                agent: 'claude-code',
                sessionId: 'sess-claude-1',
                path: '/tmp/claude-1.jsonl',
                cwd: '/workspace/app-alpha',
                parserVersion: '1.0.0',
              },
              tree: { leaves: ['m5'], chosenLeafId: 'm5', branchCount: 0, compactionCount: 1 },
              subagents: [],
              losses: [],
              verify: { ok: true, checks: [] },
            },
            ...(targetAgent === 'codex'
              ? {
                  intersection: {
                    tier: sinceTurnParam ? 'manual' : 'stamp-db',
                    found: true,
                    cutTurnIndex: effectiveSince - 1,
                    sinceTurn: effectiveSince,
                    totalSourceTurns: 4,
                    intermediateHops: [],
                    reason: 'Matched',
                    sourceTurns: [
                      { turnIndex: 1, anchorId: 'u-1', userPreview: 'Init auth' },
                      { turnIndex: 2, anchorId: 'u-2', userPreview: 'Add JWT check' },
                      { turnIndex: 3, anchorId: 'u-3', userPreview: 'Fix auth test suite' },
                      { turnIndex: 4, anchorId: 'u-4', userPreview: 'Clean up middleware' },
                    ],
                  },
                }
              : {}),
          }),
          { status: 200 },
        );
      }
      if (url.startsWith('/api/sessions')) {
        return new Response(JSON.stringify({ sessions }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    });

    vi.stubGlobal('fetch', fetchMock);
    render(<App />);

    // Auto-activated binding loads incremental preview immediately
    await waitFor(() => {
      expect(screen.getByLabelText('起始轮次')).toBeTruthy();
      expect(screen.getByText('✓ Stamp 精确匹配')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('起始轮次'), { target: { value: '2' } });
    await waitFor(() => {
      expect(screen.getByText('✎ 手动断点')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: '导出到共享目录' }));
    await waitFor(() => {
      expect(exportBodies.length).toBe(1);
      expect(screen.getByText('增量 · 第 2 轮起')).toBeTruthy();
    });

    expect(exportBodies[0]).toEqual({
      detail: 'standard',
      targetAgent: 'codex',
      targetSessionId: 'sess-codex-2',
      mode: 'incremental',
      sinceTurn: 2,
    });
  });
});
