# 07 · 前端 GUI（@codebase-tutor/gui）

目录：`packages/gui/src`。技术栈 React 19 + Vite 6 + react-router-dom 7 + CodeMirror 6。

## 1. 入口与路由

`main.tsx`：`BrowserRouter` 包裹 `App`，并加载三份全局样式（`tokens.css`、`global.css`、`pages.css`）。

`App.tsx` 定义路由：

| 路径 | 页面 | 说明 |
|---|---|---|
| `/` | → `/import` | 根路径固定落导入页 |
| `/import` | `ImportPage` | 填仓库路径/从地址簿选；导入进度；清单管理 |
| `/insights` | `InsightsPage` | 仓库概览：索引统计、导入报告、成本 |
| `/app?workspace=map` | `DiagramPage` | 架构全景工作区 |
| `/app?workspace=teaching` | `TutorPage` | 代码问答工作区 |
| `/app?workspace=practice` | `PracticePage` | 练习工作区 |
| `/course` `/tutor` `/practice` | 重定向到对应 workspace | 兼容旧链接 |
| `*` | 有仓库→`/app?workspace=map`，否则→`/import` | 兜底 |

## 2. 全局状态（App.tsx）

| 状态 | 说明 |
|---|---|
| `workspace` | 当前仓库（`repositoryId` + 路径），持久化在 `localStorage` |
| `workspaceReady` / `engineUnreachable` / `mountBlocked` | 挂载探测结果三态 |
| `freshness` | 挂载时返回的新鲜度（`fresh/drifted/stale/unknown`） |
| `catalog` | 地址簿清单 |
| `chat` | `useScopedChat(repositoryId)` 的返回值，三工作区共用 |
| `sidebarCollapsed` / `userMenu` / 各对话框开关 | 界面状态 |

挂载探测逻辑：

1. `api.mountRepository(repositoryId)`；
2. 404：
   - `not_in_catalog` → 清本地选择 + toast「仓库不在已导入清单」；
   - `directory_missing` / `artifacts_incomplete` → 保留选择，显示 `MountBlocked`（可重试或移出清单）；
3. 连不上/5xx → 按 `WORKSPACE_RETRY_DELAYS` 退避重试，耗尽后显示 `EngineOffline`（监听 `online` 事件自动重试）；
4. 成功 → 记录新鲜度，显示 `FreshnessBanner`（stale 提示可重新分析，drifted 仅提示）。

## 3. 页面

| 组件 | 职责 | 主要依赖 |
|---|---|---|
| `views/ImportPage.tsx` | 导入表单、导入进度、目录选择、地址簿清单、仓库切换/移除 | `api.submitImport/getImport/listRepositories/pickDirectory/forgetRepository` |
| `views/InsightsPage.tsx` | 仓库概览、导入报告、成本与预算 | `api.getIndex/getReport/getCost/setBudget` |
| `views/DiagramPage.tsx` | 画布工作区：图画廊、节点抽屉、版本、导出；左栏可绑定文件或目录 | `map/*`、`api.*Diagram*` |
| `views/TutorPage.tsx` | 代码问答：文件树、源码视图、教学会话 | `source/*`、`api.createSession/updateSessionSettings` |
| `views/PracticePage.tsx` | 练习：出题、作答、判分、讲解、题库、复习；讲解开关由对话栏控制 | `api.*Exercise*`、`source/CodeEditor` |
| `views/PracticeThemes.tsx` | 主题管理：新建/改名/合并/删除 | `api.*Topics*` |
| `views/SkillsDialog.tsx` | 技能查看/编辑/上传/恢复出厂/版本 diff | `api.*Skill*` |
| `views/ProfileDialog.tsx` | 用户画像编辑与画像对话 | `api.getProfile/putProfile/chatProfile` |
| `views/McpSettingsDialog.tsx` | MCP 配置编辑 | `api.getMcpConfig/putMcpConfig` |
| `views/WorkspaceChrome.tsx` | 工作区外框：切换、侧栏折叠、横幅 | — |
| `agent/LlmSettings.tsx` | 模型设置弹窗：provider/model/密钥/单价/思考档位/配置档案；连不通时提供"仍然切换"（`force`） | `api.*Llm*` |

页面状态辅助：`views/importJobState.ts`、`views/practiceThemeState.ts`。

## 4. API 客户端（api/client.ts）

### 4.1 基础封装

| 成员 | 作用 |
|---|---|
| `request<T>(path, init)` | `fetch` 封装：JSON 头、错误解析、`ApiError` |
| `checked(name, schema, path)` | 用 `checkContract` 校验响应形状，不符抛 `ContractViolation` |
| `ApiError` | 带 `status` 与 `reason`（来自后端 `{ error, reason }`） |
| `isNotFound(error)` | 404 判定 |
| `sseStream<T>(path, payload, onEvent, signal)` | 消费 `data:` 帧，解析 `ScopedStreamProgress`，处理 `error/done/aborted` |
| `subscribeServerEvents(onEvent, signal)` | 订阅 `GET /api/events`，断线重连 |

