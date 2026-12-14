# 02 · 包职责与依赖关系

## 1. 总览

| 包名 | 目录 | 职责 | 依赖（workspace） | 主要外部依赖 |
|---|---|---|---|---|
| `@codebase-tutor/domain` | `packages/domain` | 领域模型、常量、纯函数；引擎与界面共享 | 无 | 无 |
| `@codebase-tutor/contract` | `packages/contract` | 引擎↔界面的运行时契约（zod schema + 类型） | 无 | `zod` |
| `@codebase-tutor/platform` | `packages/platform` | 进程侧原语：文件、路径、ID、文本、日志/trace | `domain` | Node 内置 |
| `@codebase-tutor/analysis` | `packages/analysis` | 代码分析流水线：解析、符号与边、图、静态事实 | `domain`、`platform` | `web-tree-sitter`、`@vscode/tree-sitter-wasm` |
| `@codebase-tutor/engine` | `packages/engine` | Fastify 服务、导入、Agent 工具循环、练习、持久化 | `analysis`、`contract`、`domain`、`platform` | `fastify`、`better-sqlite3`、`zod`、`@modelcontextprotocol/sdk`、`undici`、`ajv`、`fflate` |
| `@codebase-tutor/gui` | `packages/gui` | Vite + React 界面、画布、三工作区 | `contract`、`domain` | `react`、`vite`、`react-router-dom`、`codemirror`、`react-markdown` |

## 2. 依赖方向约束

```
domain  ←  platform  ←  analysis  ←  engine  ←  server.ts
   ↑                                        │
   └────────────  contract  ←───────────────┘
   ↑
   └────────────  gui（只依赖 contract + domain）
```

规则（由 `packages/engine/src/architecture.test.ts` 与各包 tsconfig 落实）：

1. `domain` 是零依赖内核，只放类型、常量与纯函数。
2. `contract` 只放跨进程可校验形状，导入方向是从引擎与界面**指向契约**，避免 schema 反向依赖实现。
3. `platform` 只允许 Node 环境使用；**界面不得 import `platform`**。
4. `analysis` 对引擎只暴露一个出口 `packages/analysis/src/index.ts`；DB 句柄与模型编排留在引擎侧。
5. 应用层（`application/`）不直接 import `adapter/outbound/*`，必须经组合根（`infrastructure/composition-root.ts`）转出。

## 3. 各包公开出口

### 3.1 domain

`packages/domain/src/index.ts` 聚合导出 18 个模块（下表按主题合并展示）：

| 模块 | 内容 |
|---|---|
| `repository-index.ts` | `RepositoryIndex`、`FileEntry`、`FileTreeNode`、`Hotspot`、`SourceAnchor`、`FileRole`、`UnreadableFile` |
| `dependency-graph.ts` | 依赖图数据结构（imports、calls、dispatch、symbols、`lspStatus`） |
| `static-facts.ts` | 四类静态事实类型（`CfgFileFact`、`DataflowFileFact`、`TypeRelationFileFact`、`RegistryFileFact`）、`FactKind`、`FACT_KINDS` |
| `repository-analysis.ts` | `RepositoryAnalysis`（索引 + 图 + 版本戳 + gitHead） |
| `diagram.ts` | 画布模型：`Diagram`、`DiagramNode/Edge/Group`、`DiagramEdit`、版本与上限常量 |
| `exercises.ts` | 题型枚举、`Exercise`、`ExerciseAnswer/Result`、`ExerciseCodeSlot` |
| `exercise-segments.ts` | 分段出题的段结构 |
| `learner-profile.ts` | 掌握度、复习排期、学习档案类型 |
| `journal.ts` | `JournalEvent`、事件类型词表 |
| `teaching-policy.ts` | `Pedagogy`、`DecompositionDepth`、`TeachingPolicy`、`TutorSession` |
| `language-capabilities.ts` | 九格能力矩阵与语言扩展名映射 |
| `route-endpoints.ts` | 入口点类型 |
| `secret-filter.ts` | 密钥文件名/内容判定规则 |
| `external-category.ts` | 外部依赖分类 |
| `import-estimate.ts` | 导入成本估算类型 |
| `tool-audit.ts` | 工具审计条目 |
| `engine-trace.ts` | 引擎日志事件类型 |

### 3.2 contract

`packages/contract/src/contracts.ts` 是引擎与界面之间唯一的运行时契约来源。全部类型由 zod schema 反推（`z.infer`）：

| 分组 | schema / 函数 |
|---|---|
| 导入 | `importJobSchema`、`jobPhaseSchema` |
| 仓库 | `repositoryFreshnessSchema`、`repositoryCatalogEntrySchema`、`repositoryMountReasonSchema` |
| 会话 / 线程 | `chatScopeSchema`、`chatThreadSchema`、`chatThreadMessageSchema`、`threadTitleFromQuestion()`、`isChatScope()` |
| 成本 | `costSummarySchema`、`costComponentSchema`、`costBucketSchema`、`costDaySchema`、`turnSceneSchema` |
| 流式帧 | `scopedStreamProgressSchema`（type 判别联合）、`ScopedStreamFrame`、`teachingProgressSchema` |
| 广播事件 | `serverEventSchema`、`agentTracePayloadSchema` |
| Agent 能力面 | `agentScopeSchema`、`practiceOperationSchema`、`agentToolEntrySchema`、`agentSurfaceSchema` |
| 轨迹回放 | `traceHistoryRunSchema`、`traceHistorySchema` |
| 练习 | `exerciseDeclineCodeSchema` |
| 校验工具 | `checkContract()`、`ContractViolation` |

