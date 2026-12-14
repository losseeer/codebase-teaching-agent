# 01 · 总体架构

## 1. 设计目标与原则

Codebase Tutor 的架构围绕四条约束展开：

1. **本地优先**：引擎只监听 `127.0.0.1`，源码不出本机；外部模型调用是唯一出网点，且有来源闸、密钥过滤与出网日志。
2. **只读学习**：不提供写文件工具，所有工具 `effect: read`。因此没有代码 Agent 的权限与审核负担。
3. **确定性打底，模型增强**：索引、依赖图、四类静态事实、规则题、规则判分都不依赖模型；不配模型也能完成导入与部分练习，模型只是增强档。
4. **可审计**：每个回合同时写三类账本（仓库 `journal.jsonl`、引擎 `engine.jsonl`、模型 `llm.log`），靠 traceId / runId 关联。

## 2. Monorepo 分层

```
┌──────────────────────────────────────────────────────────────────┐
│ packages/gui · React 界面（浏览器进程）                           │
│   views / agent / map / source / api / journal                    │
└───────────────▲──────────────────────────┬───────────────────────┘
                │ HTTP + SSE（/api/*）      │ 只 import contract / domain
┌───────────────┴──────────────────────────▼───────────────────────┐
│ packages/engine · Fastify 服务（Node 进程）                       │
│   adapter/inbound/http  →  application/use-case + orchestration   │
│                          →  application/port（接口）              │
│                          ←  adapter/outbound（LLM/沙箱/持久化/MCP）│
└───────┬──────────────────────┬───────────────────────┬───────────┘
        │                      │                       │
┌───────▼────────┐   ┌─────────▼─────────┐   ┌─────────▼─────────┐
│ analysis       │   │ contract          │   │ platform          │
│ 解析/边/图/事实 │   │ zod schema + 类型 │   │ 文件/路径/ID/日志 │
└───────┬────────┘   └───────────────────┘   └─────────┬─────────┘
        │                                              │
        └──────────────────────┬───────────────────────┘
                        ┌──────▼──────┐
                        │ domain      │  共享内核：领域模型 + 纯函数（零依赖）
                        └─────────────┘
```

依赖方向是单向的，由 `packages/engine/src/architecture.test.ts` 守卫：

- `domain` 不依赖任何 workspace 包；`contract` 只依赖 `zod`（与 `domain` 平行，不互相依赖）；`platform` 只依赖 `domain` 与 Node 内置。
- `analysis` 依赖 `domain` + `platform`；`engine` 可依赖前四者；`gui` 只依赖 `contract` + `domain`，**禁止** import `platform` 与 `engine`。
- 应用层（`application/*`）不得直接依赖具体适配器，必须经 `infrastructure/composition-root.ts` 转出。

## 3. 引擎的六边形结构

| 目录 | 角色 | 代表文件 |
|---|---|---|
| `adapter/inbound/http` | 入站适配器：Fastify 路由与 SSE | `create-app.ts`、`controllers/*.controller.ts`、`stream.ts`、`budget-gate.ts` |
| `application/use-case` | 用例层：一个业务动作一个函数 | `chat.ts`、`exercises.ts`、`diagrams.ts`、`settings.ts`、`repositories.ts` |
| `application/orchestration` | 跨用例编排：回合、线程、计费 | `scoped-turn.ts`、`teaching-turn.ts`、`paid-turn.ts`、`threads.ts` |
| `application/port` | 出站端口接口（只声明形状） | `llm-provider.ts`、`chat-store.ts`、`diagram-store.ts`、`exercise-ports.ts` |
| `application/runtime` | 运行期登记表与不变量 | `turn-registry.ts`、`generation-registry.ts`、`turn-checkpoint.ts`、`turn-audit.ts` |
| `adapter/outbound` | 出站适配器实现 | `llm/*`、`persistence/*`、`sandbox/*`、`integrations/*`、`security/*` |
| `infrastructure` | 组合根与进程生命周期 | `composition-root.ts`、`bootstrap.ts`、`profile-scheduler.ts` |
| 领域实现目录 | 纯业务逻辑（不含 HTTP/DB） | `importer/`、`indexer/`、`summarizer/`、`facts/`、`turn/`、`source/`、`exercises/`、`diagram/`、`learner/`、`cost/` |

