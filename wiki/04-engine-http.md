# 04 · 引擎 HTTP 层、用例与持久化

对应目录：`packages/engine/src/adapter/inbound/http`、`application/`、`adapter/outbound`、`infrastructure/`。

## 1. 启动与装配

### 1.1 进程入口 `src/server.ts`

```ts
loadDotEnv();                       // 先读项目根 .env
export const app = await createApp();// 装配 HTTP（不监听）
app.addHook("onClose", ...);        // 反向执行：释放仓库 → 关 MCP 子进程 → flush 日志
await app.listen({ port: 3001, host: "127.0.0.1" });
installShutdownHandler(...);        // SIGINT/SIGTERM，最长等 1.5s
runStartupReadings();               // 默认画像 / 访问控制读数 / 沙箱探测 / 出厂技能 / 预算提示
startProfileScheduler();
```

`VITEST` 环境变量置位时不监听端口，测试用 `inject()` 或自行 `listen({ port: 0 })`。

### 1.2 HTTP 装配 `adapter/inbound/http/create-app.ts`

| 顺序 | 钩子 | 作用 |
|---|---|---|
| 1 | `@fastify/cors` | 只放行 `isTrustedOrigin(origin)`；必须在来源闸之前注册 |
| 2 | `onRequest` | 写 `x-trace-id` 响应头，`runWithTrace(request.id)` 开启 trace 上下文 |
| 3 | `onRequest` | 来源闸：非可信 `Origin` 回 403（`reason: origin_not_trusted`）；无 `Origin`（curl）或 `OPTIONS` 放行 |
| 4 | `onResponse` | 记录 `http` 引擎日志（方法、URL、状态、耗时） |
| 5 | `preHandler` | 懒挂载：参数含 `repositoryId` 时 `importer.ensureMounted()`，失败 404 |
| — | `importer.on("event", broadcast)` | 导入/分析与仓库更新事件桥接到 SSE 广播 |
| 6 | 路由注册 | platform → settings → repository-read → learner → diagram → exercise → chat → teaching → thread |

Fastify logger 级别由 `LOG_LEVEL` 控制，默认 `warn`。

### 1.3 懒挂载细节

`ImportService.ensureMounted(repositoryId)` 的行为：

1. 已在内存 → 更新 LRU 并返回；
2. 不在地址簿 → `not_in_catalog`；
3. 目录不存在 → `directory_missing`；
4. 打不开 `tutor.db` 或缺 `index/analysis/estimate` → `artifacts_incomplete`；
5. 成功 → 打开数据库句柄、计算新鲜度、启动监听、按 LRU（默认上限 `TUTOR_MAX_MOUNTED=3`）驱逐最久未用仓库。

**不会**因新鲜度判定为 `stale` 自动重新分析——重新分析要花钱，由用户显式触发。

## 2. 路由全表

以下按控制器分组。所有 `/api/repositories/:repositoryId/*` 路由都会先经过懒挂载钩子。

### 2.1 platform（`platform.controller.ts`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET | `/api/repositories` | 地址簿清单 + 挂载态 + 新鲜度 + 预算提示 |
| POST | `/api/repositories/:repositoryId/mount` | 显式挂载，返回新鲜度 |
| DELETE | `/api/repositories/:repositoryId` | 移出地址簿；`?artifacts=1` 同时删 `.tutor/` |
| POST | `/api/repositories/:repositoryId/watch` | 挂起/恢复文件监听（`paused`、`ttlMs`） |
| POST | `/api/imports` | 提交导入任务（`path`、`summaryHeaderComments`、`summaryConcurrency`） |
| GET | `/api/imports/:jobId` | 查询导入任务 |
| POST | `/api/imports/pick-directory` | 桌面目录选择器（平台适配） |
| POST | `/api/repositories/:repositoryId/journal` | 前端事件写入仓库审计线 |
| GET | `/api/events` | 全局 SSE 广播（见 §3） |
| GET | `/api/external` | 外部工具面：装了哪些 Skill/MCP、被谁跳过（零 token） |
| POST | `/api/sandbox/reprobe` | 重新探测沙箱隔离 |