### 4.2 接口分组（`api` 对象）

| 分组 | 代表方法 |
|---|---|
| LLM | `getLlmSettings`、`updateLlmSettings`、`getLlmProfiles`、`saveLlmProfile`、`activateLlmProfile`（可带 `force`）、`testLlmProfile`、`captureLlmProfile`、`deleteLlmProfile` |
| 技能 | `getSkills`、`readSkill`、`readSkillFile`、`writeSkillFile`、`createSkillFile`、`skillDiff`、`writeSkill`、`createSkill`、`uploadSkill`、`deleteSkill`、`restoreSkills` |
| MCP | `getMcpConfig`、`putMcpConfig` |
| 画像 | `getProfile`、`putProfile`、`chatProfile`、`polishText` |
| 导入 | `submitImport`、`getImport`、`pickDirectory` |
| 仓库 | `listRepositories`、`mountRepository`、`forgetRepository`、`getIndex`、`getReport`、`getSource`、`getAgentSurface`、`getTraceHistory` |
| 画布 | `listDiagrams`、`createDiagram`、`getDiagram`、`renameDiagram`、`deleteDiagram`、`saveDiagramGeometry`、`restoreDiagram` |
| 练习 | `getPractice`、`getLearner`、`listExercises`、`createExercise`、`cancelExerciseGeneration`、`submitExercise`、`explainExercise`、`deleteExercise` |
| 主题 | `listTopics`、`createTopic`、`updateTopic`、`deleteTopic`、`mergeTopics` |
| 成本 | `getCost`、`setBudget` |
| 教学会话 | `createSession`、`getSession`、`updateSessionSettings`、`sendMessageStream`（SSE） |
| 线程 | `listThreads`、`createThread`、`getThreadMessages`、`rebindThread`、`renameThread`、`deleteThread`、`deleteThreadMessage` |
| 对话流 | `mapChatStream`、`practiceChat`、`stopTurn` |

约定：所有跨进程响应尽量走 `checked(...)`，形状不符直接报错，不做静默降级。

## 5. Agent 交互层（agent/）

| 模块 | 职责 |
|---|---|
| `useScopedChat.ts` | 三工作区共用的单一状态源：当前 scope、每 scope 的线程消息、`scopeRef`（换文件时改绑当前会话而非另起线程）、画布选中路径、提问气泡、打字机、回合中止、练习讲解模式与"本题已判分"资格、仓库切换保护（`repositoryIdRef`） |
| `useAgentSurface.ts` | 拉取当前工作区可用工具与技能清单 |
| `useAgentTrace.ts` | 订阅 `agent.trace` 广播，维护当前回合步骤 |
| `useTraceHistory.ts` | 拉取并分页历史轨迹（`GET .../trace`） |
| `useTypewriter.ts` | 正文增量打字机 |
| `progressLines.ts` | 把 SSE 进度折叠成侧栏提示行；`interruptText` 处理中断文案 |
| `threadItems.ts` | 线程消息 → 渲染项（含错误、提示、提问等变体） |
| `chatMemory.ts` | 线程记忆与"欠账"（未完成回合），存 `localStorage`，支持重连补拉 |
| `turnFailure.ts` | 回合失败归类（`lostInTransit` 等），决定是否重试 |
| `scopedChatApi.ts` | `ScopedChatApi` 类型：三工作区共享的接口形状 |
| `chatScope.ts` / `traceScope.ts` | scope 持久化与轨迹 scope 映射 |
| `practiceOperation.tsx` | 练习操作上下文（chat/generate/grade/explain），供能力面按操作过滤 |
| `AgentRail.tsx` | 右侧 Agent 侧栏：范围、线程列表、进度、流式正文、输入框；代码问答显示"教学·引导/讲解"pill，练习显示"讲解模式"开关（未判分置灰） |
| `AgentTraceBall.tsx` | 浮动的轨迹球：悬停看当前回合步骤 |
| `Markdown.tsx` | Markdown 渲染（react-markdown + remark-gfm） |

一轮交互的状态流转：

```
输入 → pushMessage(user) → 建/复用 thread → sseStream(...)
  → progress 帧：progressLines 更新侧栏
  → delta 帧：typewriter 追加正文
  → done：落线程消息、刷新仓库数据（repository.updated）
  → error/aborted：turnFailure 归类，必要时入"欠账"等待重试
```

