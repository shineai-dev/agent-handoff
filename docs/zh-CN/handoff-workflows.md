[English](../en/handoff-workflows.md) | **简体中文** · [← 返回首页](../../README.zh-CN.md)

# 交接与断点续 Handoff 深度指南

无论你是首次把卡在额度限制上的任务从 Agent A 迁移到 Agent B，还是在多个 Agent 之间往返接力协作，`agent-handoff` 都提供了一套**零 LLM、确定性、可自检**的交接工作流。

---

## 1. 从零开始的全量交接

### 1.1 三层同构交接包结构

每次执行导出，系统都会在临时兄弟目录写入产物并通过原子交换落盘到 `~/.agent-handoff/exports/<agent>-<project>-<shortId>/`：

```text
~/.agent-handoff/exports/codex-acme-payments-api-sess-che-9a1f/
├── main.md                # 第 1 层：高信噪比有效主链、压缩点索引、⚠️ 未完成调用与子代理目录
├── history-full.md        # 第 2 层：无损原始输出、嵌套压缩前分段、已被放弃的历史分支
├── manifest.json          # 第 3 层：元数据、losses 损失声明、轮次指纹、交接血缘与 verify 自检报告
├── assets/                # 可选：会话中内联或引用的图片附件（安全文件名清洗）
└── subagents/             # 可选：递归同构子代理目录，每一层结构与主目录完全一致
    ├── 01-schema-val/
    │   ├── main.md
    │   ├── history-full.md
    │   ├── manifest.json
    │   └── subagents/...  # 支持任意深度子子代理嵌套
    └── ...
```

### 1.2 `[R001 | Lstart-Lend]` 精准行号索引与俄罗斯套娃压缩

当长会话历经多次上下文压缩时，`splitCompactionHistory` 会生成俄罗斯套娃式嵌套历史：`mainChain` 保留置顶的 `[系统提示词]`、**最新**一次压缩点以及压缩后的活跃对话（对于 DSH / Pi 等带 `compactShadowUntilId` 的适配器，也会保留未被遮蔽的尾部条目）；更早的压缩段则嵌套进外层 `CompactionSegment.items`。

渲染 `history-full.md` 时，导出器会为每条记录与每个压缩区间分配连续且确定性的 Ref 编号与 **1-based 精确行号**：

- 在 `main.md` 的每个 `【压缩点】` 或被压缩/折叠的工具输出旁，都会直接附带如 **`[R001 | L12-L48]`** 或 **`history-full.md#call-08`** 的精确索引，同时列出该段内涉及的用户提问摘要、修改过的文件清单与尾部助手结论。
- 嵌套压缩会逐层指向更内层的编号区间（例如 `R011` → `R001..R010`），直至最底层的原始轮次。
- 目标 Agent 只需按行号区间读取需要复核的那几十行，无需把几万行的 `history-full.md` 全文读入上下文。

### 1.3 `verifyBundle` 自动一致性自检与粘贴引导词

每次渲染结束都会自动执行 `verifyBundle` 校验，并将结构化结果写入 `manifest.json` 的 `verify` 字段（以及作为导出前置检查）：

| 检查项 | 校验逻辑 |
| --- | --- |
| `user_count` | 比对 `mainChain` 中的 User 节点数与 `main.md` 中实际渲染出的结构注释标记 `<!-- ah:user:... -->`（自动跳过代码块围栏与自动合并的中间跳段落） |
| `pending_calls` | 比对主链末尾所有 `status === 'pending'` 调用与 `<!-- ah:pending:... -->` 警告块，确保不会把未执行完的工具调用漏报或误报为成功 |
| `subagent_count` | 比对主链关联子代理数量与实际递归渲染的子代理目录数 |
| `asset_count` | 比对去重后的会话图片资产数与导出 `assets/` 数量 |

