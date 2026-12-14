# 08 · 开发、运行与扩展

## 1. 环境要求

| 项 | 要求 |
|---|---|
| Node.js | 22+（CI 用 22） |
| pnpm | 10.11.1（`packageManager` 锁定） |
| 原生模块 | `better-sqlite3`；`postinstall` 会执行 `scripts/setup-native-bindings.mjs`（macOS arm64 走内置脚本，其他平台用包安装产物） |
| 代码题沙箱 | 仅 macOS Seatbelt（`/usr/bin/sandbox-exec`）。Linux / Windows 上代码题域按不可用降级，理解题与分析题不受影响 |
| 浏览器 e2e | Playwright Chromium |

## 2. 安装与启动

```bash
pnpm install
cp .env.example .env    # 可全部留空
pnpm dev                # 引擎 127.0.0.1:3001，界面 127.0.0.1:3000
```

引擎读取**本工具项目根**的 `.env`；已存在的环境变量优先。模型、单价、思考档位优先在界面配置（落盘 `~/.codebase-tutor/llm-settings.json`），`.env` 只是回落层。

### 2.1 常用命令

| 命令 | 作用 |
|---|---|
| `pnpm dev` | concurrently 起引擎（`tsx watch`）与界面（Vite） |
| `pnpm build` | `pnpm -r build` |
| `pnpm lint` | 全包 `tsc --noEmit`；engine 另跑 `tsconfig.dev.json` |
| `pnpm test` | 全包 Vitest |
| `pnpm test:watch` | 引擎单测 watch |
| `pnpm test:e2e` | Playwright（端口 3100/3101，临时数据目录） |
| `pnpm test:all` | 单测 + e2e |
| `pnpm setup:native` | 手动准备原生模块 |
| `pnpm experiment` | 运行实验执行器 `dev/experiment/bench.ts` |
| `pnpm eval:metrics` / `eval:quality` / `eval:judge` | 评测脚本 |
| `pnpm probe:*` | 只读探针 |
| `pnpm facts:report` | 静态事实报告 |

### 2.2 测试体系

| 层 | 位置 | 说明 |
|---|---|---|
| 分层守卫 | `packages/engine/src/architecture.test.ts` | 钉住 domain/contract/platform/analysis/engine/gui 的依赖方向 |
| 单测 | 各包 `src/**/*.test.ts` | 共约 137 个测试文件；引擎覆盖控制器、用例、工具循环、出题、持久化、LLM、沙箱 |
| 集成 | `packages/engine/src/indexer/integration/` | 用 `test-fixtures/` 的真实仓库样本验证索引、边、入口、语言扩展名 |
| e2e | `e2e/*.spec.ts` | Playwright；独立环境变量与端口，不碰 `~/.codebase-tutor`，模型端点指向不可达地址 |

e2e 的隔离要点（`playwright.config.ts`）：

```
TUTOR_REGISTRY_FILE / TUTOR_LLM_SETTINGS_FILE / TUTOR_LLM_PROFILES_FILE
TUTOR_LEARNER_DB / TUTOR_MCP_SETTINGS_FILE / TUTOR_PROFILE_* / TUTOR_SKILLS_DIR
统一指向 os.tmpdir()/codebase-tutor-e2e
TUTOR_ENGINE_LOG=off
TUTOR_LLM_PROVIDER=openai-compatible
TUTOR_OPENAI_URL=http://127.0.0.1:9/v1   // 不可达，避免真实请求
```

### 2.3 CI

`.github/workflows/ci.yml` 在 `main` push 与所有 PR 上执行：

```
pnpm install --frozen-lockfile
pnpm lint
pnpm test
pnpm build
pnpm exec playwright install --with-deps chromium
pnpm test:e2e
```

## 3. 环境变量

完整模板见 `.env.example`。按用途分组：

### 3.1 模型

