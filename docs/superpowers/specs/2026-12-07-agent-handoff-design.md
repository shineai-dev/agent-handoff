# agent-handoff 设计文档

日期：2026-12-07
状态：待审阅（初稿）
参考资料：
- `learning/magpie/会话导出器设计说明.md`（本地多 Agent 会话树、压缩、分叉、子代理与自检设计）
- `projects/magpie/internal/sessions/`（8 家本地 Agent 路径发现与解析参考实现）
- `projects/magpie-plugins/`（Magpie Bun Host + Page 插件规范参考）
- RTK (Rust Token Killer) 的确定性命令输出压缩策略

---

## 1. 意图与背景（Why）

用户在本地通常会同时使用多个 Coding Agent（如 Claude Code、Codex、OpenCode、Pi、dsh、Antigravity、WorkBuddy、CodeBuddy 等）。每个 Agent 都有自己私有的本地 session 存储，彼此完全隔离。

典型痛点场景：一个复杂任务在 Codex 中执行到一半，额度耗尽或想切换另一个 Agent/模型继续推进，既不想从头向新 Agent 复述上下文，也不希望只靠粗暴摘要丢失关键细节（例如被压缩前的早期决策、某个子代理的调研结果、或刚刚中断的工具调用）。

**核心一句话**：`agent-handoff` 是一个本地跨 Agent 会话交接工具，将各家异构的本地会话解析为统一的中间表示（Universal IR），通过**零大模型、确定性**的方式导出为高密度、自描述的三层文档包到共享目录，同时提供 **CLI、轻量独立 Web UI、MCP Server**，并保持清晰分层以便未来无缝封装为 **Magpie 插件**。

---

## 2. 目标、非目标与反目标

### 目标（Goals）
1. **跨 Agent 无痛交接**：从任意已支持的源 Agent 导出会话，任意目标 Agent（无论 CLI 还是闭源 IDE）只要能读本地文件或调用 MCP，即可准确接着干活。
2. **三层完整保留 + 零模型瘦身**：导出主会话（高密度瘦身）、完整历史（含压缩前原文与未裁剪输出）、所有子代理独立文件，全过程**不调用任何大模型**。
3. **诚实的有损投影**：显式标注工作目录 (`cwd`)、压缩点、未完成工具调用 (`pending`)、子代理状态 (`done | pending | aborted`) 和缺失清单 (`losses`)。
4. **分阶段覆盖 Agent + JS 插件可扩展**：第一阶段内置 `antigravity`、`codex`、`workbuddy`、`dsh` 四个适配器；第二阶段按同一套 JS 插件接口补齐 `codebuddy`、`pi`、`opencode`、`claude`（同时验证插件接口扩展能力），并支持外部 JS 插件扩展。
5. **一套核心，四种用法**：独立 CLI、独立轻量本地 Web UI（拒绝 Electron）、MCP Server，以及后续低成本接入 Magpie Page + Host 插件。

### 非目标（Non-Goals，V1 不做）
- 不做跨 Agent 的实时双向会话同步。
- 不修改、不写回任何源 Agent 的本地会话文件（只读扫描）。
- V1 不做原生会话格式写回（如 Claude ↔ Codex `--resume` 互转），留待 V2 作为可选 Exporter。
- V1 不做远程/跨机器/WSL 跨文件系统自动扫描（优先把本机 Windows/macOS/Linux 路径打通）。
- V1 不做内置 LLM 摘要或自动脱敏网关。

### 反目标（Anti-Goals，做到这些就算失败）
- **把放弃的分支当成当前对话导出**：导致目标 Agent 看到互相矛盾的决策。
- **把未完成的工具调用伪装成成功或失败**：诱发目标 Agent 基于不存在的结果继续推理。
- **主文件直接倾倒几千行原始工具日志/源码**：让目标 Agent 刚读完交接文件就爆上下文。
- **为了做桌面 UI 引入 Electron 导致百兆体积**：违背轻量化原则。
- **把业务逻辑写死在 CLI 或 UI 里**：导致以后无法直接复用到 MCP 或 Magpie 插件。