导出完成后，`buildHandoffPrompt` 会生成一段**粘贴即用引导词**（可通过 `--copy-prompt` / `--print-prompt` 或 Web UI 的 **`复制引导词`** 获取），内容直接声明：
- **执行模式**：要求目标 Agent 直接接手推进最后一条未完成诉求，而不是“只做总结”；
- **路径与工具语义映射**：提醒源目录 `cwd`、工具名属于源 Agent 需语义映射，以及 `⚠️ 未完成` 调用切勿假设成功或失败；
- **自描述 Stamp**：在引导词末尾附带单行 `[agent-handoff:hf_YYYYMMDD_<hex>|src=<agent>:<sessionId>|turns=<s>..<e>]`，供后续往返增量识别使用。

---

## 2. 5 档导出详细度与本机 RTK 压缩

### 2.1 5 档详细度预设对比

你可以通过 CLI `--detail <level>`、Web UI 顶部下拉框或设置弹窗切换导出粒度：

| 预设档位 | `toolCalls` | `toolOutputs` | `includeFailedCalls` | `includeThinking` | `includeNotices` | `onlyFinalAssistant` | 适用场景 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `conversation` | `none` | `omitted` | `false` | `false` | `false` | `true` | 只需要纯对话脉络、需求变更与最终结论，极限压缩 Token |
| `clean` | `effective` | `compressed` | `false` | `false` | `false` | `false` | 过滤失败试错、思考与系统通知，保留成功的文件变更与有效命令 |
| `standard` *(默认)* | `all` | `compressed` | `true` | `false` | `true` | `false` | 保留全部工具调用（含失败与上下文注入），输出经确定性压缩 |
| `full` | `all` | `raw` | `true` | `true` | `true` | `false` | 在 `main.md` 中完整保留原始输出、`💭 思考过程` 与全部细节 |
| `custom` | 可独立微调 | 可独立微调 | 可布尔开关 | 可布尔开关 | 可布尔开关 | 可布尔开关 | 在 Web UI 高级选项或 `config.json` 中自定义任意组合时自动激活 |

### 2.2 本机 RTK 压缩模式与安全保障

在默认 `builtin` 模式下，`agent-handoff` 内置确定性规则压缩器自动完成：
- 剥离 ANSI 控制序列、解析 `\r` 进度条覆盖、折叠连续空行与连续重复日志行（`× N`）；
- 对 `git status` / `diff` / `log`、测试运行器（`vitest` / `jest` / `pytest` / `go test` / `cargo test`）、Linter / 类型检查（`eslint` / `ruff` / `tsc` 等）、包管理与构建输出（`pnpm` / `npm` / `vite` / `cargo`）以及 `docker` / `kubectl` 进行高信噪比结构化精简。

