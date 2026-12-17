[English](../en/cli.md) | **简体中文** · [← 返回首页](../../README.zh-CN.md)

# CLI 命令行参考手册

`agent-handoff` CLI 基于 Commander 构建，支持直接列出本地会话、导出三层无损交接包、管理跨 Agent 1 对 1 绑定、更新持久化配置，以及启动本地 Web UI 与 stdio MCP Server。

全局可执行入口格式为：

```bash
agent-handoff <command> [options]
# 或在未全局链接时直接从仓库根目录运行：
node packages/cli/dist/index.js <command> [options]
```

> **目标会话格式：** 所有接收会话标识的参数均采用 `<agent>:<sessionId>` 格式（例如 `codex:sess-checkout-refactor` 或 `claude:01JABCDEF...`）。

---

## 1. 子命令一览

| 子命令 | 说明 |
| --- | --- |
| `list` | 列出已发现的本地 Agent 会话 |
| `export` | 将指定会话导出为三层交接包（支持全量与增量） |
| `bind` | 将两个跨 Agent 会话绑定为 1 对 1 搭档 |
| `unbind` | 解除指定会话的持久化绑定关系 |
| `bindings` | 列出已持久化的跨 Agent 会话绑定 |
| `config` | 查看或更新持久化压缩与导出配置 |
| `ui` | 启动本地 Web UI 服务端（支持 `--app` 独立窗口） |
| `mcp` | 启动 stdio MCP Server |
| `plugins` | 列出内置适配器与外部插件及其探测状态 |

---

## 2. `list` — 列出会话

发现并筛选本地所有已注册插件的会话摘要，不会读写源目录。

### 参数说明

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `--agent <id>` | `string` | 按适配器 ID 过滤（如 `codex`、`claude`、`antigravity` 等） |
| `--cwd <path>` | `string` | 按工作目录路径过滤 |
| `--query <q>` | `string` | 按标题、ID 或目录关键字不区分大小写匹配 |
| `--limit <n>` | `number` | 限制最大返回条数（非负整数） |
| `--json` | `boolean` | 以格式化 JSON 输出完整的 `SessionSummary[]` 数组 |

### 示例

```bash
# 查看最近 15 条跨 Agent 会话
agent-handoff list --limit 15

# 筛选某个工作目录下的 Claude Code 会话并输出 JSON
agent-handoff list --agent claude --cwd /workspace/acme-payments-api --json
```

---

## 3. `export` — 导出交接包

将 `<agent>:<sessionId>` 解析并通过 7 步管线与自检，在目标目录原子生成 `main.md`、`history-full.md`、`manifest.json`、可选 `assets/` 与递归 `subagents/`。

```bash
agent-handoff export <agent>:<sessionId> [options]
```

### 参数说明

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `--out <dir>` | `string` | 指定导出根目录（优先级高于配置文件中的 `exportDir`；默认 `~/.agent-handoff/exports`） |
| `--detail <level>` | `string` | 导出详细度预设：`conversation` \| `clean` \| `standard` \| `full` |
| `--raw` | `boolean` | 在 `main.md` 中保留未压缩的原始工具输出 |
| `--to <agent:sessionId>` | `string` | 指定目标会话，触发增量交接点检测与前缀裁剪 |
| `--incremental` | `boolean` | 使用当前会话在 `state.sqlite` 中已绑定的搭档（或 `--to`）执行增量导出 |
| `--since-turn <n>` | `number` | 手动指定从第 `n` 轮开始导出（1-based 正整数，Tier 0 覆盖） |
| `--full` | `boolean` | 强制执行全量导出，即使存在 `--to` 或已绑定搭档（不可与 `--incremental` 同时使用） |
| `--copy-prompt` | `boolean` | 将粘贴即用的交接引导词复制到系统剪贴板 |
| `--print-prompt` | `boolean` | 将完整引导词打印到标准输出 |
| `--json` | `boolean` | 以 JSON 格式输出导出路径、`verify` 报告、`mode`、`sinceTurn`、`matchedTier` 与 `prompt` |

