[English](../en/mcp.md) | **简体中文** · [← 返回首页](../../README.zh-CN.md)

# MCP Server 接入指南

`agent-handoff` 内置基于 `@modelcontextprotocol/sdk` 实现的 **stdio MCP Server**，让编码 Agent 能够在不中断当前对话的情况下，直接按需检索其他本地 Agent 的会话、拉取 `main.md` 交接摘要、按锚点或行号精读 `history-full.md` 与递归子代理，或在本地磁盘生成交接包。

---

## 1. 工作原理与核心特性

- **零 `stdout` 污染：** `core`、`adapters` 与 `server` 层严格禁止向 `stdout` 打印任何日志或调试文本，确保 JSON-RPC over stdio 帧协议在任何宿主客户端中都不会损坏。
- **只读按需查询 + 显式导出：** `list_sessions`、`read_handoff` 与 `read_supplement` 均标记为 `readOnlyHint: true`，基于内存中的 `SessionCache` 提供响应，避免一次性把冗长的全量历史塞爆目标 Agent 的上下文窗口。
- **安全边界：** 仅解析本机适配器可读的本地会话并按 `main.md` → `history-full.md` / `subagents/` 分层返回内容，不执行任何会话文本中的 Shell 命令，也不联网。

启动命令：

```bash
agent-handoff mcp
# 如需指定默认导出根目录：
agent-handoff mcp --out /workspace/handoffs
```

> **提示：** 若未将 `@agent-handoff/cli` 全局链接，在客户端配置中可将 `command` 设为 `"node"`，`args` 设为 `["/path/to/agent-handoff/packages/cli/dist/index.js", "mcp"]`。

---

## 2. 主流客户端配置模板

### Claude Code

通过 CLI 一键添加全局或项目级 MCP Server：

```bash
claude mcp add agent-handoff -- agent-handoff mcp
```

或手动编辑 `.mcp.json`（项目级） / `~/.claude.json`（用户级）：

```json
{
  "mcpServers": {
    "agent-handoff": {
      "command": "agent-handoff",
      "args": ["mcp"]
    }
  }
}
```

### Codex CLI

编辑 `~/.codex/config.toml`：

```toml
[mcp_servers.agent-handoff]
command = "agent-handoff"
args = ["mcp"]
```

### Cursor / Windsurf / Antigravity

在客户端的 MCP 配置文件（如 `~/.cursor/mcp.json`、`~/.codeium/windsurf/mcp_config.json` 或 Antigravity MCP 设置）中添加：

```json
{
  "mcpServers": {
    "agent-handoff": {
      "command": "agent-handoff",
      "args": ["mcp"]
    }
  }
}
```

---

## 3. 工具参考（4 个内置 MCP 工具）

### 3.1 `list_sessions`（只读）

列出本机发现的 Agent 会话摘要列表（不解析完整会话正文，适合先定位目标 `sessionId`）。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `agent` | `string` | 否 | 按适配器 ID 过滤（如 `codex`、`claude`、`dsh`） |
| `cwd` | `string` | 否 | 按工作目录路径过滤 |
| `query` | `string` | 否 | 对标题、ID 或路径进行不区分大小写的子串搜索 |
| `limit` | `number` | 否 | 最大返回条数（非负整数） |

---

### 3.2 `read_handoff`（只读）

返回指定会话经渲染后的 `mainMd`、`subagents` 目录索引以及 `verify` 自检报告。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `agent` | `string` | **是** | 源适配器 ID |
| `sessionId` | `string` | **是** | 源会话 ID |
| `detail` | `string` | 否 | 可选导出详细度：`conversation` \| `clean` \| `standard` \| `full` |

---

### 3.3 `read_supplement`（只读）

按 **锚点（`anchorId`）**、**关键字（`query`）** 或 **1-based 行号区间（`startLine` / `endLine`）** 精确查阅无损 `history-full.md` 或任意嵌套层级的子代理 `main.md`。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `agent` | `string` | **是** | 源适配器 ID |
| `sessionId` | `string` | **是** | 源会话 ID |
| `target` | `'history' \| 'subagent'` | **是** | 目标文档：`history` 读取 `history-full.md`，`subagent` 读取子代理 `main.md` |
| `subagentPath` | `string` | 否 | 可选嵌套子代理路径，例如 `"01-sub1"` 或 `"01-sub1/01-child"` |
| `anchorId` | `string` | 否 | 可选章节锚点（如 `"call-1"` 或 `"compact-1"`，自动按代码围栏安全边界提取） |
| `query` | `string` | 否 | 可选不区分大小写的逐行关键字过滤（输出带 `L<n>:` 行号前缀） |
| `startLine` | `number` | 否 | 1-based 起始行号（包含） |
| `endLine` | `number` | 否 | 1-based 结束行号（包含） |

---

### 3.4 `export_session`（写入磁盘）

将完整或增量三层交接包（`main.md`、`history-full.md`、`manifest.json`、`assets/` 与 `subagents/`）原子导出到磁盘，并返回包含 `exportDir`、`prompt`、`verify`、`mode`、`sinceTurn` 与 `matchedTier` 的结构化结果。

| 参数 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `agent` | `string` | **是** | 源适配器 ID |
| `sessionId` | `string` | **是** | 源会话 ID |
| `detail` | `string` | 否 | 详细度预设：`conversation` \| `clean` \| `standard` \| `full` |
| `rawOutputs` | `boolean` | 否 | 是否在 `main.md` 中保留未压缩原始输出 |
| `targetAgent` | `string` | 否 | 增量对比的目标适配器 ID（必须与 `targetSessionId` 成对提供） |
| `targetSessionId` | `string` | 否 | 增量对比的目标会话 ID（必须与 `targetAgent` 成对提供） |
| `mode` | `'full' \| 'incremental'` | 否 | 强制覆盖导出模式 |
| `sinceTurn` | `number` | 否 | 手动指定 1-based 增量起始轮次 |

---

## 4. 实战示例：Agent 间自动拉取上下文

假设你刚在 **Claude Code** 中切换到了 **Codex CLI**，无需离开 Codex 对话框，直接对 Codex 说：

> “请通过 `agent-handoff` MCP 查找 `/workspace/acme-payments-api` 最近一次的 `claude` 会话，读取它的交接摘要；如果存在被折叠的测试失败日志或 `[R001 | L12-L48]` 索引，用 `read_supplement` 拉取相关行号区间后再继续修复。”

Codex CLI 会按以下低 Token 消耗路径自动完成交接：

1. 调用 `list_sessions({ agent: "claude", cwd: "/workspace/acme-payments-api", limit: 5 })` 找到目标 `sessionId`；
2. 调用 `read_handoff({ agent: "claude", sessionId, detail: "standard" })` 获取紧凑的 `mainMd`、子代理索引与未完成调用提醒；
3. 针对需要深究的片段，调用 `read_supplement({ agent: "claude", sessionId, target: "history", startLine: 12, endLine: 48 })` 或传入 `anchorId: "compact-1"` / `subagentPath: "01-schema-validator"` 精准读取，而不会将整份 `history-full.md` 灌入上下文。
