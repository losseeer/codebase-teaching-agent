# Codebase Tutor · Code Wiki

本目录是对 `codebase-teaching-agent` 仓库的结构化说明，覆盖整体架构、包职责、关键类与函数、依赖关系、运行方式与扩展指南。

> 本目录随仓库一起版本管理；本地个人设计文档仍在 `docs/`（由 `.gitignore` 忽略）。

## 文档地图

| 文档 | 内容 |
|---|---|
| [01 总体架构](./01-architecture.md) | 设计原则、分层结构、运行时拓扑、请求生命周期、四条主数据流、数据落点 |
| [02 包与依赖](./02-packages.md) | 六个 workspace 包的职责、公开导出、依赖方向与构建顺序 |
| [03 分析流水线](./03-analysis-pipeline.md) | `@codebase-tutor/analysis`：摄入、语法解析、符号与边、入口、图、四类静态事实、切片 |
| [04 引擎 HTTP 与用例](./04-engine-http.md) | Fastify 装配、路由全表、控制器→用例映射、端口、组合根、SQLite 持久化、日志与安全闸门 |
| [05 引擎 Agent 与对话](./05-engine-agent.md) | 工具循环、工具注册/暴露/分发、回合编排、上下文组装、SSE 帧、架构图生成、Skill 与 MCP |
| [06 引擎练习域](./06-engine-practice.md) | 题型体系、出题链路、判分与沙箱、SM-2 复习、学习模型、成本与预算 |
| [07 前端 GUI](./07-frontend.md) | 路由与全局状态、三个工作区、API 客户端、Agent 交互、画布、代码阅读器、样式 |
| [08 开发与运行](./08-development.md) | 环境要求、常用命令、环境变量、测试体系、实验/探针脚本、扩展步骤与已知限制 |

## 项目速览

Codebase Tutor 是一个**本地优先的代码学习助手**：给定一个本地仓库路径，它把仓库读成可讲解的结构（索引、依赖图、摘要、静态事实），再围绕这个仓库提供问答、架构图和练习题。它只读仓库，不做代码改动。

核心特征：

- **静态分析打底**：符号级依赖图 + 逐文件摘要 + 控制流/数据流/类型关系/注册索引四类确定性产物。
- **Agent 自主取证**：问答与画图共用一条工具循环，模型可自行检索、读文件、查静态产物。
- **三工作区**：架构全景（map）、代码问答（teaching）、练习（practice），共享同一份仓库结构。
- **成本可控**：三档单价计费与月度预算闸门，预算触顶在发请求前拦截；不配模型也能以确定性档运行。

## 技术栈

| 层 | 技术 |
|---|---|
| 语言/工程 | TypeScript 5.8、pnpm workspaces（pnpm 10.11.1）、Node.js 22+ |
| 后端 | Fastify 5、SSE、zod 4、better-sqlite3 12 |
| 代码解析 | web-tree-sitter + `@vscode/tree-sitter-wasm` 语法文件、`@adguard/re2-wasm`、可选 `typescript-language-server`（LSP 增强） |
| 前端 | React 19、Vite 6、react-router-dom 7、CodeMirror 6、react-markdown |
| 测试 | Vitest 3（单测）、Playwright 1.54（e2e） |

## 仓库目录

```
codebase-teaching-agent/
├── packages/
│   ├── domain/      # 共享内核：领域模型与纯函数（零依赖）
│   ├── contract/    # 引擎↔界面共享的 zod schema 与类型
│   ├── platform/    # 进程侧原语：文件、路径、ID、文本、日志与 trace
│   ├── analysis/    # 代码分析流水线（解析、边、图、静态事实）
│   ├── engine/      # Fastify 引擎：导入、Agent 工具循环、练习、持久化
│   └── gui/         # Vite + React 界面：三工作区、画布、代码阅读器
├── e2e/             # Playwright 端到端用例
├── experiments/     # 付费固定数据集实验（数据集、脚本、结果）
├── test-fixtures/   # 单测与集成测试用的仓库样本
├── docs/            # 本地设计文档与本文档（不入 git）
└── package.json     # 根脚本与 workspace 配置
```

## 快速运行

```bash
pnpm install
cp .env.example .env   # 可全部留空
pnpm dev               # 引擎 127.0.0.1:3001，界面 127.0.0.1:3000
```

打开 `http://127.0.0.1:3000`，填入被分析仓库的**绝对路径**导入。引擎读取本工具项目根的 `.env`（不是被分析仓的），已存在的环境变量优先。

常用命令：

| 命令 | 作用 |
|---|---|
| `pnpm dev` | concurrently 同时起引擎（tsx watch）与界面（vite） |
| `pnpm build` | 全包构建（`pnpm -r build`） |
| `pnpm lint` | 全包类型检查 |
| `pnpm test` | 全包单测（Vitest） |
| `pnpm test:e2e` | Playwright 端到端 |
| `pnpm experiment` | 运行 `packages/engine/dev/experiment/bench.ts` 实验执行器 |

完整变量与脚本见 [08 开发与运行](./08-development.md)。

## 数据落点

两处数据严格分开：

| 位置 | 内容 | 生命周期 |
|---|---|---|
| 被分析仓库的 `.tutor/` | `tutor.db`（索引、摘要缓存、静态事实、题目缓存、复习排期、画布、会话）、`journal.jsonl`（仓库级审计线） | 产品数据，随仓走；从地址簿移除不会删它 |
| 本工具数据目录 `~/.codebase-tutor/`（可用环境变量覆盖） | 仓库地址簿、LLM 配置与画像、技能目录、`engine.jsonl`、`llm.log`、全局学习库 `learner.db` | 工具自身状态，不属于被分析仓库 |

## 术语表

| 术语 | 含义 |
|---|---|
| **Scope / scopeRef** | 问答绑定的范围：`file:<仓内路径>` 或 `dir:<仓内目录>` |
| **实现单元（ImplementationUnit）** | 出题与掌握度统计的最小目标，通常是某个文件里的一个函数/方法/类 |
| **静态事实（Static Fact）** | 四类确定性产物：`cfg`、`dataflow`、`typeRelations`、`registry` |
| **回合（Turn）** | 一次用户输入驱动的完整处理，可能包含多轮工具调用 |
| **线程（Thread）** | 按工作区（teach/map/practice）划分的对话会话 |
| **题族（Exercise Family）** | `comprehension`（规则出题）、`llm`（rubric 判分）、`code`（沙箱跑测试） |
| **图元 ref** | 画布节点指向 `file:` / `dir:` / `symbol:` / `group:` 的锚点，由引擎核对 |
