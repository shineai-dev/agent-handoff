<div align="center">

# agent-handoff

**零 LLM、本地无损的跨 Agent 会话交接工具 —— 集 CLI、轻量 Web UI 与 MCP 于一体**

[![CI](https://github.com/shineai-dev/agent-handoff/actions/workflows/ci.yml/badge.svg)](https://github.com/shineai-dev/agent-handoff/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js >= 22.13](https://img.shields.io/badge/Node.js-%3E%3D%2022.13-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Web UI ~25 KB gzip](https://img.shields.io/badge/Web%20UI-~25%20KB%20gzip-orange)](./docs/zh-CN/web-ui.md)

[English](./README.md) | **简体中文**

<br />

<img src="docs/assets/screenshots/web-chat-view.png" alt="agent-handoff Web UI 会话检视与标准对话视图" width="900" />

</div>

---

## 为什么需要 `agent-handoff`？

本地 AI 编程助手（Coding Agent）往往把工作上下文锁在彼此不兼容的数据库、压缩 JSONL 日志和私有折叠格式中。当你需要中途切换工具时，`agent-handoff` 能精准提取任意会话的真实状态并无损移交给下一个 Agent：

- **额度耗尽或触发限流时无缝切换：** 一条命令导出当前会话与未完成诉求，立即在另一个 Agent 中接续开发，无需重新解释项目背景。
- **跨 Agent 无缝接力：** 支持在 Claude Code → Codex CLI → Antigravity → DeepSeek Harness 等工具间自由流转，完整保留修改过的文件、子代理结论以及未决的工具调用状态。
- **往返断点续 Handoff，告别重复历史：** 支持跨 Agent 会话 1 对 1 绑定（`A ↔ B` 或 `A → B → C → A`），增量导出仅包含自上次交接以来的新增轮次，并在多跳返回时自动合并中间跳进展。
- **零大模型调用成本，拒绝幻觉：** 压缩、对话树回溯、压缩点嵌套与一致性校验 100% 在本地确定性执行；对于源格式缺失或加密的压缩摘要，如实记录到 `losses`，绝不编造。
- **对源 Agent 数据严格只读：** 所有适配器均以 `{ readOnly: true }` 打开 SQLite 并仅做只读读取，绝不修改、锁定或污染任何源 Agent 的本地目录。

---

## 支持的 Agent

`agent-handoff` 内置 **8 个官方适配器**，并支持在 `~/.agent-handoff/plugins/` 中即插即用零构建的外部 ESM 插件：

| 适配器 ID | Agent 名称 | 存储格式 | 项目分组 | 压缩支持 | 子代理支持 | 默认数据路径 |
| --- | --- | --- | --- | --- | --- | --- |
| `antigravity` | **Antigravity** | JSONL + SQLite FTS | 多根目录项目 | — | 嵌套会话树 | `~/.gemini/antigravity` |
| `codex` | **Codex CLI** | JSONL / `.jsonl.zst` + SQLite | 多根目录映射 | 明文与加密摘要 | 递归 Rollout | `~/.codex/sessions` |
| `claude` | **Claude Code** | JSONL | 工作区目录 | 多层压缩边界 | 子代理 JSONL | `~/.claude/projects` |
| `opencode` | **OpenCode** | SQLite (v1/v2) + 旧版 JSON | 工作区目录 | 压缩标记 | 递归子会话 | `~/.local/share/opencode` |
| `pi` | **Pi** | JSONL | 会话目录 | `compaction` / `branch_summary` | 嵌套子代理 | `~/.pi/agent` |
| `workbuddy` | **WorkBuddy** | OpenAI Agents SDK JSONL | 项目目录 | `<cb_summary>` 节点 | 子代理图谱 | `~/.workbuddy/projects` |
| `codebuddy` | **CodeBuddy** | OpenAI Agents SDK JSONL | 项目目录 | `<cb_summary>` 节点 | 子代理图谱 | `~/.codebuddy/projects` |
| `dsh` | **DeepSeek Harness** | v4/旧版 JSONL 与 `.zstd` | `workspace.json` | `shadowedRange` 分段 | `subagent/catalog` | `~/.dsh/sessions` |

> 需要接入内部工具或自定义 Agent？只需向 `~/.agent-handoff/plugins/` 放入一个 `.mjs` 文件即可。详情请参阅 [适配器与插件开发指南](./docs/zh-CN/plugins.md)。

---

## 架构总览

所有适配器仅负责将原始记录解析为 `RawSessionGraph`；对话树回溯、多层压缩嵌套、工具输出压缩、增量交接点识别以及产物一致性自检均由与具体 Agent 解耦的核心引擎统一完成：

```mermaid
flowchart LR
  subgraph Sources["1. 发现与只读解析"]
    A1["8 个内置适配器"]
    A2["外部 JS 插件"]
  end

  subgraph Pipeline["2. 统一 IR 与 7 步管线"]
    IR["RawSessionGraph -> NormalizedSession"]
    P["规范化 · 主链回溯 · 压缩嵌套 · 子代理关联 · 调用状态对账"]
  end

  subgraph Engine["3. 压缩与断点续传引擎"]
    C["Builtin / 本机 rtk / 外部压缩器"]
    INC["4 级交接点识别与多跳自动合并"]
  end

  subgraph Outputs["4. 交互界面与无损交接包"]
    B["三层交接包 (main.md + history-full.md + subagents/)"]
    W["Web UI 与 --app (~25 KB gzip)"]
    CLI["CLI (list / export / bind / config)"]
    MCP["Stdio MCP Server (4 个工具)"]
  end

  A1 --> IR
  A2 --> IR
  IR --> P
  P --> C
  P --> INC
  C --> B
  INC --> B
  C --> W
  INC --> W
  B --> CLI
  B --> MCP
```

---

## 快速开始

### 环境要求

- **Node.js** `>= 22.13`（原生支持无实验标记的 `node:sqlite` 与现代 ESM）
- **pnpm** `>= 9`

### 源码安装与构建

```bash
git clone https://github.com/shineai-dev/agent-handoff.git
cd agent-handoff
pnpm install
pnpm build
```

构建完成后，可通过 `node packages/cli/dist/index.js <cmd>` 直接运行，或将 `agent-handoff` 全局链接到 PATH：

```bash
pnpm --filter @agent-handoff/cli link --global
```

### 日常高频命令

```bash
# 查看已检测到的内置适配器与外部插件状态
agent-handoff plugins

# 列出所有已发现的本地会话
agent-handoff list --limit 20
agent-handoff list --agent codex --query "refactor"

# 导出完整交接包，并复制粘贴即用引导词到剪贴板
agent-handoff export claude:<sessionId> --copy-prompt --print-prompt

# 绑定跨 Agent 会话，并执行增量断点续 Handoff
agent-handoff bind claude:<sessionA> codex:<sessionB>
agent-handoff export codex:<sessionB> --incremental --copy-prompt

# 启动本地 Web UI（或使用 --app 打开无 Electron 负担的独立桌面窗口）
agent-handoff ui
agent-handoff ui --app

# 启动 stdio MCP Server，供支持 MCP 的 Agent 直接拉取上下文
agent-handoff mcp
```

---

## 核心亮点

- **三层无损交接包 + `[R001]` 嵌套行号索引：** 每次导出均生成 `main.md`（高信噪比主链）、`history-full.md`（未压缩原始输出、历史压缩前原文与放弃分支）、`manifest.json`（元数据、损失声明、轮次指纹与 `verifyBundle` 自检报告）以及同构嵌套的 `subagents/<nn>-<id>/` 目录。每处压缩点或折叠输出均附带如 `[R001 | L12-L48]` 的精确行号索引，目标 Agent 无需通读全文即可按行精准调阅。
- **5 档导出详细度：** 自由切换 `conversation`（纯对话）、`clean`（有效执行）、`standard`（标准压缩，默认）、`full`（全量原始）或细粒度 `custom` 配置（按 `toolCalls`、`toolOutputs`、`includeFailedCalls`、`includeThinking`、`includeNotices`、`onlyFinalAssistant` 独立控制）。
- **断点续 Handoff 与多跳自动合并：** 通过 4 级降级检测链（`stamp-db` → `stamp-stateless` → `turn-hash` → 手动 `--since-turn`）精准定位两段会话的分叉轮次，仅导出增量内容；在 `A → B → C → A` 等多跳接力场景下自动合并中间跳的增量进展。
- **内置规则 + 本机 `rtk` 压缩：** 内置确定性规则引擎自动剥离 ANSI 控制符、折叠重复日志（`× N`）并精简测试/构建/Git 输出；若本机安装有 [`rtk`](https://github.com/rtk-ai/rtk)，还可安全地通过 `stdin` 或只读临时文件调用 `rtk-log` / `rtk-summary` 模式，失败时自动降级回内置压缩。
- **~25 KB 极轻量 Web UI：** 基于 Preact + Vite 构建，完全告别 Electron 体积膨胀（JS + CSS 总 gzip 体积约 25 KB），提供标准 Agent 对话窗口、Markdown 实时预览、目标会话绑定弹窗以及持久化设置面板。

---

## 文档导航

| 文档 | 内容概览 |
| --- | --- |
| [Web UI 与独立窗口指南](./docs/zh-CN/web-ui.md) | `ui` 与 `ui --app` 启动方式、回环 Token 安全机制、对话检视、实时预览、1 对 1 绑定与设置弹窗详解。 |
| [CLI 命令行参考](./docs/zh-CN/cli.md) | `list`、`export`、`bind`、`unbind`、`bindings`、`config`、`ui`、`mcp`、`plugins` 全参数表、环境变量与 `config.json` 示例。 |
| [MCP Server 接入指南](./docs/zh-CN/mcp.md) | Claude Code、Codex CLI、Cursor、Windsurf、Antigravity 客户端配置模板，以及 4 个 MCP 工具详解。 |
| [交接与断点续 Handoff 深度指南](./docs/zh-CN/handoff-workflows.md) | 三层交接包解剖、5 档详细度对比、RTK 压缩、1 对 1 绑定、多跳自动合并与 4 级交接点识别兜底链。 |
| [适配器矩阵与外部插件开发](./docs/zh-CN/plugins.md) | 8 个内置适配器默认路径与能力矩阵、`AgentPlugin` 接口规范、动态加载机制与极简 `.mjs` 插件示例。 |

---

## 安全与隐私承诺

- **源目录严格只读：** 永远不会向任何源 Agent 目录写入文件或持有数据库写锁（SQLite 一律使用 `{ readOnly: true }`）。
- **本地回环 + 一次性 Token 鉴权：** Web UI 服务端强制仅监听 `127.0.0.1`，校验 `Host` 白名单（`127.0.0.1`、`localhost`、`[::1]`）防御 DNS 重绑定攻击，并使用 `crypto.timingSafeEqual` 校验每次启动生成的随机 Bearer Token。
- **零遥测、零云端请求：** 全部解析、压缩、索引与自检完全离线运行，不发送任何遥测数据或外部 LLM 请求。
- **自动化隐私与密钥防线：** CI 内置 [Gitleaks](https://github.com/gitleaks/gitleaks) 扫描与 `pnpm check:privacy`，严防密钥、`.env` / `.sqlite` 数据库文件及个人本机路径被意外提交。

完整的安全架构与漏洞报告方式请参阅 [SECURITY.md](./SECURITY.md)。

---

## 参与贡献

欢迎提交 Issue 与 Pull Request！动手前请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与工程契约 [AGENTS.md](./AGENTS.md)，了解包边界规则、TDD 规范以及提交前必须通过的校验命令（`pnpm build`、`pnpm typecheck`、`pnpm test`、`pnpm check:privacy`、`pnpm check:bundle`、`pnpm check:adapters`、`pnpm check:docs`）。

## 开源协议

基于 [MIT License](./LICENSE) 开源发布。