### 2.2 settings（`settings.controller.ts`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET/PUT | `/api/llm/settings` | 读取/更新 LLM 运行时设置（密钥只回显掩码） |
| GET | `/api/llm/profiles` | 模型配置列表 |
| POST | `/api/llm/profiles` | 新建/保存配置 |
| DELETE | `/api/llm/profiles/:id` | 删除配置 |
| POST | `/api/llm/profiles/:id/activate` | 激活配置；支持 `force`：连通性检查照做但不阻断，失败原因放进 `notice`（配置写错时仍能切过去修） |
| POST | `/api/llm/profiles/capture` | 把当前运行时设置存为配置 |
| POST | `/api/llm/profiles/test` | 试连 |
| GET/PUT | `/api/profile` | 用户画像（Markdown 文本） |
| POST | `/api/profile/chat` | 通过对话改画像 |
| POST | `/api/text/edit` | 文本润色 |
| GET/POST | `/api/skills` | 技能清单 / 新建技能 |
| POST | `/api/skills/upload` | 上传技能包（base64） |
| GET/PUT/DELETE | `/api/skills/:name` | 读写/删除技能主文件 |
| GET | `/api/skills/:name/diff` | 与上一版比较 |
| GET/PUT | `/api/skills/:name/files/:file` | 读写技能子文件 |
| POST | `/api/skills/:name/files` | 新建子文件 |
| POST | `/api/skills/restore` | 恢复出厂技能 |
| GET/PUT | `/api/mcp/config` | MCP 配置 |
| GET | `/api/repositories/:repositoryId/cost` | 成本汇总（可按 sessionId 过滤） |
| PUT | `/api/repositories/:repositoryId/settings` | 设置月度预算 |

### 2.3 repository-read（`repository-read.controller.ts`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/repositories/:repositoryId/index` | 仓库索引 |
| GET | `/api/repositories/:repositoryId/report` | 导入报告（索引 + 成本估算摘要） |
| GET | `/api/repositories/:repositoryId/source?path&line` | 读取源码片段 |
| GET | `/api/repositories/:repositoryId/agent-surface?scope&operation` | 当前工作区可用工具与技能清单 |
| GET | `/api/repositories/:repositoryId/trace?limit&scope&threadId` | 历史轨迹回放 |
| GET | `/api/repositories/:repositoryId/practice` | 练习汇总 |
| GET | `/api/repositories/:repositoryId/learner` | 仓库学习档案 |

源码读取的失败语义（由 `ReadFailure` 翻成状态码）：

| 种类 | 状态码 |
|---|---|
| `repository-missing` / `source-not-found` / `source-blocked` / `source-not-indexed` / `source-unreadable` | 404 |
| `source-out-of-bounds` | 400 |
| `source-too-big` | 413 |

### 2.4 learner（`learner.controller.ts`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/learner/profile` | 跨仓学习画像 |
| GET/POST | `/api/topics` | 主题列表 / 新建 |
| PATCH/DELETE | `/api/topics/:topicId` | 改名/改提示 / 删除 |
| POST | `/api/topics/:topicId/merge` | 合并主题 |

### 2.5 diagrams（`diagrams.controller.ts`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET/POST | `/api/repositories/:repositoryId/diagrams` | 图列表 / 新建空白图 |
| GET | `/api/repositories/:repositoryId/diagrams/:diagramId` | 读图（含 warnings 与节点→文件映射） |
| PATCH | `.../diagrams/:diagramId` | 改名 |
| DELETE | `.../diagrams/:diagramId` | 删图 |
| PUT | `.../diagrams/:diagramId/geometry` | 只改几何（不存版本、不经模型） |
| POST | `.../diagrams/:diagramId/restore` | 回滚到某个版本 |