练习讲解模式：判分成功后 `setPracticeExplainReady(true)`，对话栏开关才可用；开关值随 `practice-chat` 请求发出，后端仍按"本题本轮是否判分"复核。换题、重做、清题都会把资格与开关一起复位。

## 6. 画布（map/）

| 模块 | 职责 |
|---|---|
| `DiagramCanvas.tsx` | 世界坐标层渲染：节点、边、分组、选中、拖拽、缩放、平移 |
| `diagramView.ts` | 几何与文案纯函数：`NODE_W=132`、`NODE_H=48`、世界最小 `2400×1600`、缩放 `0.35–2.5`、`DEFAULT_VIEW`、边可信度措辞 `ORIGIN_SHORT`、相对时间；`assignLanes` 为同通道边分配车道 |
| `diagramExport.ts` | 导出 JSON / 图片等 |
| `NodeDrawer.tsx` | 节点抽屉：依据、关联文件、边证据 |
| `GalleryPane.tsx` | 图画廊：多图切换、新建、删除 |

交互分工：

- **结构**由 Agent 的 `set_diagram` 写，界面只读；
- **几何**由用户拖动，走 `PUT .../geometry`，不存版本、不写审计；
- 版本回滚走 `POST .../restore`。

绑定情形 `MapBinding` 有三种：`file`（左栏选文件）、`dir`（左栏选目录，架构全景支持）、`module`（画布节点）。目录绑定发给后端时同样走 `path`，后端只列出该目录下最多 40 个已分析文件，不查邻接、不做摘录（读目录没有正文）。

## 7. 代码阅读（source/）

| 模块 | 职责 |
|---|---|
| `CodeEditor.tsx` | 练习页代码编辑器：CodeMirror 6，只装高亮与基础交互，**不带 lint / 补全**（判分只认沙箱测试）；主题走 `--code-*` / `--hl-*` token |
| `SourceView.tsx` | 只读源码视图：行号、锚点高亮、跳转 |
| `RepoTree.tsx` | 仓库文件树 |
| `highlight.ts` / `codeToken.ts` | 自研轻量分词与高亮 token |
| `keywordTables.ts` | 各语言关键字表 |
| `scanPrimitives.ts` | 扫描原语（字符串/注释/数字） |
| `cFamilyScanner.ts` / `hashFamilyScanner.ts` / `markupScanner.ts` / `cssScanner.ts` / `markdownScanner.ts` | 按语言族的扫描器 |

设计取舍：只读浏览用自研扫描器（体积小、无 WASM 依赖），可编辑代码题才用 CodeMirror。

## 8. 前端 journal（journal/）

`transport.ts`：把界面事件 `POST /api/repositories/:id/journal`；失败入 `localStorage` 重试队列（上限 50 条，超限丢最早）。`events.ts` 定义 `UiJournalEventType`，`emit.ts` 提供发送入口，`index.ts` 聚合导出。

## 9. 通用 UI 与样式

| 模块 | 职责 |
|---|---|
| `ui/ColumnResizer.tsx` | 可拖拽分栏 |
| `ui/PopMenu.tsx` | 弹出菜单 |
| `ui/DangerDialog.tsx` | 危险操作确认 |
| `ui/Loading.tsx` | 加载态 |
| `ui/toast.tsx` | Toast 宿主与 `showToast` / `failureText` |
| `ui/modalLayer.ts` | 模态层级管理 |
| `ui/icons.tsx` / `labels.ts` | 图标与文案表 |
| `ui/jsonSyntax.ts` | JSON 语法着色 |
| `ui/useEverVisible.ts` | 首次可见后保持挂载 |

样式分三层：`tokens.css`（颜色、字号、间距变量）、`global.css`（重置与基础排版）、`pages.css`（页面级布局）。源码岛与编辑器共用同一套 `--code-*` / `--hl-*` token，保证只读与可编辑视图观感一致。

## 10. 构建与开发

`vite.config.ts`：

```ts
server: {
  port: 3000,
  proxy: { "/api": process.env.VITE_ENGINE_ORIGIN ?? "http://127.0.0.1:3001" }
}
```

- 开发：`pnpm --filter @codebase-tutor/gui dev`（根 `pnpm dev` 会同时起引擎）；
- 构建：`tsc -b && vite build`；
- 类型检查：`tsc -b --pretty false`；
- 测试：Vitest（`agent/`、`api/`、`map/`、`source/`、`ui/`、`views/` 下均有测试）。

## 11. 前端不做什么

- 不直接读文件系统（除目录选择器由引擎触发）；
- 不 import `platform` 或 `engine`；
- 不自行校验业务规则（形状由 `contract` 校验，语义由引擎裁决）；
- 不在画布上改结构（只有 Agent 的 `set_diagram` 能改）。