---

## 3. 核心约束

1. **只读源数据**：任何情况下不改写源 Agent 的存储目录或数据库（SQLite 以只读模式或快照方式读取，避免锁冲突）。
2. **零 LLM 依赖**：所有裁剪、折叠、摘要均为纯本地确定性规则，毫秒级完成，离线可用，零额度消耗。
3. **运行时与体积**：采用 **TypeScript（ESM，兼容 Node 22+ 与 Bun）**，前端采用极简无重型依赖打包（目标产物 < 150KB），无 Electron。
4. **Magpie 兼容性约束**：本地 HTTP 服务遵循 loopback (`127.0.0.1`) + 随机 token 鉴权 + `Host` 校验；Web UI 样式通过 CSS 变量定义，兼容 `--magpie-*` 变量命名。
5. **未知字段容错**：各家 Agent 格式经常演进，解析器遇到未知字段/损坏单行不得崩溃，应记录到 `losses` 并跳过。

### 3.1 外部依赖选型原则（优先复用活跃维护的生态库）

对于协议层、通用解析与轻量基础设施，优先采用社区活跃维护的标准库（后续只需升级依赖即可跟随演进，无需手工维护）：
- **`@modelcontextprotocol/sdk`**：官方 MCP 协议 SDK，自动跟随 MCP 规范升级。
- **`hono`**：极轻量 HTTP 框架，在 Node 22+ 与 Bun（Magpie 宿主）上无缝同构运行。
- **`zod`**：插件清单、IR 校验与 MCP Tool 参数 Schema 定义。
- **`strip-ansi`**：标准 ANSI 转义序列清洗库。
- **`commander`**：CLI 子命令与参数解析。
- **`preact` + `vite`**：极简前端运行时（~4KB），构建产物轻量且无 Electron 负担。
- **SQLite**：优先使用 Node 22+ `node:sqlite` / Bun `bun:sqlite` 薄封装，免去原生编译痛点。

---

## 4. 方案对比与选型（Approaches）

### 4.1 交接方案对比

| 方案 | 思路 | 权衡 | 结论 |
|---|---|---|---|
| **A. 原生 Session 格式互转** | 将源会话直接转成目标 Agent 原生文件并 `--resume` | 仅极少数开放 CLI（如 Claude ↔ Codex）可行，格式一升级易坏，无法覆盖 IDE/桌面端 | 不作为主方案（留作 V2 可选能力） |
| **B. 单文件摘要交接包** | 压缩成一份简短交接摘要 | 通用但本质是有损压缩，容易丢掉压缩前原文、子代理和工具细节 | 不够完整 |
| **C. 统一 IR + 三层导出 + 共享目录 + MCP** | 先归一化为 Universal IR，导出 `main.md` + `history-full.md` + `subagents/*.md` 到共享目录，并提供 MCP 按需回查 | 通吃所有 CLI 和桌面/IDE Agent；主文件轻量、补充文件无损；兼顾纯文件和 MCP 两种用法 | **已选定** |

### 4.2 语言与运行时对比

| 方案 | 优势 | 权衡 | 结论 |
|---|---|---|---|
| **TypeScript (Node 22+ / Bun)** | 与 Magpie 的 Bun 插件宿主原生同构；天然支持 JS 插件动态加载；无需 Electron 即可用 CLI + 轻量静态 Web UI 保持极小体积 | 单文件分发不如 Go/Rust 原生，但可通过 npm 或 `bun build` 解决 | **已选定** |
| **Go / Rust** | 单文件二进制小、启动快 | 无法原生运行 JS 插件，也无法直接作为 Magpie JS 插件模块加载 | 不选 |

---

## 5. 架构与详细设计

### 5.1 四层抽象架构

采用 Monorepo 分包（或清晰目录分层），严格单向依赖：**外壳层 → 服务层 → 核心层 → 适配器契约**。

