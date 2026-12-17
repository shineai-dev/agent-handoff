import type { NormalizedSession } from '@agent-handoff/core';
import { useState } from 'preact/hooks';

export interface TreeBarProps {
  session: NormalizedSession;
  onJumpSubagent?: (subagentId: string) => void;
  onJumpCompaction?: (segmentIndex: number) => void;
  onJumpBranch?: (branchIndex: number) => void;
}

/**
 * Collapsible structural overview bar displaying tree, fork, compaction, subagent, and pending-call counts,
 * with quick-jump navigation chips when expanded.
 */
export function TreeBar({
  session,
  onJumpSubagent,
  onJumpCompaction,
  onJumpBranch,
}: TreeBarProps) {
  const [expanded, setExpanded] = useState(false);

  const pendingCalls = session.mainChain.filter(
    (item) => item.kind === 'call' && (item.status ?? 'pending') === 'pending',
  ).length;
  const compactions = session.preCompactionHistory;
  const compactionCount = compactions.length;
  const branches = session.abandonedBranches;
  const abandonedCount = branches.length;
  const subagents = session.subagents;

  return (
    <section class="tree-bar" aria-label="会话结构概览">
      <div class="tree-bar-summary">
        <div class="badge-row">
          <span class="pill">
            叶子: <span class="mono">{session.tree.chosenLeafId}</span> ({session.tree.nodeCount} 节点)
          </span>
          {session.meta.forkOf ? (
            <span class="pill">⑂ forkOf: {session.meta.forkOf}</span>
          ) : null}
          {session.meta.branchOf ? (
            <span class="pill">⑂ branchOf: {session.meta.branchOf}</span>
          ) : null}
          {abandonedCount > 0 ? (
            <span class="pill">⑂ {abandonedCount} 条放弃分支</span>
          ) : null}
          {compactionCount > 0 ? (
            <span class="pill">⊘ {compactionCount} 次压缩</span>
          ) : null}
          {pendingCalls > 0 ? (
            <span class="pill pill-warn">⚠ {pendingCalls} 个未完成调用</span>
          ) : null}
          {subagents.length > 0 ? (
            <span class="pill">◌ {subagents.length} 个子代理</span>
          ) : null}
        </div>
        <button
          type="button"
          class="btn btn-sm"
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? '收起结构' : '展开结构'}
        </button>
      </div>

      {expanded ? (
        <div class="tree-bar-details">
          <span class="pill">总叶子数: {session.tree.leaves.length}</span>
          {compactions.map((seg, idx) => {
            const index = seg.index ?? idx + 1;
            return (
              <button
                key={`compact-${index}`}
                type="button"
                class="btn btn-sm tree-jump-chip"
                onClick={() => onJumpCompaction?.(index)}
              >
                ⊘ 压缩点 #{index} ({seg.items.length} 条)
              </button>
            );
          })}
          {subagents.map((sub) => (
            <button
              key={`sub-${sub.id}`}
              type="button"
              class="btn btn-sm tree-jump-chip"
              onClick={() => onJumpSubagent?.(sub.id)}
            >
              ◌ {sub.role || sub.id} [{sub.status}]
            </button>
          ))}
          {branches.map((branch, idx) => {
            const index = idx + 1;
            return (
              <button
                key={`branch-${branch.id}`}
                type="button"
                class="btn btn-sm tree-jump-chip"
                onClick={() => onJumpBranch?.(index)}
              >
                ⑂ 分支 #{index} ({branch.messageCount} 条)
              </button>
            );
          })}
        </div>
      ) : null}
    </section>
  );
}