| 变量 | 默认 | 说明 |
|---|---|---|
| `TUTOR_LLM_PROVIDER` | 空 | `openai` / `openai-compatible`；留空 = 未启用模型 |
| `TUTOR_LLM_MODEL` | 空 | 留空按协议取默认 |
| `OPENAI_API_KEY` | 空 | 兼容端点也用这个名 |
| `TUTOR_OPENAI_URL` | 空 | 兼容端点地址，如 `https://api.deepseek.com/v1` |
| `TUTOR_OLLAMA_URL` | `http://127.0.0.1:11434` | 仅摘要走本地 Ollama 时使用 |
| `TUTOR_LLM_TIMEOUT_MS` | `12000` | 单次请求超时 |
| `TUTOR_CONTEXT_WINDOW_TOKENS` | `1000000` | 上下文窗口；低于 8000 按默认；改完不必重启 |
| `TUTOR_LLM_REASONING_HEADROOM` | `6000` | 推理预算余量，加在 `max_tokens` 上；`0` 关闭 |
| `TUTOR_THINKING_STYLES` | 空 | 能力表外模型的前缀映射（`deepseek` / `openai` / `anthropic` / `none`） |

### 3.2 摘要

| 变量 | 默认 | 说明 |
|---|---|---|
| `TUTOR_SUMMARY_PROVIDER` | 空 | 留空 = 配了模型就用；`off` / `local` = 强制确定性档；`ollama` = 本地逐文件摘要 |
| `TUTOR_OLLAMA_MODEL` | 空 | 本地摘要模型 |
| `TUTOR_SUMMARY_CONCURRENCY` | `4` | 摘要批次并发，钳在 1..8 |

### 3.3 运行与数据

| 变量 | 默认 | 说明 |
|---|---|---|
| `ENGINE_PORT` | `3001` | 引擎端口，只听 `127.0.0.1` |
| `TUTOR_ALLOWED_ORIGINS` | 空 | 跨来源部署时的可信 origin，逗号或空格分隔，精确到端口 |
| `TUTOR_MAX_MOUNTED` | `3` | 同时挂载仓库数，LRU 驱逐 |
| `TUTOR_REGISTRY_FILE` | `~/.codebase-tutor/repositories.json` | 地址簿 |
| `TUTOR_LLM_SETTINGS_FILE` / `TUTOR_LLM_PROFILES_FILE` | 数据目录 | 模型配置 |
| `TUTOR_LEARNER_DB` | 数据目录 | 全局学习库 |
| `TUTOR_PROFILE_FILE` / `TUTOR_PROFILE_META_FILE` | 数据目录 | 用户画像 |
| `TUTOR_MCP_SETTINGS_FILE` | `~/.codebase-tutor/mcp.json` | MCP 配置 |
| `TUTOR_SKILLS_DIR` | `~/.codebase-tutor/skills` 与 `~/.claude/skills` | 技能目录，`:或,` 分隔 |
| `TUTOR_MCP_TIMEOUT_MS` | `20000` | 单次外部调用上限，每次现读 |

### 3.4 日志与预算

| 变量 | 默认 | 说明 |
|---|---|---|
| `TUTOR_ENGINE_LOG` | `~/.codebase-tutor/engine.jsonl` | `off` = 只打控制台 |
| `TUTOR_LLM_LOG` | `~/.codebase-tutor/llm.log` | 逐次模型调用对账 |
| `TUTOR_INPUT_USD_PER_MILLION` | 空 | 未命中输入单价 |
| `TUTOR_CACHE_HIT_USD_PER_MILLION` | 空 | 命中缓存输入单价 |
| `TUTOR_OUTPUT_USD_PER_MILLION` | 空 | 输出单价 |

三档全空 → 金额恒 0、预算闸门不生效（启动时打印提示）。键名里的 `USD` 是历史遗留，算术不看币种。

### 3.5 调试

| 变量 | 作用 |
|---|---|
| `TUTOR_BOOT_TIMING=1` | 启动分段回显 |
| `TUTOR_TEST_FORCE_UNSUPPORTED=1` | 沙箱用例按"环境不支持"自跳过 |
| `VITE_ENGINE_ORIGIN` | GUI 把 `/api` 代理到另一个引擎实例 |
| `LOG_LEVEL` | Fastify 日志级别，默认 `warn` |

## 4. 开发脚本目录

`packages/engine/dev/` 按用途严格分三类：

| 目录 | 定位 | 产物是否入实验统计 |
|---|---|---|
| `dev/probe/` | 只读探针：前置检查、差异定位、结果解释 | 否（不分配 experimentId/datasetId） |
| `dev/eval/` | 判分与质量评测 | 是（评测结果） |
| `dev/experiment/` | 付费固定数据集实验 | 是（落实验目录） |
| `dev/mutate/` | 一次性数据迁移/重分析/重跑 | 否 |
| `dev/skill/` | 技能同步、检查、提案、快照 | 否 |