```text
agent-handoff/
├── packages/
│   ├── core/          # Layer 1: Universal IR、7步处理管线、RTK风格压缩器、Exporter、Plugin Host
│   ├── adapters/      # Built-in Agent Adapters（Phase 1: antigravity/codex/workbuddy/dsh；Phase 2 扩展其余）
│   ├── server/        # Layer 2: 本地 HTTP API + MCP Server（V1 为 stdio，V2 可选 Streamable HTTP）
│   ├── web/           # Layer 3: 极简静态 Web UI（仅调 HTTP API，兼容 --magpie-* 主题变量）
│   └── cli/           # Layer 4: 独立 CLI 入口（list / export / ui / mcp / plugins）
└── docs/              # 设计文档与开发计划
```

> 后续新增 `packages/magpie-plugin/` 时，只需约几十行代码导出 `{ id, server }`，将 `packages/server` 与 `packages/web` 直接挂载进 Magpie Page，核心零改动。

### 5.2 Universal IR（统一中间表示）

基于 `会话导出器设计说明.md` 的 5 大工程事实（树结构、压缩点、fork/branch 去重、子代理隔离、未完成调用三态），定义核心模型：

- **`SessionSummary`**（列表页用，轻量扫描不读全文）：
  - `id`、`agent`、`title`、`cwd`、`startedAt`、`updatedAt`、`sourcePath`、`hasCompaction`、`subagentCount`、`forkOf` / `branchOf`、`tokenUsage`（可选）
- **`NormalizedSession`**（完整解析后的 IR）：
  - `meta`: `agent`、`sessionId`、`cwd`、`gitBranch?`、`sourcePath`、`startedAt`、`updatedAt`、`parserVersion`
  - `mainChain: Item[]`: 从当前 leaf 回溯得到的主链
  - `preCompactionHistory: CompactionSegment[]`: 每次压缩前被覆盖的原始 `Item[]`
  - `abandonedBranches: BranchRecord[]`: 同会话中被 rewind/分叉放弃的分支
  - `subagents: SubagentRecord[]`: 每个子代理本身是递归同构的 `NormalizedSession`（附带 `role/task`、`status: 'done' | 'pending' | 'aborted'`，支持嵌套子子代理）
  - `usage`: 区分累计用量 (`total`) 与最后上下文长度 (`lastContextTokens`)
  - `losses: LossEntry[]`: 诚实记录本次解析/导出丢失或跳过的每一项
- **`Item`**（统一事件节点）：
  - `kind`: `'user' | 'assistant' | 'call' | 'result' | 'notice' | 'compact'`
  - `id`、`parentId?`、`time?`、`text`、`images?: AssetRef[]`
  - 工具调用扩展：`tool`（归一化名：`shell | read | write | edit | search | other`）、`toolRaw`（原始名）、`input`、`shell?`、`workdir?`、`callId?`、`status?: 'ok' | 'error' | 'pending'`、`result?`、`anchorId`（指向 `history-full.md` 的精确锚点）

### 5.3 七步处理管线

1. **Discover**：各插件扫描本机默认目录，返回轻量索引（目录不存在则跳过，不报错）。
2. **Parse**：按选定会话分派对应插件，返回统一的 `RawSessionGraph`（原始节点列表 + 父子指针 + 压缩标记 + 子代理引用 + 原始元信息 + 解析层 losses）；坏行跳过并计入 `losses`。
3. **Normalize**（Core 负责）：将 `RawSessionGraph` 映射为统一的 `Item`，识别 `<system-reminder>` 等噪音归入 `notice`，识别图片并准备提取到 `assets/`。
4. **Select**（Core 负责）：建树并从**最新活跃 leaf** 回溯生成 `mainChain`；识别 fork 副本与放弃的分支（V1 固定导出最新活跃 leaf，放弃的分支保留在 `history-full.md` 中；手动选择历史分支导出留待 V2）。
5. **Merge**（Core 负责）：分离压缩前原文、放弃的分支、所有子代理（并依据 mtime + 终态标记/未配对 call 判定子代理 `done | pending | aborted`）。
6. **Render**（Core 负责）：通过递归函数 `exportSessionBundle(session, outDir)` 统一渲染主会话与每个子代理（含子子代理）——每一层都产出同构的 `main.md`（经确定性压缩器瘦身）、`history-full.md`（该层完整未裁剪历史、压缩前原文、放弃的分支）、`manifest.json`、`assets/`（按需）与嵌套 `subagents/`（按需），全部原子写入（tmp + rename）。
7. **Verify（自检）**：核对主链 user 数、未配对 `pending` call 数、图片数与 `assets/` 一致性、子代理数；若有异常在 `main.md` 头部及 `manifest.json` 写入警告。