一个请求的典型走向：

```
HTTP 请求
  → controller（解析参数、调用用例、把结果转成响应/SSE 帧）
    → use-case（校验仓库状态、组装依赖）
      → port 接口（ChatStore / LlmProvider / DiagramStore …）
        → 出站适配器（SQLite / fetch / 子进程）
```

## 4. 运行时拓扑

| 组件 | 地址 | 说明 |
|---|---|---|
| 引擎 | `127.0.0.1:3001`（`ENGINE_PORT` 可改） | Fastify；`VITEST` 置位时不监听端口，由测试自己启动 |
| 界面 | `127.0.0.1:3000`（Vite） | `/api` 通过 Vite proxy 转发到引擎；`VITE_ENGINE_ORIGIN` 可切目标 |
| 广播通道 | `GET /api/events`（SSE） | 导入进度、仓库更新、图更新、题目进度、Agent 轨迹 |
| 轮次流 | `POST .../map-chat/stream`、`.../practice-chat`、`/api/sessions/:id/messages` | 逐帧输出思考、工具动作、正文增量 |

引擎启动顺序（`packages/engine/src/server.ts`）：

1. `loadDotEnv()` 先加载项目根 `.env`（已存在的环境变量优先）。
2. `createApp()` 装配 Fastify 与全部路由。
3. 注册三个 `onClose` 钩子，按反向执行：释放挂载仓库 → 关闭外部 MCP 子进程 → flush 日志。
4. `app.listen({ port, host: "127.0.0.1" })`。
5. `installShutdownHandler()` → `runStartupReadings()` → `startProfileScheduler()`。

`runStartupReadings()` 做四件事：补默认画像、打印访问控制读数、后台探测沙箱隔离、安装出厂技能、检查预算闸门是否因未配单价而失效。

## 5. 请求生命周期（HTTP 层）

`create-app.ts` 注册的钩子按顺序生效：

1. **CORS**：只放行 `isTrustedOrigin(origin)` 的来源（回环地址 + `TUTOR_ALLOWED_ORIGINS`）。
2. **trace**：`onRequest` 写入 `x-trace-id` 响应头，并在 AsyncLocalStorage 中开启 trace 上下文；`onResponse` 记录 `http` 事件与耗时。
3. **来源闸**：非可信 `Origin` 直接 403（`reason: origin_not_trusted`）。这是撤除登录后的唯一 Web 闸。
4. **懒挂载**：路径参数含 `repositoryId` 时调用 `importer.ensureMounted()`；失败回 404 并带 `repositoryMountReason`：
   - `not_in_catalog`：地址簿里没有；
   - `directory_missing`：目录被移走；
   - `artifacts_incomplete`：`.tutor/tutor.db` 不完整或损坏。
   例外：`DELETE /api/repositories/:repositoryId` 不做懒挂载。
5. **控制器**：九个 `register*Routes` 依次注册。

预算闸门（`adapter/inbound/http/budget-gate.ts`）不挂在全局钩子上，而是在每个付费回合开始前检查月度用量；触顶时该回合退化为不花 token 的本地规则回复。

## 6. 四条主数据流

### 6.1 导入仓库

```
路径校验 → submit() 入队
  → analyze: 扫描索引(含内容哈希) → 依赖图 → 导入估算
  → attach: 打开 .tutor/tutor.db → 摘要(L1) → 四类静态事实
  → 注册到内存 + 写地址簿 → 启动文件监听 → 广播 import.progress / repository.updated
```

导入任务串行执行（`ImportService.queue`），同一仓库的重分析另有去重队列：一轮在途时新变更先累积，结束后合并再跑。

### 6.2 代码问答（teaching / map / practice）