`checkContract()` 的策略是**不静默降级、不补默认值**：形状不符直接抛 `ContractViolation`。

### 3.3 platform

| 模块 | 导出 | 作用 |
|---|---|---|
| `files.ts` | 文件读取等封装 | 统一 I/O 失败语义 |
| `paths.ts` | `tutorDataDir()` 等 | 数据目录解析（`TUTOR_DATA_DIR` 可覆盖） |
| `ids.ts` | `id()`、`hash()`、`repositoryId()`、`catalogRepositoryId()` | ID 与哈希 |
| `text.ts` | 文本截断/归一 | 纯函数 |
| `trace/context.ts` | `runWithTrace()`、`currentTraceId()` | AsyncLocalStorage trace 上下文 |
| `trace/engine-log.ts` | `traceEngine()`、`flushEngineLog()`、`describeError()` | JSONL 工作日志 + 控制台摘要 |
| `trace/log-target.ts` | `logTargetFromEnv()` | 日志目标解析（`off` / 文件路径） |

### 3.4 analysis

`packages/analysis/src/index.ts` 按流水线阶段导出（详见 [03 分析流水线](./03-analysis-pipeline.md)）：

- **resolution**：`resolveFileImports`、`extractCalls`、各语言 import 解析、`external-catalog`、`java-types`、`lsp/client`、`lsp/enrich`
- **graph**：`buildDependencyGraph`、`graphFromData`、`serializeGraph`、`callNeighborhood`、`impactRadius`
- **facts**：`eachFunction`、`analyzeFunctionDataflow`、`analyzeFileTypes`、`analyzeFileRegistry`、`FACTS_VERSION`
- **entrypoints**：`detectEntrypoints`、`detectNodeEntrypoints`、`detectJavaEntrypoints`、`detectPythonEntrypoints`、`extractRouteEndpoints`
- **extraction**：`withSyntaxTrees`、`loadSymbolParser`、`extractSymbols`、`fileStructureOf`、`classifyFileRoles`、`rankSymbolsByCalls`
- **ingestion**：`createTutorIgnoreMatcher`、`graphExtensions`、`handledExtensions`
- **summarization**：`buildFileSlices`、`extractHeaderComment`（L1 摘要切片）

### 3.5 engine

引擎没有 `index.ts`，入口是 `src/server.ts`。对外可复用的公开点是组合根导出的单例：

```ts
importer        // ImportService：导入、挂载、地址簿、重分析、监听
exercises       // ExerciseService：出题、判分、题库
learnerStore    // LearnerStore：全局学习库
teachingLlm()   // 按角色取 LLM（teaching）
lightLlm()      // 轻量角色（摘要/润色等）
```

以及一批经组合根转出的适配器命名空间（`profileStore`、`llmProvider`、`llmRuntime`、`mcpConfig`、`chatArchive`、`skillsFs` 等）。

### 3.6 gui

入口 `packages/gui/src/main.tsx`（`BrowserRouter` + 全局样式），根组件 `App.tsx`。对外没有包级 API，内部按职责分目录：`views/`、`agent/`、`map/`、`source/`、`api/`、`journal/`、`ui/`、`styles/`。

## 4. 构建与脚本

根 `package.json` 使用 `pnpm -r` 递归执行：

| 根脚本 | 展开 |
|---|---|
| `pnpm build` | `pnpm -r build`：各包 `tsc -p tsconfig.build.json`；gui 为 `tsc -b && vite build` |
| `pnpm lint` | `pnpm -r lint`：全包 `tsc --noEmit`（engine 另跑 `tsconfig.dev.json`） |
| `pnpm test` | `pnpm -r test`：各包 `vitest run` |
| `pnpm test:e2e` | 根目录 `playwright test`（独立端口 3100/3101 与临时数据目录） |
| `pnpm dev` | concurrently 同时启动 engine（`tsx watch src/server.ts`）与 gui（`vite --host 127.0.0.1`） |

注意：

- `analysis` / `contract` / `domain` / `platform` 的 `main` 与 `exports` 直接指向 `src/index.ts`，开发期无需先构建。
- `engine` 依赖原生模块 `better-sqlite3`，`postinstall` 会执行 `scripts/setup-native-bindings.mjs` 做准备。
- `pnpm.onlyBuiltDependencies` 限定只构建 `better-sqlite3` 与 `esbuild`。

## 5. 跨包数据形状的归属

| 形状 | 归属 | 原因 |
|---|---|---|
| 领域实体与常量（图、题、画布、掌握度） | `domain` | 无 I/O、无校验依赖，两侧都能安全 import |
| 跨进程请求/响应/流帧 | `contract` | 需要运行时校验与单一词表 |
| 分析产物结构 | `domain`（类型）+ `analysis`（生成） | 引擎只消费，不重复定义 |
| 数据库行形状 | `engine/adapter/outbound/persistence` | 存储细节不外泄 |

新增一个跨进程字段的固定顺序：先改 `domain` 类型（如需要）→ 再改 `contract` schema → 最后改引擎与界面。两侧有编译期穷尽守卫，漏改会直接报错。