### 2.6 exercises（`exercises.controller.ts`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET | `/api/repositories/:repositoryId/exercises` | 题库 |
| POST | `/api/repositories/:repositoryId/exercises` | 出题（`kind/type/targetUnitId/tag/tagId/variantNonce/jobId`） |
| DELETE | `.../exercises/:exerciseId` | 删题 |
| POST | `.../exercises/:jobId/cancel` | 取消生成 |
| POST | `.../exercises/:exerciseId/answer` | 提交作答 |
| POST | `.../exercises/:exerciseId/explain` | 请求讲解 |

### 2.7 chat（`chat.controller.ts`）

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/repositories/:repositoryId/map-chat/stream` | 架构全景对话（SSE） |
| POST | `/api/repositories/:repositoryId/practice-chat` | 练习答疑对话（SSE）；请求可带 `explainMode`，后端按"本题本轮是否已判分"复核 |
| POST | `/api/turns/stop` | 停止指定 `turnId` |

### 2.8 teaching（`teaching.controller.ts`）

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/sessions` | 创建教学会话（绑定 `scopeRef`） |
| GET | `/api/sessions/:sessionId` | 读会话 |
| PATCH | `/api/sessions/:sessionId/settings` | 改教学档位 |
| POST | `/api/sessions/:sessionId/messages` | 发消息（SSE 流式） |

### 2.9 threads（`threads.controller.ts`）

| 方法 | 路径 | 作用 |
|---|---|---|
| GET/POST | `/api/repositories/:repositoryId/threads` | 按 scope 列线程 / 新建 |
| GET | `/api/threads/:threadId/messages` | 线程消息 |
| DELETE | `/api/threads/:threadId/messages/:messageId` | 软删消息（可连带删提问） |
| PATCH | `/api/threads/:threadId` | 改名 / 重新绑定 scopeRef |
| DELETE | `/api/threads/:threadId` | 删线程 |

## 3. SSE 传输

`adapter/inbound/http/stream.ts`：

- `openSseStream(reply)`：设置 `text/event-stream` 头与禁用缓存，返回写入函数；
- `openEventStream(...)`：订阅全局广播、定时 ping、关闭时取消订阅。

两类流：

1. **全局广播** `GET /api/events`。事件词表见 `contract.serverEventSchema`：
   `import.progress`、`repository.updated`、`diagram_updated`、`exercise.progress`、`agent.trace`。
2. **回合流**（map-chat / practice-chat / teaching messages）。帧词表见 `contract.scopedStreamProgressSchema`：

```
thinking | reading(path) | searching(query) | loading_skill(skill)
editing_diagram | querying_facts | calling_external
progress(payload) | delta(delta)
error(error) | aborted(scene) | done(...)
```

帧词表是唯一登记处，引擎与界面两侧都有编译期穷尽守卫。

## 4. 控制器 → 用例

| 控制器 | 主要用例 |
|---|---|
| platform | `listCatalogUseCase`、`forgetRepositoryUseCase`、`healthUseCase`、`externalSurfaceUseCase`、`journal-ingest` |
| settings | `settings`（LLM/画像/技能/MCP/成本）、`profiles`、`skills`、`text-edit`、`mcp`、`profile-daemon` |
| repository-read | `repository-read`、`agent-surface`、`trace-history` |
| learner | `learner`、跨仓画像 |
| diagrams | `diagrams`（读/建/改/删/几何/回滚） |
| exercises | `exercises`（出题、取消、作答、讲解、题库） |
| chat | `chat`（`prepareMapChat/runMapChat`、`preparePracticeChat/runPracticeChat`、`stopTurn`） |
| teaching | `teaching`（`prepareTeachingTurn/runTeachingTurn`）、`threads` |
| threads | `threads`（列表、创建、消息、改名、删除） |

## 5. 用例文件清单

`packages/engine/src/application/use-case/`：

