# 05 · Agent 工具循环与对话

覆盖：`packages/engine/src/source/`（工具与取证）、`turn/`（回合与上下文）、`application/orchestration`（回合编排）、`diagram/`（画图）、`adapter/outbound/llm` 与 `integrations`（模型与外部能力）。

## 1. 一次回合的全貌

```
用户输入 + scope
  → 组装 system prompt 与上下文段（摘录 / 全景 / 图快照 / 事实清单 / 技能清单 / 画像）
  → 暴露工具（按工作区过滤 + 按 schema 体积决定常驻/按需）
  → 工具循环：
       模型 → tool_calls → invoker 执行只读工具 → 回填 tool 消息
       ↑ 重复直到模型不再调用工具，或触达轮数/预算/用户提问/中止
  → 产出正文（可能带截断尾注）
  → 发 SSE 帧：progress/delta，最后 done / error / aborted
  → 落线程消息 + 写审计线（journal / llm.log / agent.trace）
```

## 2. 工具清单

### 2.1 内部工具（`source/tools/registry.ts`）

| 分组 | 工具 | 可用范围 | 前置条件 |
|---|---|---|---|
| `repo` | `read_file`、`search_code`、`grep_code` | 全部工作区 | 有仓库路径 |
| `facts` | `query_facts` | 全部工作区（含代码问答） | 传入 `facts` 上下文；teaching 回合通过 pin 住库开通，回合结束释放 |
| `skills` | `read_skill`（读取技能正文） | 全部工作区 | 传入 `skills` 上下文 |
| `diagram` | `set_diagram` | 仅 map | 传入 `diagram` 上下文（含画布现状） |
| `ask` | `ask_user` | 仅 map | 本回合有可提问的 facet |
| 外部 | `mcp__<server>__<tool>` | 按配置 | MCP 已连接且命中白名单 |

所有内部工具都是**只读**（`effect: read`）。`read_file` 只允许读仓库根范围内的文件，且受行窗口与体积上限约束。

### 2.2 元工具（按需暴露时自动加入）

| 工具 | 作用 |
|---|---|
| `tool_search` | 在按需工具目录里按关键词找工具 |
| `tool_inspect` | 查看某个按需工具的参数 schema 与副作用 |
| `tool_call` | 执行一个按需工具（带参数） |

### 2.3 暴露策略（`source/tools/exposure.ts`）

```ts
AUTO_SCHEMA_BUDGET = 8_000   // auto 工具 schema 总字符预算
INLINE_INDEX_LIMIT = 10      // 按需目录 ≤10 条时内联进 system
```

规则：

1. 先按工作区与可用性过滤；
2. `exposure: "on-demand"` 或 auto 工具总 schema 超预算 → 收进按需目录；
3. 有按需目录时必定暴露 `tool_inspect` + `tool_call`；
4. 按需条目超过 10 条时再暴露 `tool_search`，否则把目录清单直接写进 system。

同一回合内工具数组只计算一次，中途不变化。

### 2.4 调用分发（`source/tools/invoker.ts`）

`ToolInvoker.invoke(call, context, { round, onTrace }, budgetGuard)`：

1. 解析模型返回的 tool call；
2. 在已暴露工具里查找；未知工具 → 回一条"没有这个工具"的 tool 消息；
3. 按需工具 → 引导模型先 `tool_inspect` / `tool_call`；
4. 执行并产出 `ToolOutcome`：`text`、审计记录、可选的 `stop`（`await_user`）；
5. 每步通过 `onTrace` 发 `agent.trace` 帧。

## 3. 工具循环（`source/tool-loop.ts`）

### 3.1 关键参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `maxRounds` | `DEFAULT_TOOL_ROUNDS = 100` | 工具轮数上限 |
| `maxTokens` | `DEFAULT_MAX_TOKENS = 8_000` | 输出预算 |
| `budgetGuard` | 无 | 每轮工具调用前检查预算，返回停止原因即收尾 |
| `interruptAtLimit` | `false` | 到上限时中断并保留检查点 |
| `checkpoint` | 无 | 提供时按轮落检查点，支持续跑 |

### 3.2 循环行为

- **重复调用**：同参数再次调用同一工具不执行，回一条"第 N 轮已调过，换参数或换工具"的提示（不消耗额度）。
- **轮数/预算到限**：给未应答的 tool_call 注入收尾提示，要求模型基于已读内容直接回答，标记 `stoppedBy: "rounds" | "budget"`。
- **用户提问**：`ask_user` 命中后本回合结束（`stoppedBy: "await_user"`），未执行的 sibling tool_call 回填"本轮改为先问用户"。一个回合最多问一次。
- **中止**：`signal.aborted` → 抛 `LlmAbortedError`，清检查点。
- **检查点**：每轮结束保存消息快照（`thread_id, scene, round, input_hash`）；续跑时恢复消息、轮次与审计累计。
- **上下文压缩**：每轮调用前 `compactTurnContext(messages)`，按上下文窗口份额裁剪旧消息，但保留最近几轮的工具结果。
- **审计**：文件读取、检索、技能读取、MCP 调用逐条累计，随结果或异常带出。