```
用户输入 + scopeRef
  → 组装上下文（文件摘录 / 目录清单 / 图快照 / 事实清单 / 技能清单）
  → 工具循环：模型 → tool_calls → 执行只读工具 → 回填结果 → 再问模型
  → 无工具调用时产出正文；期间逐帧 SSE 推送进度与正文增量
  → 落库线程消息 + 写审计线
```

### 6.3 架构图

```
map 工作区对话（带 set_diagram 工具）
  → 引擎核对 node.ref 是否能在索引/依赖图中找到
  → 边 origin 只降不升（static > code > inferred）
  → 整张 draw 按流向分层排版，同通道边分车道
  → 每次结构改动存一版快照（上限 20）
  → 更新与几何拖动分离：几何走 PUT .../geometry，不存版本、不经模型
```

### 6.4 练习

```
选主题/目标单元（ZPD）
  → 出题（规则 / LLM rubric / 代码题生成，含分段生成与定向修复）
  → 落题库缓存（按内容版本 + 图指纹 + 题面版本 + 模型版本）
  → 作答：set_match / rubric / 沙箱执行判分
  → 写 journal + SM-2 复习排期 → 更新掌握度
```

## 7. 状态与持久化

| 存储 | 位置 | 内容 |
|---|---|---|
| 仓库产物库 | `<repo>/.tutor/tutor.db` | `repository_state`、`summaries`、`static_fact`、`exercise_cache`、`review_schedule`、`diagram`、`chat_session`、`chat_message`、`turn_checkpoint`、`schema_version` |
| 仓库审计线 | `<repo>/.tutor/journal.jsonl` | 回合、工具、判分、画布等技术事件 |
| 全局学习库 | `~/.codebase-tutor/learner.db` | 主题表、跨仓贡献、仓库元信息 |
| 地址簿 | `~/.codebase-tutor/repositories.json` | 已导入仓库路径列表（最近使用在后） |
| 工具配置 | `~/.codebase-tutor/` | `llm-settings.json`、`llm-profiles.json`、`mcp.json`、`skills/`、`profile.md` |
| 日志 | `~/.codebase-tutor/engine.jsonl`、`llm.log` | 引擎工作日志、逐次模型调用对账日志 |

内存中另有：已挂载仓库表（默认最多 3 个，LRU 驱逐）、导入任务表、重分析队列、监听挂起登记、回合登记表、生成任务登记表。

## 8. 可观测性

四类记录，职责不重叠：

| 记录 | 写什么 | 不写什么 |
|---|---|---|
| `engine.jsonl`（`traceEngine`） | 进程活动：启动、挂载、HTTP、降级、生成 | 对话语义、模型正文 |
| `llm.log`（`call-log.ts`） | 每一发 `LlmProvider` 调用的 token、耗时、场景、错误 | 走本机 Ollama 的摘要（自己 fetch，不进这条线） |
| `journal.jsonl`（仓库内） | 回合步骤、工具调用、判分、画布改动 | 源码正文 |
| 前端 journal | 界面侧事件，失败重试后上报 | — |

Agent 轨迹（`agent.trace` 广播 + `TraceHistory`）按 runId 聚合，供界面回放一回合的模型/工具步骤。

## 9. 失败与降级策略

| 场景 | 行为 |
|---|---|
| 未配置模型 | 导入照常（摘要走确定性档）；对话与 LLM 出题在发请求前被挡下 |
| 模型摘要失败 | 单个文件回落到本地确定性摘要，`roleSource` 记为 `structure` |
| 预算触顶 | 回合退化为本地规则回复，计入 `degradedTurns` |
| 沙箱隔离探测不通过 | 代码题域整体禁用（`SandboxUnavailableError`），理解题与分析题不受影响 |
| 工具轮次用完 / 预算不足 | 注入收尾提示，要求模型基于已读内容作答，标记 `stoppedBy` |
| 前端连不上引擎 | 保留本地仓库选择，提供手动重验；`EngineOffline` 视图 |
| 仓库目录被移走 | 保留地址簿条目，界面给 `MountBlocked`，不自动重新导入（重新分析要花钱） |