| 文件 | 职责 |
|---|---|
| `agent-surface.ts` | 按工作区（teaching/map/practice）给出可用工具与技能清单 |
| `chat.ts` | map/practice 对话的准备与执行、停止回合 |
| `diagrams.ts` | 图的增删改查、几何保存、版本回滚 |
| `exercises.ts` | 出题、取消、作答、讲解、题库列表/删除 |
| `health.ts` | 健康检查 |
| `integrations.ts` | 外部工具面（Skill/MCP 状态） |
| `journal-ingest.ts` | 前端 journal 事件落库 |
| `learner.ts` | 跨仓学习画像、主题增删改并 |
| `mcp.ts` | MCP 配置读写与连接状态 |
| `profile.ts` / `profiles.ts` / `profile-daemon.ts` | 用户画像读写、默认画像、画像守护 |
| `repositories.ts` | 地址簿、挂载、忘记、监听挂起 |
| `repository-read.ts` | 索引/源码/报告/练习摘要/学习档案的只读入口 |
| `settings.ts` | LLM 设置读写（密钥掩码）、单价与预算 |
| `skill-diff.ts` | 技能版本差异 |
| `skills.ts` | 技能 CRUD、上传、恢复出厂 |
| `teaching.ts` | 教学会话创建、设置、发消息 |
| `text-edit.ts` | 文本润色 |
| `threads.ts` | 线程 CRUD |

编排层 `application/orchestration/`：

| 文件 | 职责 |
|---|---|
| `scoped-turn.ts` | map/practice 回合的流式装配与收尾 |
| `teaching-turn.ts` | teaching 回合（会话历史 + 教学策略） |
| `paid-turn.ts` | 付费回合的预算前置检查与计费登记 |
| `threads.ts` | 线程解析/创建/标题生成 |

运行期 `application/runtime/`：

| 文件 | 职责 |
|---|---|
| `turn-registry.ts` | 在途回合登记，供 `POST /api/turns/stop` 中止 |
| `generation-registry.ts` | 出题等长任务的登记与取消 |
| `settle-generations.ts` | 进程退出前收敛在途生成 |
| `turn-checkpoint.ts` | 工具轮检查点（续跑、await_user、error） |
| `turn-audit.ts` / `trace-history.ts` | 回合审计线与历史轨迹聚合 |
| `turn-invariants.ts` | 回合不变量断言 |

## 6. 端口（application/port）

| 端口 | 关键方法 |
|---|---|
| `llm-provider.ts` | `LlmProvider.complete(input)`；`LlmAbortedError`、`flagTruncatedReply` |
| `chat-store.ts` | 会话/消息读写、软删 |
| `summary-store.ts` | 摘要缓存读写 |
| `diagram-store.ts` | 图与版本读写 |
| `exercise-store.ts` | 题库、判分结果、复习排期 |
| `progress-store.ts` | 复习队列与进度 |
| `exercise-ports.ts` | 出题所需依赖集合（LLM、沙箱、审计等） |
| `exercise-decline.ts` | 出题拒绝错误（`ExerciseDeclinedError`） |
| `audit-sink.ts` | `AuditLine` 审计线写入 |

## 7. 组合根与生命周期

`infrastructure/composition-root.ts` 只做三件事：

1. 实例化运行期单例 `importer`、`exercises`、`learnerStore`；
2. 恢复 GUI 侧 LLM 设置（`restoreLlmRuntimeSettings()`），提供 `teachingLlm()` / `lightLlm()` 按角色取 provider；
3. 以命名空间转出适配器能力，避免用例层直接 import 适配器。

`infrastructure/bootstrap.ts`：

- `releaseMountedRepositories()`：关闭 watcher 与 SQLite 句柄；
- `releaseExternalTools()`：关闭 MCP 子进程；
- `flushAuditLines()`：等待 `engine.jsonl` 与 `llm.log` 写队列；
- `runStartupReadings()`：默认画像、访问控制读数、沙箱探测、出厂技能、预算闸门；
- `installShutdownHandler()`：SIGINT/SIGTERM 收尾，1.5s 超时保护。

## 8. 持久化（SQLite）