### 5.4 共享目录与三层导出产物

默认共享目录：`~/.agent-handoff/exports/`（可通过环境变量或配置文件修改）。

每次导出生成一个递归同构的会话目录（每个子代理目录与主会话结构完全一致）：

```text
~/.agent-handoff/exports/<agent>-<project>-<shortId>/
├── main.md                # 1. 主 session 文本（自描述头部 + cwd + 瘦身后的当前主链 + 补充文件索引 + 缺失清单）
├── history-full.md        # 2. 主 session 完整历史（含压缩前原文 + 未裁剪的工具原始输出 + 放弃的分支 + 原始 notice/thinking）
├── manifest.json          # 机器可读元信息、树、用量、子代理清单、缺失清单、自检报告
├── assets/                # 提取出的图片资源（按需生成）
└── subagents/             # 3. 所有 subagent session（递归同构，与主 session 完全一致）
    └── 01-<subId>/
        ├── main.md        # 子代理主文本（含状态 done/pending/aborted + 瘦身主链）
        ├── history-full.md # 子代理完整历史（含子代理自身的压缩前原文 + 未裁剪输出）
        ├── manifest.json
        ├── assets/        # （按需）
        └── subagents/     # 子子代理（递归同构，有嵌套才生成）
```

**`main.md` 必含结构**：
1. **头部元信息卡片**：来源 Agent、Session ID、**原始工作目录 (`cwd`)**、时间范围、导出时间、可选 Git 分支。
2. **「怎么读这份文档」引导段**（写给目标 Agent 看）：说明这是历史交接而非新任务、工具名属于源 Agent、如何对待 `【压缩点】` 与 `【⚠️ 未完成】`、如何按锚点查阅同目录下的 `history-full.md` 和递归 `subagents/<id>/main.md`。
3. **当前有效主链**：按时间顺序排列；压缩点以显式块标注并指向 `history-full.md`；未完成调用标 `⚠️ 未完成`；超长工具输出经确定性压缩并带精确回查锚点（如 `#call-08`）。
4. **补充文件索引表**：列出 `history-full.md`（压缩前段数/行数）及每个 `subagents/<id>/`（任务摘要、状态、主文件与全历史相对路径）。
5. **缺失声明（Losses）**：明确告知目标 Agent 哪些内容未保留（如 encrypted reasoning、损坏行、超限截断等）。

**完整「粘贴即用」交接引导词模板**（CLI `--copy-prompt` 与 Web UI「复制引导词」按钮生成）：

```text
以下是一份从 <源 Agent> 导出的本地会话交接包，请直接接手并继续推进工作（不要只做总结）。

- 原始工作目录：<cwd>（请基于此目录继续操作；若路径不存在请先告知我）
- 主会话入口：<exportDir>/main.md（当前有效主链，工具输出已做确定性精简）
- 历史全量与未精简命令输出：<exportDir>/history-full.md
  - 如在 main.md 中看到【压缩点】或被折叠的命令/读文件输出，请按旁边的锚点（如 #compact-1、#call-08）在 history-full.md 中直接检索恢复完整原文。
- 子代理历史：<exportDir>/subagents/（每个子代理目录与主会话同构，包含自己的 main.md、history-full.md 与子子代理；按 main.md 中的索引表按需查阅）
- 若你已接入 agent-handoff MCP，也可直接调用 read_supplement 按锚点或关键词精准查询历史与子代理内容。
- 注意事项：文档中的工具名属于源 Agent，不是你的工具；标有【⚠️ 未完成】的调用没有记录到结果，请勿假设其成功或失败。

请先读取 <exportDir>/main.md，确认当前进度与最后一条未完成诉求后直接继续执行。
```