### 示例

```bash
# 标准全量导出并复制引导词
agent-handoff export claude:sess-auth-audit --copy-prompt --print-prompt

# 仅保留对话正文（不含工具调用详情），并写入自定义目录
agent-handoff export codex:sess-retry --detail conversation --out /workspace/handoffs

# 利用持久化 1 对 1 绑定执行增量往返导出
agent-handoff export codex:sess-retry --incremental --copy-prompt

# 显式指定目标会话与手动起始轮次（从第 4 轮起）
agent-handoff export codex:sess-retry --to claude:sess-auth-audit --since-turn 4 --json
```

---

## 4. `bind` / `unbind` / `bindings` — 跨 Agent 会话绑定

用于持久化维护 `~/.agent-handoff/state.sqlite` 中的跨 Agent 1 对 1 搭档关系，让 `export --incremental` 与 Web UI 无需每次手动选择目标会话。

### `bind <source> <target>`

绑定两个不同会话为 1 对 1 搭档（不支持绑定到自身；若其中一方在另一对 Agent 中已有旧绑定，会自动替换为新关系）。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `<source>` | `string` | 源会话 `<agent>:<sessionId>` |
| `<target>` | `string` | 目标会话 `<agent>:<sessionId>` |
| `--json` | `boolean` | 以 JSON 输出绑定记录 |

### `unbind <source>`

移除指定会话的持久化绑定关系。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `<source>` | `string` | 会话 `<agent>:<sessionId>` |
| `--target-agent <agent>` | `string` | 仅移除与特定目标 Agent 之间的绑定 |
| `--json` | `boolean` | 以 JSON 输出 `{ "removed": <count> }` |

### `bindings`

列出当前所有已保存的跨 Agent 绑定关系。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `--agent <id>` | `string` | 按 Agent ID 过滤 |
| `--session <id>` | `string` | 按会话 ID 过滤 |
| `--json` | `boolean` | 以 JSON 输出绑定列表 |

### 示例

```bash
# 绑定 Claude 与 Codex 会话
agent-handoff bind claude:sess-auth-audit codex:sess-retry

# 查看所有绑定
agent-handoff bindings

# 解除绑定
agent-handoff unbind claude:sess-auth-audit --target-agent codex
```

---

## 5. `config` — 查看与修改持久化配置

读取或原子更新 `~/.agent-handoff/config.json`（不传任何修改参数时仅查看当前生效配置与本机 RTK 探测状态）。

### 参数说明

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `--mode <mode>` | `string` | 压缩器模式：`builtin` \| `rtk-log` \| `rtk-summary` \| `external` |
| `--rtk-path <path>` | `string` | `rtk` 可执行文件路径（默认 `rtk`） |
| `--min-lines <n>` | `number` | 触发调用 `rtk` 的最小输出行数（整数 `>= 1`，默认 `20`） |
| `--timeout <ms>` | `number` | `rtk` / 外部压缩命令超时毫秒数（整数 `100..60000`，默认 `3000`） |
| `--export-dir <dir>` | `string` | 设置默认导出根目录（传入 `""` 可取消设置） |
| `--clear-export-dir` | `boolean` | 清除已配置的自定义 `exportDir`，恢复默认 `~/.agent-handoff/exports` |
| `--detail <level>` | `string` | 默认导出详细度：`conversation` \| `clean` \| `standard` \| `full` |
| `--raw-outputs <bool>` | `string` | 设置是否默认输出原始工具输出：`true` \| `false` |
| `--external-cmd <cmd>` | `string` | 外部自定义压缩命令（按空格与引号拆分参数） |
| `--json` | `boolean` | 以 JSON 输出 `{ config, rtk, configPath }` |

### 示例