数据库位置：`<repo>/.tutor/tutor.db`，用 `better-sqlite3` 同步打开。schema 定义在 `adapter/outbound/persistence/database-schema.ts`，建表语句为唯一形状声明，另有列对账（`declared-columns.ts`）为旧库补列。

| 表 | 主键 | 内容 |
|---|---|---|
| `schema_version` | — | 结构版本 |
| `repository_state` | `repository_id` | 索引、估算、分析、设置 JSON |
| `summaries` | `cache_key` | L1 摘要缓存（键含契约版本与模型版本） |
| `static_fact` | `(repository_id, kind, path)` | 四类静态事实，一文件一行 |
| `exercise_cache` | `(repository_id, content_version, kind, target_unit_id)` | 题目成品与标准答案 |
| `review_schedule` | `(repository_id, exercise_id)` | SM-2 复习排期 |
| `diagram` | `(repository_id, diagram_id)` | 画布与版本快照 |
| `chat_session` | `id` | 线程头（scope、scopeRef、标题、设置快照、软删） |
| `chat_message` | `id` | 线程消息（含失败标记与软删） |
| `turn_checkpoint` | `(thread_id, scene, round)` | 工具轮检查点，过 TTL 由读侧清理 |

仓储适配器（`adapter/outbound/persistence/`）：

- `database.ts`：打开库、加载 native binding、执行 schema；
- `repository-handle.ts`：一个仓库的库连接 + 审计线生命周期；
- `state-repository.ts`、`summary-repository.ts`、`fact-repository.ts`、`exercise-repository.ts`、`review-repository.ts`、`diagram-repository.ts`、`chat-repository.ts`、`checkpoint-repository.ts`：按表划分的读写口。

全局学习库 `~/.codebase-tutor/learner.db` 由 `learner-store.ts` 管理，存主题、跨仓贡献与仓库元信息，与仓内产物分家。

## 9. 日志与审计

| 日志 | 实现 | 内容 |
|---|---|---|
| `engine.jsonl` | `platform/trace/engine-log.ts` 的 `traceEngine()` | 启动、挂载、HTTP、降级、生成等进程事件；JSONL 追加 + 控制台摘要 |
| `llm.log` | `adapter/outbound/llm/call-log.ts` | 每一发 `LlmProvider` 调用的场景、模型、token、耗时、结果 |
| 仓库 `journal.jsonl` | `adapter/outbound/persistence/journal.ts` | 回合步骤、工具调用、判分、画布改动 |
| 出网日志 | `adapter/outbound/security/egress-log.ts` | 哪些仓内源码进入了模型上下文 |

`TUTOR_ENGINE_LOG=off` / `TUTOR_LLM_LOG=off` 可只打控制台；写失败只告警，不影响主流程。

## 10. 安全边界

1. **只监听回环**：`host: 127.0.0.1`，不对外。
2. **来源闸**：浏览器请求必须带可信 `Origin`（回环或 `TUTOR_ALLOWED_ORIGINS` 精确到端口），否则 403。这是撤除登录后的唯一 Web 闸。
3. **密钥过滤**：索引与源码读取共用 `domain/secret-filter.ts` 与 `read-file.ts` 的 `deniedSecretNameReason`，含密钥的文件不入索引、不提供源码、不读给模型。
4. **源码边界**：`source` 读取校验路径必须落在仓库内（越界 400），并限制 `MAX_FILE_BYTES`（超出 413）。
5. **外部工具白名单**：MCP 的 `allowedTools` 不写 = 该 server 全部工具可见；配置默认关闭。
6. **出网可审计**：`egress-log` 记录每次进入模型上下文的源码来源。

## 11. 错误语义约定

- 路由层不抛裸异常：用例返回 `{ ok, value } | { ok, failure }` 或直接抛带 `reason` 的错误。
- 404 的 `reason` 用作界面分支：`not_in_catalog` 清本地选择；`directory_missing` / `artifacts_incomplete` 保留并给用户处置入口。
- 模型不可用、预算触顶、沙箱不可用都属于**可控降级**，用 200 + 降级字段表达，不用 5xx。