常见脚本：

| 脚本 | 用途 |
|---|---|
| `dev/experiment/bench.ts` | 统一实验执行器（`--dataset`、`--type` 区分场景） |
| `dev/experiment/design-followup.ts` | 设计题跟进实验 |
| `dev/experiment/defect2-tool-budget.ts` | 工具预算缺陷实验 |
| `dev/experiment/segmented-pilot.ts` | 分段出题试点 |
| `dev/eval/eval-run.ts` | 质量评测 |
| `dev/eval/tool-search-run.ts` | 工具检索评测 |
| `dev/eval/judge-turns.ts` | 回合判分 |
| `dev/probe/probe-prefix-cache.ts` | 前缀缓存探针 |
| `dev/probe/precise-graph-diff.ts` | 依赖图精确差异 |
| `dev/probe/precise-call-diff.ts` | 调用边精确差异 |
| `dev/probe/facts-report.ts` | 静态事实报告 |
| `dev/probe/llm-profile.ts` | 模型画像 |
| `dev/mutate/reanalyze.ts` | 重新分析仓库 |
| `dev/mutate/reburn-l1.ts` | 重烧 L1 摘要 |
| `dev/skill/sync-skills.ts` | 同步技能 |

## 5. 实验（experiments/）

每个实验一个目录，典型结构：

```
experiments/<name>/
├── manifest.json        # 数据集与运行参数（experimentId/datasetId）
├── topics.csv           # 主题清单
├── exercises.jsonl      # 出题结果明细
├── runs.jsonl           # 运行明细
├── queries.jsonl        # 检索/问答明细
├── summary.json         # 汇总指标
├── run.sh               # 复现脚本
└── repos/               # 数据集仓库副本（gitignore）
```

纪律（重要）：

1. **基线运行期间不热修引擎代码**：`tsx watch` 重载会让结果混入不同版本逻辑，污染基线。
2. 已知 bug 导致的数据无效时**整体丢弃重跑**，不把受污染数据当基线。
3. 只读探针不算实验，不分配 `experimentId`。
4. 实验设计采用**单真源文档**模式：新指标/数据集/实验只在统一设计文档追加，不另建独立文档。
5. 实验结果直接落实验目录，不存公共 `results/`；重跑新建 `experimentId` 目录。

## 6. 扩展指南

### 6.1 新增一门语言

1. `packages/domain/src/language-capabilities.ts`：登记 `LANGUAGE_CAPABILITIES`（9 个能力格 + 扩展名 + 中英文提示）。
2. `packages/analysis/src/extraction/parser.ts`：加语法文件映射（`GRAMMAR_FILES`）与 `grammarOf`。
3. `packages/analysis/src/resolution/import-edges.ts`：加分派；必要时新建 `<lang>-imports.ts`。
4. `packages/analysis/src/entrypoints/`：如有框架入口约定，加识别器。
5. 如支持控制流/数据流/类型关系/注册索引，确认 `facts/*` 的语法 spec 覆盖。
6. 补测试：`indexer/integration` 的真实样本 + 对应单元测试。
7. 若要支持代码题，还需在 `ExerciseLanguage` 与沙箱 `profile.ts` 加 runner 与探测。

### 6.2 新增一个 Agent 工具

1. `packages/engine/src/source/tools/types.ts`：确认 `ToolDefinition` 形状（`name`、`summary`、`schema`、`exposure`、`effect`、执行函数）。
2. 实现工具定义（参考 `read-file.ts`、`search-code.ts`、`facts/query.ts`）。
3. `source/tools/registry.ts`：加入合适分组的 `tools` 数组，并设 `scope` / `available`。
4. 若是大 schema，标 `exposure: "on-demand"`，让元工具接管。
5. `source/tools/invoker.ts` 一般无需改动；确保返回 `ToolOutcome` 带审计记录。
6. 在 `tools.test.ts` 钉住暴露清单与调用行为。

### 6.3 新增一种题型