### 3.3 输出

`ReadToolLoopResult` 包含：最终 completion、累计 usage、轮数、`fileReads`、`codeSearches`、`skillReads`、`mcpCalls`、`resumedFromRound`、`stoppedBy`、`asked`、`interrupted` 等。

## 4. 回合入口（`turn/run-turn.ts`）

`runTurn(input)` 是统一入口，两条分支：

| 分支 | 条件 | 行为 |
|---|---|---|
| 有仓库路径 | 调用 `completeWithReadTool(...)` | 进入工具循环，开放读文件/检索/技能/事实/画图/外部工具 |
| 无仓库路径 | 单次 `provider.complete(...)` | 纯模型调用，不做工具取证 |

无论哪条分支，都会通过 `emitAgentTrace` 写 `agent.trace` 帧（`turn` / `model` / `tool` 三种 kind，`start` / `ok` / `error` / `aborted` / `limited` 五种 status），并在结束时汇总：轮数、读取文件数、检索次数、技能份数、外部调用次数、token 用量、finishReason。

`respondWithProvider(...)` 是教学场景的封装：组装上下文与 system prompt、记录出网来源（`recordEgress`）、调用 `runTurn`、追加用户/助手消息、返回 `TutorReply`。

## 5. 上下文组装

| 模块 | 作用 |
|---|---|
| `turn/context-teaching.ts` | 教学域：文件开头摘录、同文件符号位置、调用关系、按行窗口取段 |
| `turn/context-canvas.ts` | 架构全景：按目录分组的文件全景、画布选中范围清单、依赖邻域；目录内文件数与总行数受上下文份额限制 |
| `turn/context-excerpt.ts` | 源码摘录与行窗口 |
| `turn/prompts.ts` | 三个工作区的 system prompt：`teachingSystemPrompt`、map/practice 对应构建器；含证据边界、引用规范、输出约定、用户画像 |
| `turn/session.ts` | 教学会话状态（消息、设置、scopeRef） |

上下文体积由 `context-window.ts` 统一派生：`TUTOR_CONTEXT_WINDOW_TOKENS`（默认 1,000,000，低于 8000 按默认）按份额分配给读文件、查产物、摘录、整段上下文等，避免各处硬编码。

## 6. 三个工作区的对话编排

| 工作区 | 用例 | 流式路由 | 特点 |
|---|---|---|---|
| 代码问答（teaching） | `teaching.ts`：`prepareTeachingTurn` / `runTeachingTurn` | `POST /api/sessions/:sessionId/messages` | 绑定 `scopeRef`，带教学档位（引导/讲解）与学习快照；工具面含 `query_facts` |
| 架构全景（map） | `chat.ts`：`prepareMapChat` / `runMapChat` | `POST /api/repositories/:id/map-chat/stream` | 带 `set_diagram`、`query_facts`、`ask_user`、技能与外部工具；绑定目标可以是文件或目录 |
| 练习（practice） | `chat.ts`：`preparePracticeChat` / `runPracticeChat` | `POST /api/repositories/:id/practice-chat` | 绑定题目，工具面收窄；讲解模式由"本题本轮已判分"控制 |

编排层职责：

- `orchestration/scoped-turn.ts`：解析线程、装配流式输出、处理失败收尾（`failScopedTurn`）与打字机重放（`replayTypewriter`）；
- `orchestration/teaching-turn.ts`：教学会话历史、策略与学习档案；
- `orchestration/paid-turn.ts`：付费回合的预算前置与计费登记；
- `application/runtime/turn-registry.ts`：登记在途 `turnId`，`POST /api/turns/stop` 通过它中止；
- `generation-registry.ts`：出题等长任务登记，支持取消。

## 7. SSE 帧

帧词表定义在 `contract.scopedStreamProgressSchema`，引擎侧只产生这些类型：

| 帧 | 触发 |
|---|---|
| `thinking` | 模型思考开始 / 每轮之间 |
| `reading(path)` | `read_file` |
| `searching(query)` | `search_code` / `grep_code` |
| `loading_skill(skill)` | `read_skill` |
| `querying_facts` | `query_facts` |
| `editing_diagram` | `set_diagram` |
| `calling_external` | MCP 工具调用 |
| `progress(payload)` | 教学过程的聚合进度 |
| `delta(delta)` | 正文增量 |
| `error / aborted / done` | 收尾帧 |

`stream.ts` 的 `openSseStream` 负责帧编码与心跳，界面 `api/client.ts` 的 `sseStream` 负责解析。

## 8. 架构图生成

### 8.1 唯一写入口 `set_diagram`

`diagram/set-diagram.ts` 是画布结构的唯一写入口，工具 `set_diagram` 支持的动作：

```
draw / add_node / remove_node / add_edge / remove_edge
add_group / remove_group / relabel / move
```

规则：

1. `module` 节点的 `ref` 必须能核对：
   - `file:<仓内路径>`、`dir:<仓内目录>`、`symbol:<路径>#<名字>`、`group:<id>`；
   - `group:` 必须同时给 `files`；核不上整次拒写。