### 5.5 可插拔确定性压缩器（RTK 调研与方案）

经调研，**RTK (Rust Token Killer)** 本身是「命令执行代理」（`rtk git status` 等，实际执行命令并压缩实时 stdout），目前并不提供「给定历史命令名 + 原始文本 stdin，返回压缩后文本」的离线过滤接口。因此我们在 `packages/core` 设计 **`OutputCompressor` 可插拔接口**：

- **默认内置纯 TS 压缩引擎**（零外部二进制依赖，依赖 `strip-ansi` 做 ANSI 清洗）：
  1. **通用清洗**：剥离 ANSI 转义序列、进度条/回车覆写噪音、连续空行折叠。
  2. **按归一化工具类型分策略**：
     - `read`（读文件）：折叠为 `[Read] <path> (L<start>-L<end>, <N> lines)`，不贴大段旧源码（目标 Agent 在 `cwd` 下可直接读最新文件）。
     - `edit` / `write`：保留目标路径与精简改动摘要；短 diff 保留，超长 diff 截断并附 `history-full.md#<anchor>`。
     - `search`（grep/glob/find）：保留查询模式、命中总数、前 N 条路径。
     - `shell`（命令感知压缩）：
       - `git status / diff / log`：去冗余提示，保留变更文件清单与关键摘要。
       - 测试/构建命令（`npm test`、`vitest`、`pytest`、`go test`、`cargo test`、`tsc` 等）：成功时折叠通过项仅留汇总；**失败（非 0 退出码）时优先保留失败用例名、错误堆栈与尾部关键行**。
       - 通用长输出：保留头部前几行 + 尾部关键行，标注省略行数与 `history-full.md#<anchor>`。
  3. **安全截断**：所有截断按 UTF-8 字符边界切分，并动态计算 Markdown 代码围栏长度（避免输出中的反引号破坏文档结构）。
- **外部压缩器插槽（可扩展）**：支持在配置中指定外部命令行过滤器（例如未来 RTK 若支持离线 filter 模式，或其他社区 CLI 压缩工具），只需升级外部二进制即可受益，无需改动主程序。

### 5.6 分阶段内置适配器与 JS 插件体系

**插件契约（`AgentPlugin`）**：
插件只负责第 1–2 步（目录发现、轻量列表、解析原始存储为 `RawSessionGraph`），第 3–7 步的树回溯、分叉/压缩切分、子代理状态判定、递归导出渲染与自检全部由 `packages/core` 统一承担，避免每个插件重复造轮子：
```ts
export interface AgentPlugin {
  id: string;                 // 如 'codex' | 'antigravity' | 'my-custom-agent'
  displayName: string;
  version: string;
  detect(): Promise<boolean>; // 检测本机是否存在该 Agent 的会话目录
  listSessions(opts?: ListOptions): Promise<SessionSummary[]>;
  parseSession(sessionId: string): Promise<RawSessionGraph>;
}
```

- **Phase 1（V1 首批内置 4 个适配器）**（参考 `magpie/internal/sessions` 与 `learning/magpie/会话导出器设计说明.md`）：
  1. `antigravity`（`~/.gemini/antigravity-cli/conversations/` 及桌面会话目录，目录型会话 + transcript）
  2. `codex`（`~/.codex/sessions/`，rollout JSONL、`compacted`、`ParentSession`、fork 去重）
  3. `workbuddy`（`~/.workbuddy/projects/`，OpenAI Agents SDK items）
  4. `dsh`（`~/.dsh/sessions/`，`parentSession`、`seedLength`、`delegationDepth`）
