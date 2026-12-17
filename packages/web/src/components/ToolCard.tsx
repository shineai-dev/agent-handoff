import type { Item, NormalizedTool, SubagentSession, SubagentStatus } from '@agent-handoff/core';
import { useEffect, useState } from 'preact/hooks';
import type { CompressedOutputEntry } from '../api';

export interface LinkedSubagentButton {
  id: string;
  label: string;
  status: SubagentStatus;
}

export interface ToolCardProps {
  item: Item;
  linkedSubagent?: SubagentSession;
  linkedSubagents?: LinkedSubagentButton[];
  onOpenSubagent?: (subagentId: string) => void;
  highlighted?: boolean;
  compressedOutput?: CompressedOutputEntry;
}

function cleanAnchorId(anchorId?: string): string {
  return (anchorId ?? '').trim().replace(/^#/, '');
}

const TOOL_ICONS: Record<NormalizedTool, string> = {
  shell: '⌘',
  read: '📄',
  write: '✏️',
  edit: '🛠️',
  search: '🔍',
  other: '🔧',
};

function previewOutput(text: string): { preview: string; truncated: boolean } {
  const lines = text.split(/\r?\n/);
  const maxLines = 5;
  const maxChars = 280;
  let joined = lines.slice(0, maxLines).join('\n');
  let truncated = lines.length > maxLines;
  if (joined.length > maxChars) {
    joined = joined.slice(0, maxChars);
    truncated = true;
  }
  return {
    preview: truncated ? `${joined}\n…` : joined,
    truncated,
  };
}

function summarizeInput(item: Item): string | undefined {
  if (item.shell && item.shell.trim().length > 0) {
    return item.shell.trim();
  }
  if (item.input && item.input.trim().length > 0) {
    const trimmed = item.input.trim();
    return trimmed.length > 180 ? `${trimmed.slice(0, 180)}…` : trimmed;
  }
  return undefined;
}

/**
 * Structured card for tool / command invocations with concise preview and raw JSON/output toggle.
 */
export function ToolCard({
  item,
  linkedSubagent,
  linkedSubagents,
  onOpenSubagent,
  highlighted = false,
  compressedOutput,
}: ToolCardProps) {
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [item.id, item.anchorId]);

  const resolvedSubagents: LinkedSubagentButton[] = [];
  const seenSubIds = new Set<string>();
  if (linkedSubagents) {
    for (const sub of linkedSubagents) {
      if (!sub.id || seenSubIds.has(sub.id)) continue;
      seenSubIds.add(sub.id);
      resolvedSubagents.push(sub);
    }
  }
  if (linkedSubagent && !seenSubIds.has(linkedSubagent.id)) {
    seenSubIds.add(linkedSubagent.id);
    resolvedSubagents.push({
      id: linkedSubagent.id,
      label: linkedSubagent.role || linkedSubagent.id,
      status: linkedSubagent.status,
    });
  }

  const toolKind: NormalizedTool = item.tool ?? 'other';
  const icon = TOOL_ICONS[toolKind] ?? '🔧';
  const status = item.status ?? (item.kind === 'result' ? 'ok' : 'pending');
  const commandSummary = summarizeInput(item);
  const rawOutput = item.result ?? (item.kind === 'result' ? item.text : '') ?? '';
  const isCompressed = compressedOutput?.compressed === true;
  const { preview } = previewOutput(rawOutput);
  const hasInspectable = rawOutput.length > 0 || Boolean(item.input) || isCompressed;
  const anchorSlug = cleanAnchorId(item.anchorId) || item.id;
  const toggleLabel = isCompressed
    ? expanded
      ? '收起压缩视图'
      : '展开原文'
    : expanded
      ? '收起'
      : '展开原始输出';

  return (
    <div
      id={anchorSlug ? `call-anchor-${anchorSlug}` : undefined}
      class={`tool-card${highlighted ? ' tool-card--highlight' : ''}`}
    >
      <div class="tool-card-header">
        <div class="tool-card-title">
          <span>{icon}</span>
          <span class="pill">{toolKind}</span>
          {item.toolRaw ? <span>{item.toolRaw}</span> : null}
          {item.time ? <span class="pill">{item.time}</span> : null}
        </div>

        <div class="badge-row">
          {isCompressed ? (
            <span class="pill pill-compressed">
              {`已压缩 (${compressedOutput.engine}) · ${compressedOutput.originalLines} → ${compressedOutput.keptLines} 行`}
            </span>
          ) : null}
          {status === 'ok' ? (
            <span class="pill pill-ok">✓ ok</span>
          ) : status === 'error' ? (
            <span class="pill pill-err">✗ error</span>
          ) : status === 'interrupted' ? (
            <span class="pill pill-muted">⏹ 已中断</span>
          ) : (
            <span class="pill pill-warn">⚠️ 未完成</span>
          )}
          {hasInspectable ? (
            <button
              type="button"
              class="btn btn-sm"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {toggleLabel}
            </button>
          ) : null}
        </div>
      </div>

      {commandSummary ? <div class="tool-command">{commandSummary}</div> : null}

      {status === 'pending' ? (
        <div class="pending-warning">
          ⚠️ 未完成：此调用没有记录到返回结果（会话在此中断或仍在运行）。
        </div>
      ) : status === 'interrupted' ? (
        <div class="interrupted-note">
          ⏹ 已中断：该调用当时未返回结果，后续对话已继续。
        </div>
      ) : null}

      {!expanded && isCompressed ? (
        <pre class="tool-output">{compressedOutput.text}</pre>
      ) : !expanded && rawOutput.length > 0 ? (
        <pre class="tool-output">{preview}</pre>
      ) : null}

      {resolvedSubagents.length > 0 && onOpenSubagent ? (
        <div class="tool-card-subagent">
          {resolvedSubagents.map((sub) => (
            <button
              key={sub.id}
              type="button"
              class="btn btn-sm btn-primary tool-subagent-btn"
              onClick={() => onOpenSubagent(sub.id)}
              title={`状态: ${sub.status}`}
            >
              {`◌ 查看子代理 (${sub.label}) →`}
            </button>
          ))}
        </div>
      ) : null}

      {expanded ? (
        <div class="compact-history">
          {item.input ? (
            <div>
              <div class="session-card-meta">原始输入 (Input)</div>
              <pre class="tool-output">{item.input}</pre>
            </div>
          ) : null}
          {rawOutput.length > 0 ? (
            <div>
              <div class="session-card-meta">原始输出 (Output)</div>
              <pre class="tool-output">{rawOutput}</pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