2. `module` 节点的依据与摘要由引擎按 `ref` 现算，agent 手填的丢弃。
3. 边 `origin` 只降不升：`static`（文件级 import 可证）> `code`（读过源码，有调用/派发边）> `inferred`（模型推断）。核不到证据就降档并记 `downgraded`。
4. 每次结构改动存一版快照，上限 `DIAGRAM_VERSION_LIMIT = 20`；回滚不追加新版本。
5. 几何拖动**不进**这里：`PUT .../geometry` 直接改坐标，不存版本、不写审计、不经模型。
6. `draw` 的目标解析：省略 `diagram` 时落到画布上正打开的那张（`openDiagramId`）；显式传 `"new"` 才新建；按 id 或名字找不到就拒写。模型把 `diagram` 写在 `edit` 里也接受。

### 8.2 校验与布局

| 模块 | 作用 |
|---|---|
| `diagram/facts-verify.ts` | 用静态事实（类型关系、运行时绑定）补充边的证据核对 |
| `diagram/auto-layout.ts` | `layoutIfUnplaced`：只为未定位节点补坐标；`layoutLayered`：按边方向分层（有限轮松弛，有环也能收敛），层内按邻居重心排序、整层居中，分组框按成员包围盒重算；`draw` 整张重画走分层布局，有向边不足两条时退回分组网格 |
| 前端 `packages/gui/src/map/diagramView.ts` | 渲染侧 `assignLanes`：同通道边按 id 排序左右错开，减少重合与交叉 |

上限：节点 120、边 240、名字 40 字符。

## 9. Skill 系统

- 技能是带 `SKILL.md` 的目录；`TUTOR_SKILLS_DIR` 可配置多个目录（`:` 或 `,` 分隔），默认 `~/.codebase-tutor/skills` 与 `~/.claude/skills`。
- 出厂预置三份技能在 `packages/engine/skills/`：`teach-code-concepts`、`project-visualization`、`exercise-code-concepts`。开机复制到第一处配置目录，同名不覆盖。
- 回合只把技能清单（名称 + 描述）贴在上下文尾部；正文由模型通过 `read_skill` 按需获取，避免常驻占用上下文。
- `skillsFs` 适配器负责 CRUD、上传、版本 diff 与恢复出厂；`skills-tool.ts` 定义 `read_skill` 工具。

## 10. MCP 外部工具

- 配置默认 `~/.codebase-tutor/mcp.json`，顶层 `mcpServers`，一段一个 server；
- `allowedTools` 为白名单，不写表示该 server 全部工具交给模型；
- 单次外部调用超时 `TUTOR_MCP_TIMEOUT_MS`，默认 20,000ms，每次调用现读；
- 外部工具以 `mcp__<server>__<tool>` 命名进入工具面，调用记 `McpCallAudit`；
- 子进程生命周期由 `integrations/clients.ts` 管理，进程退出时 `closeExternalTools()` 释放；
- `GET /api/external` 可零 token 查看装了哪些外部能力、被谁跳过。

## 11. 模型适配（`adapter/outbound/llm`）

| 文件 | 作用 |
|---|---|
| `provider.ts` | OpenAI / OpenAI-compatible 协议实现：请求、流式、工具调用、重试、超时 |
| `runtime.ts` | 运行时设置解析与 provider 构建（`buildLlmRuntimeProvider(role)`） |
| `profiles.ts` | 多模型配置的增删改查与激活 |
| `thinking.ts` | 思考档位（`off/low/high/max`）与能力表外的模型前缀映射 |
| `context-window.ts` | 上下文窗口 token 数与各类体积份额 |
| `usage.ts` | token 用量累计（含缓存命中/未命中） |
| `call-log.ts` | 每次调用写 `llm.log` |
| `conversation.ts` / `format.ts` | 消息编排与格式转换 |
| `proxy-fetch.ts` | 出站 fetch 封装（超时、错误翻译） |

行为要点：

- **协议**：仅 `openai` 与 `openai-compatible`；其他协议配了按未启用处理。
- **超时**：`TUTOR_LLM_TIMEOUT_MS` 默认 12,000ms；长输出任务会单独提高。
- **推理余量**：`TUTOR_LLM_REASONING_HEADROOM` 默认 6000，加在每次 `max_tokens` 上；填 0 关闭。
- **截断**：`finishReason === "length"` 时追加 `TRUNCATION_TAIL` 尾注，提示"说继续可以接着讲"。
- **中止**：用户停止抛 `LlmAbortedError`，与 SSE 断线区分。
- **计费**：usage 三档（未命中输入 / 命中缓存输入 / 输出）写入 call-log，供 `cost.ts` 汇总。

## 12. 相关测试

`source/*.test.ts`、`source/tools/tools.test.ts`、`turn/*.test.ts`、`diagram/*.test.ts`、`adapter/outbound/llm/*.test.ts` 覆盖：工具暴露与分发、重复调用跳过、轮数/预算收尾、检查点续跑、画布 ref 校验与边降档、provider 重试与用量累计。