如果你已在本机安装了开源工具 [`rtk`](https://github.com/rtk-ai/rtk)，可在 `~/.agent-handoff/config.json`、CLI `config` 或 Web UI 设置中切换为：
- **`rtk-log`**：先由结构化规则处理 Git/测试命令，其余超过 `minLinesForRtk`（默认 `20` 行）的普通长输出通过 `stdin` 管道（不经由 Shell 拼接）交给 `rtk log` 压缩；
- **`rtk-summary`**：通过只读临时文件交给 `rtk summary` 生成更高压缩比的摘要。

> **安全与降级承诺：** `agent-handoff` **绝不会**重新执行会话记录里的任何命令；若 `rtk` 二进制不存在或超时（`timeoutMs` 默认 `3000ms`），压缩器会无缝自动回退到 `builtin` 规则，绝不阻塞导出。

---

## 3. 断点续 Handoff：增量往返与多跳接力

当你把任务从 **Agent A** 交给 **Agent B** 后，在 Agent B 上推进了几轮新修改，现在又要切回 **Agent A**（或经 **Agent C** 再回到 **Agent A**）时，全量导出会把 A 早就看过的早期上下文重新塞进 A 的对话框，浪费大量上下文并干扰判断。**断点续 Handoff** 正是为此设计。

### 3.1 跨 Agent 1 对 1 绑定规则

![目标会话与 1 对 1 搭档绑定弹窗](../assets/screenshots/web-target-binding-modal.png)

跨 Agent 绑定持久化存储在 `~/.agent-handoff/state.sqlite` 的 `session_bindings` 表中，遵循严格的 **跨 Agent 1 对 1 互斥约束**：

- 会话 `A` 在目标 Agent `B` 上同一时间最多绑定 1 个搭档会话 `B1`；会话 `B1` 在 Agent `A` 上也最多绑定 1 个搭档。
- 重新绑定新搭档会自动解除同一对 Agent 上的旧配对，保证 `agent-handoff export <agent>:<id> --incremental` 永远具有唯一确定性，不会产生二义性。

### 3.2 直接往返（`A → B → A`）与多跳接力自动合并（`A → B → C → A`）

当检测到多跳交接血缘时，系统不仅会跳过目标会话已持有的前缀轮次，还会沿血缘链自动提取并合并中间跳（Intermediate Hops）的增量进展，使最终接收方一次拿到完整、无重复的时间线：

```mermaid
flowchart LR
  A1["Agent A (Turn 1..5)"] -- "1. 全量/增量导出 hf_01" --> B1["Agent B (接收 hf_01 + 新增 Turn 2..4)"]
  B1 -- "2. 增量导出 hf_02" --> C1["Agent C (接收 hf_02 + 新增 Turn 2..3)"]
  C1 -- "3. 增量返回 Agent A (自动合并 B 与 C 新增轮次)" --> A2["Agent A (仅接收 B & C 的纯增量进展)"]
```

在 Web UI 中选择目标会话后，顶部的增量横幅与 Markdown 预览会立即给出直观反馈：

![Web UI 增量预览与匹配状态横幅](../assets/screenshots/web-incremental-preview.png)

- 横幅会明确展示命中的检测层级（如 `✓ Stamp 精确匹配`）、跳过的轮次范围，并允许通过下拉框临时微调起始轮次或一键 **`改用全量导出`**。

---

### 3.3 4 级降级交接点识别兜底链

为了同时兼顾精确度与跨设备/无状态迁移的鲁棒性，`detectIntersection` 按严格优先级依次尝试 4 个层级的检测策略：

| 优先级 | Tier 标识 | 触发条件与判定机制 | 典型适用场景 |
| --- | --- | --- | --- |
| **Tier 0** | `manual` | 显式传入 CLI `--since-turn <n>`、MCP `sinceTurn` 或 Web UI 手动起始轮次下拉框 | 用户明确想从某一特定轮次重新切分增量范围 |
| **Tier 1** | `stamp-db` | 结合本地 `~/.agent-handoff/state.sqlite` 的交接记录与血缘表，扫描双方会话中的 `[agent-handoff:hf_...]` Stamp 及导出目录提示（支持双向识别与多跳自动合并） | 同一台机器上的标准往返 `A ↔ B` 与多跳接力 `A → B → C → A` |
| **Tier 2** | `stamp-stateless` | 即使 `state.sqlite` 为空或跨机迁移，仍直接解析对话中自描述 Stamp（`src=<agent>:<sessionId>\|turns=<s>..<e>`）以及目标导出目录中的 `manifest.json` 血缘数组 | 清空本地数据库、重装环境或跨机器同步会话文件后的恢复 |
| **Tier 3** | `turn-hash` | 基于轮次归一化指纹（剥离 ANSI 与 Stamp 后计算 `dialogHash` + `execHash` 精确匹配，或长度 `>= 12` 字符 / 连续 2 轮以上的 `userHash` 回退匹配） | 早期人工复制粘贴对话内容、未携带 `[agent-handoff:...]` Stamp 的历史会话 |
| **Fallback** | `none` | 以上均未命中交接点，安全回退为从 Turn 1 开始的全量导出（`cutTurnIndex: 0`） | 两个完全独立、尚未产生过交接关系的会话 |