1. `packages/domain/src/exercises.ts`：加 `ExerciseKind`、`EXERCISE_TYPE_KINDS` 映射、`inputMode` / `gradingMode`。
2. `packages/engine/src/exercises/exercise-strategy.ts`：确定出题策略（unit / reference）。
3. 出题实现：规则题放 `exercises.ts`；LLM 题放 `llm-generate.ts`；代码题放 `code-generate*.ts`。
4. 判分：在 `answer()` 分支里加判定；新增反馈来源要同步 `ExerciseResult.feedbackSource`。
5. 缓存键：确认 `exerciseScope` / `fileScope` 是否要加新维度。
6. 界面：`PracticePage` 的题型分组与作答控件；必要时加编辑器。
7. 测试：出题、判分、缓存失效、掌握度权重。

### 6.4 新增跨进程字段

固定顺序：`domain` 类型（如需要）→ `contract` schema → 引擎生产 → 界面消费。两侧有编译期穷尽守卫，漏改会直接报错。

### 6.5 新增一类静态事实

1. `domain/static-facts.ts`：加 `FactKind` 与 payload 类型，登记 `FACT_KINDS`。
2. `analysis/facts/`：实现分析函数；`analysis/facts/version.ts` 升 `FACTS_VERSION`。
3. `engine/facts/build.ts`：在 `analyzeFile` 总装里加一类，`collectFileFacts` 落库。
4. `engine/facts/query.ts`：给 `query_facts` 加查询分支与输出格式。
5. 注意：静态事实**不进缓存键**，升版本只影响事实重算，不应触发摘要或出题重算。

## 7. 已知限制与降级

| 限制 | 影响 | 现状 |
|---|---|---|
| 单次模型输出超过约 10k token 时，240s 超时可能两次重试后失败 | 超大出题 JSON 可能失败 | 已知；长任务建议分段生成或提高超时 |
| 大仓长工具循环 | AutoMapper 级仓库单轮可达 63 轮工具、约 800k 输入 token | 用 `budgetBrief`、轮数上限与范围收窄控制 |
| 纯中文主题在关闭摘要的引擎里易命中 `no_theme_hits` | 出题被拒 | 主题应包含对应代码术语 |
| 代码题沙箱仅 macOS | Linux/Windows 上代码题域禁用 | 设计为降级，不影响理解题/分析题 |
| 非 git 仓 | 新鲜度判定为 `unknown` | 只报告，不自动重分析 |
| 跨来源部署 | 默认只信回环 Origin | 需显式配置 `TUTOR_ALLOWED_ORIGINS` |
| 未配单价 | 预算闸门不生效 | 启动打印 `degrade` 提示 |

## 8. 排障

| 现象 | 排查 |
|---|---|
| 界面提示"连不上本地引擎" | 引擎没起或端口被占；`ENGINE_PORT` 与 Vite proxy 是否一致 |
| 导入一直停在 summarizing | 看 `engine.jsonl` 与 `llm.log`；确认模型端点可达、超时足够 |
| 对话被挡下 | 未配置模型：`TUTOR_LLM_PROVIDER` / 密钥 / 端点 |
| 预算触顶后回答变短 | `GET .../cost` 看 `degradedTurns`；改预算或配单价 |
| 代码题没有入口 | 沙箱探测未通过：启动日志或 `POST /api/sandbox/reprobe` |
| 仓库挂不起来 | 404 的 `reason`：`not_in_catalog` 重新导入；`directory_missing` 放回目录；`artifacts_incomplete` 重新导入 |
| 画布节点被拒写 | `ref` 在索引/依赖图里核不到；让 Agent 先读文件或 `query_facts` 再写 |
| 出题被拒 | `theme_not_found`：主题无落点；换含代码术语的主题 |

## 9. 文档与忽略规则

- 本 Wiki 位于仓库根 `wiki/`，随代码一起版本管理并推送到远端。
- `docs/` 整个目录仍在 `.gitignore` 中，只放本地个人设计文档。
- `experiments/*/repos/`、`experiment/*/trial-*.jsonl`、`smoke*.jsonl` 不入仓。
- `.tutor/`（被分析仓产物）、`.env*`（除 `.env.example`）、日志与测试产物均忽略。
- `.tutorignore` 控制的是**被分析仓库**的收录范围，与本文档无关。
