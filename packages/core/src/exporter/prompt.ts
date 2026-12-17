import { formatHandoffStamp } from '../handoff/stamp.js';

export interface HandoffPromptInput {
  agent: string;
  cwd: string;
  exportDir: string;
  subagentCount: number;
  hasCompaction: boolean;
  handoffId?: string;
  sourceSessionId?: string;
  startTurn?: number;
  endTurn?: number;
  parentHandoffId?: string;
  mode?: 'full' | 'incremental';
  targetAgent?: string;
  cutTurnIndex?: number;
  intermediateAgents?: string[];
}

/**
 * Generates a paste-and-go handoff prompt for the target coding agent.
 */
export function buildHandoffPrompt(input: HandoffPromptInput): string {
  const baseDir = input.exportDir.replace(/[\\/]+$/, '');
  const mainMdPath = `${baseDir}/main.md`;
  const historyFullMdPath = `${baseDir}/history-full.md`;
  const subagentsDir = `${baseDir}/subagents/`;

  const compactionNote = input.hasCompaction
    ? '（本会话包含历史压缩点，请特别留意 `#compact-N` 锚点）'
    : '';
  const subagentNote =
    input.subagentCount > 0
      ? `（本次导出包含 ${input.subagentCount} 个一级子代理）`
      : '';

  const isIncremental = input.mode === 'incremental';
  const cutTurn = input.cutTurnIndex ?? 0;
  const startTurn = input.startTurn ?? (isIncremental ? cutTurn + 1 : 1);
  const endTurn = input.endTurn ?? startTurn;

  const introLine = isIncremental
    ? `以下是一份从 ${input.agent} 导出的增量会话交接包（仅包含 Turn ${startTurn}..${endTurn} 的新增进展${
        input.intermediateAgents && input.intermediateAgents.length > 0
          ? `，并已自动合并来自 ${input.intermediateAgents.join('、')} 的中间跳新增进展`
          : ''
      }；Turn 1..${cutTurn} 的已有上下文已在你的${input.targetAgent ? ` ${input.targetAgent} ` : ''}当前会话中）。`
    : `以下是一份从 ${input.agent} 导出的本地会话交接包。`;

  const lines = [
    introLine,
    '',
    '执行模式：请直接接手并继续推进最后一条未完成的请求（不要只做总结）。',
    '',
    `- 原始工作目录：${input.cwd}（请基于此目录继续操作；若路径不存在请先告知我）`,
    isIncremental
      ? `- 增量主会话入口：${mainMdPath}（已跳过重复前缀，仅含新增/合并进展）`
      : `- 主会话入口：${mainMdPath}（当前有效主链，工具输出已做确定性精简）`,
    `- 历史全量与未精简命令输出：${historyFullMdPath}${compactionNote}`,
    '  - 如在 main.md 中看到【压缩点】或被折叠的命令/读文件输出，main.md 已附带 `[R001 | L12-L18]` 引用编号与精确行号区间（及 `#compact-1`、`#call-08` 锚点），可直接按行号精准跳转读取 history-full.md 对应片段，无需通读全文。',
    `- 子代理历史：${subagentsDir}${subagentNote}（每个子代理目录与主会话同构，包含自己的 main.md、history-full.md 与子子代理；按 main.md 中的索引表按需查阅）`,
    '- 若你已接入 agent-handoff MCP，也可直接调用 read_supplement 按锚点或关键词精准查询历史与子代理内容。',
    '- 注意事项：文档中的工具名属于源 Agent，不是你的工具；标有【⚠️ 未完成】的调用没有记录到结果，请勿假设其成功或失败。',
    '',
    `请先读取 ${mainMdPath}，确认当前进度与最后一条未完成诉求后直接继续执行。`,
  ];

  if (input.handoffId && input.sourceSessionId) {
    lines.push(
      '',
      formatHandoffStamp({
        handoffId: input.handoffId,
        sourceAgent: input.agent,
        sourceSessionId: input.sourceSessionId,
        startTurn,
        endTurn,
        ...(input.parentHandoffId !== undefined ? { parentHandoffId: input.parentHandoffId } : {}),
      }),
    );
  }

  return lines.join('\n');
}