- **Phase 2（基于同一插件接口后续扩展，同时验证插件体系）**：
  5. `codebuddy`
  6. `pi`
  7. `opencode`
  8. `claude`
  > 注：对于本机未安装、无真实会话的客户端，解析器严格对照 `magpie` 源码实现，并编写合成夹具（fixtures）做单元测试覆盖。
- **外部 JS 插件加载**：
  - 启动时扫描 `~/.agent-handoff/plugins/`（支持单个 `.mjs` / `.js` 文件或带 `package.json` 的目录），通过标准 ESM `import()` 动态加载，校验接口字段后注册到 `PluginRegistry`。

### 5.7 交互界面与 MCP 契约

1. **CLI**：
   - `agent-handoff list [--agent <id>] [--cwd <path>] [--json]`
   - `agent-handoff export <agent>:<sessionId> [--out <dir>] [--copy-prompt]`
   - `agent-handoff ui [--port <port>]`（启动本地 HTTP 服务并打开浏览器）
   - `agent-handoff mcp`（以 stdio 模式启动 MCP Server）
   - `agent-handoff plugins`（查看内置与外部插件状态）
2. **轻量独立 Web UI（类似 Magpie 会话窗格 + 标准 Agent 对话窗口体验）**：
   - **左侧会话列表**：按 Agent、工作目录 (`cwd`)、关键字搜索过滤，卡片标注压缩次数、分支数、子代理数、未完成调用标记。
   - **顶部结构条 / 可折叠会话树**：清晰呈现 `fork` / `branch` 分叉点、`⊘ 压缩点`、`◌ 子代理`（含 `done/pending/aborted` 状态）、`⚠ 未完成调用`。
   - **主对话窗口（标准 Agent 聊天流）**：
     - 用户消息 / 助手回复消息流。
     - **Thinking / 思考内容**：独立可折叠区块展示。
     - **命令与工具调用历史**：结构化卡片（归一化类型 + 原始工具名 + 命令/参数 + `ok/error/pending` 状态徽章），默认显示压缩摘要，点击可展开原始完整输出。
     - **压缩点横幅**：嵌在对话流原位置，显示压缩摘要，支持一键展开压缩前原文。
     - **子代理卡片**：嵌在主会话流或侧栏中，点击即可进入查看子代理完整对话流（递归支持子子代理）。
     - 支持在「标准对话视图」与「导出 Markdown 预览」之间切换。
   - **顶部常驻操作**：**「导出到共享目录」**、**「复制完整引导词」**（粘贴即用）、**「打开导出目录」**。
3. **MCP Server（V1 为 stdio 模式）**：提供 3 个无副作用只读工具 + 1 个显式落盘导出工具：
   - `list_sessions(agent?, cwd?, query?, limit?)`（只读）
   - `read_handoff(agent, sessionId)`（只读：按需在内存中解析渲染并返回 `main.md` 与补充文件索引，带 `(agent, sessionId, mtime, size)` 内存缓存，不强制先落盘）
   - `read_supplement(agent, sessionId, target: 'history' | 'subagent', subagentPath?, anchorId?, query?, startLine?, endLine?)`（只读：基于同一内存缓存，支持按锚点、关键词或行号范围精准检索主会话或嵌套子代理的完整历史）
   - `export_session(agent, sessionId)`（显式写入：将递归三层文档包与 `assets/` 落盘到共享目录并返回文件路径与引导词）

---

## 6. 我先替你做的默认决策（你可以随时改）