```bash
# 查看当前生效配置与 RTK 探测结果
agent-handoff config

# 启用 rtk-log 模式并设置默认导出详细度为 clean
agent-handoff config --mode rtk-log --min-lines 25 --detail clean

# 配置外部压缩命令
agent-handoff config --mode external --external-cmd "node /workspace/scripts/my-compressor.mjs --fast"
```

---

## 6. `ui` — 启动本地 Web UI

启动仅监听 `127.0.0.1` 的本地 HTTP 服务，并附带一次性随机 Bearer Token 访问链接。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `--port <port>` | `number` | 监听端口（`0..65535`，默认 `0` 即自动分配空闲端口） |
| `--app` | `boolean` | 以独立 Chromium 应用窗口打开（找不到 Chromium 时回退到默认浏览器） |
| `--no-open` | `boolean` | 启动服务但不自动打开浏览器 |

```bash
agent-handoff ui --app --port 43120
```

---

## 7. `mcp` — 启动 stdio MCP Server

通过标准输入输出（`stdio`）启动 MCP Server，适用于由 Claude Code、Codex CLI、Cursor 等客户端直接拉起。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `--out <dir>` | `string` | 覆盖 `export_session` 工具的默认导出根目录 |

```bash
agent-handoff mcp --out /workspace/handoffs
```

---

## 8. `plugins` — 检查适配器与插件状态

列出所有内置适配器与 `~/.agent-handoff/plugins/` 下加载的外部插件及其本机探测结果，并报告 `loadErrors`。

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `--json` | `boolean` | 以 JSON 输出 `{ plugins, loadErrors }` |

```bash
agent-handoff plugins
```

---

## 9. 环境变量一览

运行时环境变量会自动覆盖 `~/.agent-handoff/config.json` 与默认路径（注意：使用 `config` 命令写入配置时，仅持久化命令行显式修改的配置文件字段，不会把临时环境变量写死进磁盘）：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AGENT_HANDOFF_CONFIG_PATH` | `~/.agent-handoff/config.json` | 覆盖持久化配置文件路径 |
| `AGENT_HANDOFF_EXPORT_DIR` | `~/.agent-handoff/exports` | 覆盖导出根目录 |
| `AGENT_HANDOFF_PLUGINS_DIR` | `~/.agent-handoff/plugins` | 覆盖外部 JS 插件加载目录 |
| `AGENT_HANDOFF_STATE_DB` | `~/.agent-handoff/state.sqlite` | 覆盖绑定与交接血缘数据库路径 |
| `AGENT_HANDOFF_COMPRESSOR_MODE` | — | 强制压缩模式（`builtin` \| `rtk-log` \| `rtk-summary` \| `external`） |
| `AGENT_HANDOFF_USE_RTK` | — | 设为 `1` 时启用 `rtk-log` 模式（优先级低于 `AGENT_HANDOFF_COMPRESSOR_MODE`） |
| `AGENT_HANDOFF_COMPRESSOR_CMD` | — | 指定外部压缩命令；未指定模式环境变量时自动将模式切换为 `external` |

---

## 10. `~/.agent-handoff/config.json` 完整配置示例

```json
{
  "exportDir": "~/.agent-handoff/exports",
  "export": {
    "detail": "standard",
    "profile": {
      "preset": "standard",
      "toolCalls": "all",
      "toolOutputs": "compressed",
      "includeFailedCalls": true,
      "includeThinking": false,
      "includeNotices": true,
      "onlyFinalAssistant": false
    },
    "rawOutputs": false
  },
  "compressor": {
    "mode": "builtin",
    "rtkPath": "rtk",
    "minLinesForRtk": 20,
    "timeoutMs": 3000,
    "externalCommand": []
  }
}
```

> 当在 Web UI 高级选项中修改 `export.profile` 的 6 个细粒度字段且不再与任何预设一致时，`export.detail` 与 `export.profile.preset` 会自动规范化为 `"custom"`。
