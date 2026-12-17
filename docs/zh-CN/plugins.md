[English](../en/plugins.md) | **简体中文** · [← 返回首页](../../README.zh-CN.md)

# 适配器矩阵与外部插件开发指南

`agent-handoff` 采用严格的**解析与核心解耦**架构：所有内置适配器与外部 JS 插件共用同一套 `AgentPlugin` 契约，仅负责将异构本地存储只读解析为标准原始图谱 `RawSessionGraph`。

---

## 1. 8 个内置适配器默认路径与能力矩阵

所有内置适配器均位于 `packages/adapters`，并在 `createBuiltinPlugins()` 中按规范顺序注册：

| 适配器 ID | 显示名称 | 默认探测路径 / 环境变量 | 读取方式与文件格式 | 特色能力与约束说明 |
| --- | --- | --- | --- | --- |
| `antigravity` | **Antigravity** | `~/.gemini/antigravity`<br>`~/.gemini/antigravity-cli` | `.system_generated/logs/transcript*.jsonl` + `conversation_summaries.db` (只读 SQLite) | `ERROR_MESSAGE` 失败工具对账；规避 `conversations_fts` 64 位纳秒时间戳溢出 |
| `codex` | **Codex CLI** | `~/.codex/sessions`（同时扫描 `archived_sessions/`） | `.jsonl` 与 `.jsonl.zst`（`zstd` 流式解压）+ `state_5.sqlite` | 仅采纳每个文件首条 `session_meta` 区分父子 Rollout；识别加密压缩并如实记入 `losses` |
| `workbuddy` | **WorkBuddy** | `~/.workbuddy/projects`（支持 `WORKBUDDY_CONFIG_DIR`）与 `~/.workbuddy-ai/projects` | OpenAI Agents SDK JSONL + 侧边栏快照 | 基于 `parentId` 树保留重发分叉；桥接 `<cb_summary>`；识别临时目录归入未分组 |
| `dsh` | **DeepSeek Harness** | `~/.dsh/sessions` + `~/.dsh/storages/workspace.json` | v4 与旧版 JSONL / `.zstd` | 兼容 `data.message` 嵌套结构、`shadowedRange` 压缩分段与 `subagent/catalog` |
| `codebuddy` | **CodeBuddy** | `~/.codebuddy/projects`（支持 `CODEBUDDY_CONFIG_DIR`） | 与 WorkBuddy 共用 OpenAI Agents SDK JSONL 引擎 | 通过 `idPrefix` 隔离会话 ID，支持多层 `<cb_summary>` 与子代理图谱 |
| `claude` | **Claude Code** | `~/.claude/projects` | 层级项目 JSONL + `subagents/` JSONL | 还原多层压缩边界、`forkedFrom` 分支以及 `Agent`/`Task` 工具与子代理关联 |
| `opencode` | **OpenCode** | `$XDG_DATA_HOME/opencode` 或 `~/.local/share/opencode` | `opencode.db` (SQLite v1/v2) + 旧版 `storage/` JSON | 优先只读查询 SQLite，不存在时回退至 JSON 存储；支持子会话树 |
| `pi` | **Pi** | `~/.pi/agent`（优先读取 `sessions/`） | JSONL | 支持 `compaction` / `branch_summary` 与 `shadowedRange` 尾部保留 |

### 适配器实现铁律（Steps 1–2 Only）

- **只读不写：** 打开 SQLite 必须传入 `{ readOnly: true }` 并在 `finally` 中关闭；绝不创建锁文件或修改源数据目录。
- **容错隔离：** 损坏的 JSONL 行、截断的 `.zst` 压缩帧或缺失的目录绝不能抛异常中断全局扫描，应当安全跳过并记入 `RawSessionGraph.losses`。
- **只做 Steps 1–2：** 对话树主链回溯、废弃分支分离、压缩点俄罗斯套娃嵌套、`interrupted` vs `pending` 调用对账、子代理状态判定以及内容压缩均由 `packages/core` 的第 3–7 步管线统一处理，适配器无需重复实现。

---

## 2. `AgentPlugin` 接口规范

无论是内置适配器还是外部插件，在加载边界都会经过 `AgentPluginSchema.safeParse(...)` 校验（保留原始对象及其 `this` 绑定）：

```ts
export interface AgentPlugin {
  /** 唯一适配器 ID（如 "my-agent"，用于 CLI <agent>:<sessionId> 前缀） */
  id: string;
  /** 在 UI 与 CLI 中展示的名称 */
  displayName: string;
  /** 语义化版本号 */
  version: string;

  /** 快速探测本机是否存在该 Agent 的数据目录或数据库 */
  detect(): Promise<boolean>;

  /** 列出可展示的项目分组（无已知项目时可返回 []） */
  listProjects(): Promise<ProjectInfo[]>;

  /** 列出匹配过滤条件（cwd / query / limit）的会话摘要 */
  listSessions(opts?: ListOptions): Promise<SessionSummary[]>;

  /** 按 sessionId 解析完整会话为原始图谱 RawSessionGraph */
  parseSession(sessionId: string): Promise<RawSessionGraph>;
}
```

### 核心数据结构要点