以下细节在讨论中未单独指定，我按最实用原则先定为默认方案，请在审阅时确认：
1. **重复导出策略**：同一个 `agent + sessionId` 再次导出时，**覆盖更新**同一目录 `<agent>-<project>-<shortId>/`（通过原子写替换），保持共享目录路径稳定，避免堆积大量重复版本。
2. **导出引导提示词**：Web UI 和 CLI 的 `--copy-prompt` 会生成一份全面、粘贴即用的引导词，明确告诉目标 Agent `cwd`、`main.md`、如何通过锚点查 `history-full.md` 恢复压缩前历史与原始命令输出、如何按需查阅递归 `subagents/` 目录以及 MCP 回查方式。
3. **Web UI 技术选型**：使用 `Preact + Vite` 构建标准 Agent 对话窗口风格的轻量前端（~4KB 运行时，无 Electron），兼容 `--magpie-*` 变量。
4. **压缩器策略**：内置纯 TS 实现的 RTK 风格规则引擎（默认零外部依赖），同时通过 `OutputCompressor` 接口预留外部二进制过滤器插槽，方便后续接入或升级外部压缩工具。
5. **SQLite 读取方式**：使用 Node 22+ 内置 `node:sqlite`（或 Bun 内置 `bun:sqlite`）通过薄封装适配，避免 native addon 编译问题，保证跨 Windows/macOS/Linux 零痛点安装。
6. **插件与 Core 边界**：`AgentPlugin` 只负责发现与解析为 `RawSessionGraph`，树回溯、压缩/分支切分、子代理状态判定和递归渲染全部收口在 `packages/core`，降低外部插件编写门槛。
7. **子代理递归同构**：每个子代理目录（`subagents/<id>/`）与主会话完全同构，各自拥有独立的 `main.md`、`history-full.md`、`manifest.json` 及嵌套 `subagents/`。
8. **MCP 传输与缓存**：V1 提供 stdio 模式（`agent-handoff mcp`），`read_handoff` / `read_supplement` 走带 `mtime` 失效的内存按需解析，无磁盘副作用；Streamable HTTP MCP 留待 V2。
9. **分支导出范围**：V1 默认导出最新活跃 leaf（放弃的分支保留在 `history-full.md` 并可在 Web UI 树中只读查看）；手动挑选非活跃分支导出留待 V2。

---

## 7. 留给实现阶段的自由度（What's Left to the Builder）

- Monorepo 具体包管理工具（pnpm / npm workspaces）与构建脚本配置。
- Web UI 的具体视觉样式与交互细节（需满足标准 Agent 对话窗口体验：完整呈现 fork/branch、压缩点、子代理、命令调用卡片、Thinking 折叠块，并兼容 `--magpie-*` 变量）。
- 默认内置压缩器的具体正则规则集与行数阈值（需配备充分的单元测试样例）。
- Phase 1 四个适配器（`antigravity`、`codex`、`workbuddy`、`dsh`）的具体开发顺序与夹具组织方式。

---

## 8. 后续待办（V2 Backlog）

- **RTK 可选压缩配置项（`rtk log` / `rtk summary`）**：在配置中支持开关/模式（如 `compressor.mode: "builtin" | "rtk-log" | "external"` 或环境变量 `AGENT_HANDOFF_USE_RTK=1`）。对超长通用 `shell` 日志优先通过 `stdin` 管道交给本机 `rtk log`（零 PATH 劫持、零副作用）或只读临时文件交给 `rtk summary` 压缩；未安装 `rtk`、超时或压缩后未变短时自动静默回退到内置纯 TS 压缩器，与内置的 `read` / `search` / `git` / 测试框架规则互补。
- **跨平台轻量桌面客户端（Windows / macOS / Ubuntu）**：基于 Tauri 2（复用系统 WebView2 / WKWebView / WebKitGTK，体积小、无 Electron）包装现有 `packages/web` + 本地服务，并支持 `agent-handoff ui --app` 独立窗口模式。
- **Phase 2 适配器**：基于现有 `AgentPlugin` 接口扩展 `codebuddy`、`pi`、`opencode`、`claude`。
- **Magpie Page + Host 插件壳**（`packages/magpie-plugin`）。
- **进阶能力**：手动选择非活跃分支导出、Streamable HTTP MCP、Claude ↔ Codex 原生会话写回（`--resume`）。