1. **`ProjectInfo`**：`{ id, agent, name, rootPaths?, order? }`。只有真实属于已知工作区项目的会话才在 `SessionSummary` / `SessionMeta` 中填充 `projectId` 与 `projectName`；无法归属的会话请保持这两个字段为 `undefined`，核心层会自动将其归入 `未分组`。
2. **`RawSessionGraph`**：包含 `meta`（`agent`、`sessionId`、`cwd`、`sourcePath`、`parserVersion` 等必填字段）、`nodes: RawNode[]`，以及可选的 `subagents`、`usage`、`losses`。
3. **`RawNode`**：统一采用 6 种节点类型 `kind: 'user' | 'assistant' | 'call' | 'result' | 'notice' | 'compact'`：
   - 若工具调用与结果分开记录，通过相同的 `callId`（或顺序）配合 `kind: 'call'` + `kind: 'result'`（错误时设 `isError: true`）即可由核心管线自动配对并判定 `ok` / `error` / `pending` / `interrupted`；
   - 系统提示词、上下文注入与技能调用建议使用语义化 `notice` 前缀：`[系统提示词 · <label>]\n<body>`、`[上下文注入 · <label>]\n<body>` 或 `[技能调用 · <label>]\n<body>`；
   - 压缩节点（`kind: 'compact'`）通过 `compactSummary` 提供摘要，若源格式支持保留部分近期对话不被摘要覆盖，可设置 `compactShadowUntilId`。

---

## 3. 外部插件动态加载机制

`PluginRegistry` 会在启动时自动扫描 **`~/.agent-handoff/plugins/`**（可通过环境变量 `AGENT_HANDOFF_PLUGINS_DIR` 覆盖）：

- **支持的目录结构：**
  - 单文件插件：`*.mjs` 或 `*.js`（跳过以 `.` 开头的文件与 `node_modules`）；
  - 子目录包插件：子目录内含 `package.json`，解析其 `exports`（依次检查 `.` → `import` → `node` → `default`）或 `main` 字段，并通过 `path.relative` 校验防止入口路径逃逸出插件目录。
- **支持的导出方式：** 模块可以导出命名 `export const plugin = ...`、命名工厂函数 `export async function createPlugin() { ... }`，或 `export default ...`（直接导出插件对象或工厂对象）。
- **故障隔离：** 若某个外部插件语法错误、校验失败、抛出异常或 `id` 与已有插件冲突，`PluginRegistry` 会把错误收集到 `loadErrors` 中，**不会影响其他内置或外部插件正常工作**。

---

## 4. 完整极简外部 `.mjs` 插件示例

将以下文件保存为 `~/.agent-handoff/plugins/my-agent.mjs`（无需构建或编译步骤）：

```js
import { access, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DATA_DIR = path.join(os.homedir(), '.my-agent', 'sessions');

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export default {
  id: 'my-agent',
  displayName: 'My Custom Agent',
  version: '0.1.0',

  async detect() {
    return exists(DATA_DIR);
  },

  async listProjects() {
    return [];
  },

  async listSessions(opts = {}) {
    if (!(await exists(DATA_DIR))) return [];
    const entries = await readdir(DATA_DIR, { withFileTypes: true });
    const sessions = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      const fullPath = path.join(DATA_DIR, entry.name);
      try {
        const raw = JSON.parse(await readFile(fullPath, 'utf8'));
        const id = raw.id || entry.name.replace(/\.json$/, '');
        if (opts.cwd && raw.cwd !== opts.cwd) continue;
        if (opts.query && !`${id} ${raw.title || ''}`.toLowerCase().includes(opts.query.toLowerCase())) {
          continue;
        }
        sessions.push({
          id,
          agent: 'my-agent',
          title: raw.title || id,
          cwd: raw.cwd || '',
          sourcePath: fullPath,
          updatedAt: raw.updatedAt,
        });
      } catch {
        // 跳过损坏的单条文件，绝不阻塞整体发现
      }
    }

    return typeof opts.limit === 'number' ? sessions.slice(0, opts.limit) : sessions;
  },

  async parseSession(sessionId) {
    const filePath = path.join(DATA_DIR, `${sessionId}.json`);
    const raw = JSON.parse(await readFile(filePath, 'utf8'));

    const nodes = (raw.messages || []).map((msg, idx) => ({
      id: msg.id || `n-${idx + 1}`,
      parentId: idx > 0 ? (raw.messages[idx - 1].id || `n-${idx}`) : undefined,
      kind: msg.role === 'user' ? 'user' : 'assistant',
      time: msg.time,
      text: msg.content || '',
    }));

    return {
      meta: {
        agent: 'my-agent',
        sessionId,
        title: raw.title || sessionId,
        cwd: raw.cwd || '',
        sourcePath: filePath,
        parserVersion: '0.1.0',
      },
      nodes,
    };
  },
};
```

### 验证与测试建议

1. **即时探测验证：** 运行 `agent-handoff plugins`，确认输出列表中出现 `my-agent (My Custom Agent v0.1.0)` 且无 `Load errors`。
2. **完整管线试跑：** 运行 `agent-handoff list --agent my-agent` 与 `agent-handoff export my-agent:<sessionId> --print-prompt`，确认 `Verify: ok`。
3. **测试隔离：** 若准备向仓库贡献内置适配器，请使用最小化脱敏测试夹具（占位路径请使用 `/workspace/...` 或 `C:\Users\alice\...`），并在 `packages/adapters/test/<agent>.test.ts` 中覆盖损坏行、压缩点、子代理嵌套与增量提取场景，最后通过 `pnpm test` 与 `pnpm check:privacy` 验证。
