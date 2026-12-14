# 06 · 练习域（出题 / 判分 / 复习 / 学习模型）

对应目录：`packages/engine/src/exercises/`、`learner/`、`adapter/outbound/sandbox/`、`cost/`，以及 `application/use-case/exercises.ts`。

## 1. 题型体系

### 1.1 三层词表

| 层 | 取值 | 用途 |
|---|---|---|
| `ExerciseType`（界面三档） | `comprehension` / `analysis` / `design` | 用户可见的题型分组 |
| `ExerciseKind`（引擎五类） | `impact_analysis`、`change_localization`、`llm_rubric`、`patch_edit`、`author_function` | 出题、判分、路由的真实单位 |
| `ExerciseFamily`（实现族） | `comprehension` / `llm` / `code` | 决定出题与判分路径 |

映射关系（`domain/exercises.ts` 的 `EXERCISE_TYPE_KINDS`）：

```
comprehension → impact_analysis, change_localization
analysis      → llm_rubric
design        → patch_edit, author_function
```

### 1.2 判分模式

| `gradingMode` | 适用 | 判分依据 |
|---|---|---|
| `set_match` | 理解题 | 选项集合与标准答案比对 |
| `rubric` | 分析题 | LLM 按评分细则（`RubricCriterion[]`）判分 |
| `execution` | 设计题 | 沙箱真跑测试，只由测试是否全过决定 |

### 1.3 实现单元（ImplementationUnit）

出题与掌握度统计的目标是"实现单元"：通常是一个文件里的函数/方法/类。单元 id 带题型前缀：

```
impact:...           影响分析
implementation:...   定位与代码题
llm:...              主题题
llm-code:...         代码主题题
```

`isLiveExerciseUnit()` 只认这些前缀；旧流程留下的 id（如 `workflow:`）不做当前信号，历史账本保留。

## 2. 服务入口

### 2.1 `ExerciseService`（`exercises/exercises.ts`）

| 方法 | 作用 |
|---|---|
| `getSummary(repository)` | 练习汇总（题数、掌握度、待复习） |
| `bank(repository)` | 题库（题 + 复习排期） |
| `remove(repository, exerciseId)` | 删题 |
| `next(repository, requested, provider?, faces?, progress?)` | 出题主入口 |
| `answer(repository, exerciseId, answer, provider?, faces?)` | 判分 + 写 journal + 更新排期 |
| `explain(repository, exerciseId, answer, provider?, faces?)` | 讲解作答 |

HTTP 侧由 `application/use-case/exercises.ts` 包装：`nextExerciseUseCase`、`cancelExerciseGenerationUseCase`、`listExercisesUseCase`、`deleteExerciseUseCase`、`answerExerciseUseCase`、`explainExerciseUseCase`。

### 2.2 出题目标选择

1. **显式指定** `targetUnitId` → 直接使用；
2. **指定主题** `tagId/tag` → 主题命中文件 → 候选单元；
3. **不指定** → 按 ZPD（最近发展区）从掌握度记录里挑：`selectZpdTarget(targets, records)` 优先"略高于当前水平"的单元；
4. **题型不指定** → 在 `comprehension + design` 范围内轮换；分析题必须带主题，不进入回退。

## 3. 出题链路

### 3.1 主题与落点判定

代码题与主题题需要先判断"主题在这个仓里落在哪"：

1. 读出厂技能 `exercise-code-concepts` 的考点表（`exam-points.ts`：`parsePointTable`、`buildPointIndex`）；
2. 按主题找到概念与关键词（`conceptsOfTheme`、`kwTerms`）；
3. 在文件内容里找落点（`matchPoint`、`kwLandings`），按结构信号排序（`signalOf`）；
4. `judgeThemeLandings` 产出 `ExamPlan`：level 1 = 技能条目命中，level 2 = 概念直检；零落点则拒绝（`no_theme_hits`）；技能缺失也拒绝（`skill_missing`）；
5. 抽检档位文件 `point-tiers.json` 可把条目分为 enabled / grey / disabled（`loadPointTiers`、`exam-point-audit.ts`）。

考点缓存写在 `.tutor/exam-points.json`（`exam-notes.ts`，`EXAM_NOTES_VERSION = 3`，单文件最多 12 条），用于跨回合复用与消费预算控制（`exam-notes-consumer.ts`）。

### 3.2 规则出题（comprehension）

理解题不调用模型：

- `impact_analysis`：用 `impactRadius(graph, changedPaths)` 取影响面；
- `change_localization`：从依赖图/调用图里取目标文件的相关文件集合，生成选项；
- 标准答案冻结在 `exercise_cache` 的 `expected` 里，界面只拿题面。

### 3.3 LLM rubric 题（analysis）

`llm-generate.ts`：

- `generateExerciseWithLlm`：产出题面与评分细则；
- `refineExerciseWithLlm`：定向修复形状问题；
- `judgeRubricWithLlm`：按 rubric 判分；
- `polishFeedbackWithLlm`：只润色措辞，不改结论。

LLM 提案先过 `guardLlmProposal`：检查题目是否真的落在候选文件/符号上，形状不符返回 `GuardIssue[]`。

### 3.4 代码题（design）

两条路径：

| 路径 | 实现 | 特点 |
|---|---|---|
| 单次生成 | `code-generate.ts` | 一次产出题面 + 文件包 + 隐藏测试 + 参考解；`UNIT_HARD_ROUNDS = 25` 控制取证轮次 |
| 分段生成 | `code-generate-segmented.ts` | 拆成 plan / code / tests 三段分别生成，失败可定向修复；`segmentedExerciseEnabled()` 控制开关 |

共同约束：

1. `patch_edit` 给带缺陷的实现，`author_function` 给骨架 + 题面；
2. 判分用的 `hidden` 测试与 `solution` 参考解**不下发**界面，只留在缓存行；
3. 出题阶段先跑 `validateHarness`：用参考解应全过、用缺陷实现应失败，否则拒题（`harness_validation`）；
4. 测试文件与 `given` 同名时，引擎确定性改名为 `tests.ts` / `tests.py` 并同步 `entry`，不触发模型重试。

支持语言：`typescript`、`python`、`java`、`go`（`ExerciseLanguage`）。加语言要同时提供 runner 与隔离探测，否则代码题域整体禁用。

### 3.5 缓存键

| 作用域 | 公式 | 适用 |
|---|---|---|
| 全仓 | `versionStamp#graphStamp#contractVersion#modelVersion` | 影响分析题 |
| 文件粒度 | `depsFingerprint#contractVersion#modelVersion[#runner=...]` | 定位题与代码题 |

`graphStampOf(analysis)`：import 边 + 调用边 + 派发边排序后哈希，不含行号与符号。因此"只改一行实现"不会让整仓题目缓存全部失效。

## 4. 判分

`answer()` 的流程：

```
取题与冻结的标准答案（exercise_cache）
  → 校验内容版本（contentHashes 逐文件比对）
  → 按 gradingMode 判分
  → 生成 feedback（规则原文 / 沙箱结论 / LLM 润色或 rubric）
  → 写 journal（判分事件）
  → scheduleSm2 更新复习排期
  → 返回 ExerciseResult
```

`ExerciseResult.feedbackSource` 取值：

| 值 | 含义 |
|---|---|
| `rule` | 规则判分原文 |
| `sandbox` | 沙箱真跑结论（测试通过/失败计数），不经模型 |
| `llm_polished` | 只改措辞，不改结论 |
| `llm_judge` | rubric 判分产出 |

### 4.1 练习讲解模式

练习答疑默认只做三件事：题面理解、相关文件的整体分析（结构与职责，不逐行给实现）、一个可执行的思路方向；不给答案、不给完整推理链、不写代码。

判分成功后可以开启「讲解模式」，此时才提供答案与完整推导。资格判定在后端：

1. 判分用例成功时调用 `markExerciseGraded(repositoryId, exerciseId)`，登记在进程内 `Set`（`exercises/graded-registry.ts`）；
2. `practice-chat` 请求里的 `explainMode` 只是用户意图，`loadPracticeExercise` 再用 `isExerciseGraded(...)` 复核；
3. 资格只对"刚提交过的这一题"生效，进程重启后需重新提交；换题/重做/清题在界面侧复位。

`turn/prompts.ts` 的 `exerciseQaSystemPrompt({ explainMode })` 按该值切换两套提示词分支。

## 5. 沙箱

### 5.1 隔离探测（`sandbox/isolation.ts`）

- 启动时后台跑一组 canary 攻击样本（读家目录、外连、fork 等）；
- 全部通过 → `level: "enforced"`，代码题可用；
- 任一不过 → `level: "unavailable"`，**代码题域整体禁用**，抛 `SandboxUnavailableError`；
- 不过的结论只在小时间窗内有效（避免机器负载导致的误杀永久关闭代码题）；通过的结论长期有效；
- `POST /api/sandbox/reprobe` 可重新探测。

### 5.2 执行后端（`sandbox/profile.ts`、`runner.ts`）

- macOS 使用 Seatbelt（`seatbeltProfile`）生成沙箱配置，可控制网络、fork 与禁读路径；
- `resolveToolchain()` 解析各语言运行时（node/python/java/go）；
- `runnerFingerprint()` 把工具链版本写进缓存键，避免换运行时后复用旧题；
- `runSandbox` 执行测试并返回 `SandboxRun`；`verdictOf` 提取通过/失败计数。

## 6. 复习与学习模型

### 6.1 SM-2

`scheduleSm2(previous, quality, reviewedAt)`：

- quality 0–5，由 `qualityForScore(score)` 映射（≥0.95→5，≥0.8→4，≥0.6→3，≥0.4→2，>0→1，否则 0）；
- quality < 3 重置 repetitions、间隔 1 天；
- 间隔序列 1 → 6 → `round(上次间隔 × easinessFactor)`；
- easinessFactor 下限 1.3。

### 6.2 掌握度（`learner/`）

| 模块 | 作用 |
|---|---|
| `mastery.ts` | `deriveMastery(events)`：从 journal 事件累计每单元掌握度；`currentMastery` 取当前等级 |
| `weights.ts` | 证据权重：判分模式（execution > rubric > set_match）、作答类型（首次/重试/复习）、通过与否；`levelOf`、`confidenceOf` |
| `faded.ts` | `deriveFaded(events)`：淡出状态（哪些内容已能独立完成） |
| `snapshot.ts` | `buildLearnerSnapshot`：把掌握度压成可注入 system prompt 的文本（上限 500） |
| `teaching-profile.ts` | `recommendSettings`：按单元掌握度推荐教学档位（引导/讲解、深度） |
| `cross-repo.ts` | `deriveCrossRepoLearningProfile`：跨仓学习画像 |
| `contribution.ts` | 从 journal 投影跨仓贡献 |
| `attempt-kind.ts` | 判定本次作答是首次/重试/到期复习 |
| `model.ts` | `deriveRepoLearningRecord`：仓库学习档案（掌握度 + 待复习） |

学习档案只是记忆结构，不含教学档位；讲法由教学层按需从档案快照计算，不持久化。

## 7. 成本与预算

### 7.1 计价（`cost/cost.ts`）

三档单价：

| 档 | 环境变量 | 说明 |
|---|---|---|
| 未命中输入 | `TUTOR_INPUT_USD_PER_MILLION` | 按未命中缓存的 prompt token 计 |
| 命中输入 | `TUTOR_CACHE_HIT_USD_PER_MILLION` | 未配置时回落到输入价，并标 `rateFallback` |
| 输出 | `TUTOR_OUTPUT_USD_PER_MILLION` | 按输出 token 计 |

要点：

- 键名里的 `USD` 是历史遗留，算术不看币种；
- 三档全空 → 金额恒 0，预算闸门不生效，启动时打印提示并记 `degrade`；
- 月度预算默认 `defaultMonthlyBudgetUsd = 5`，可按仓库在界面修改；
- 缓存命中数含在 `inputTokens` 内，与 provider 的 `prompt_tokens` 同口径；
- 汇总维度：按场景、按 provider、按自然日。

### 7.2 预算闸门

- 每个付费回合开始前检查本月累计成本；
- 触顶 → 该回合退化为本地规则回复（不花 token），计入 `degradedTurns`；
- `CostSummary.mode`：`normal` / `degraded`。

## 8. 导入估算

导入阶段产出 `ImportEstimate`：

- 已缓存文件数、需摘要文件数；
- 预计输入 token 与成本；
- 使用的 provider。

界面在导入页展示，让用户在付费前有预期。

## 9. 拒绝与失败语义

| 场景 | 公开错误码 / 阶段 |
|---|---|
| 主题在仓内无落点 | `exerciseDeclineCode = "theme_not_found"` |
| 出厂技能缺失 | `stage: "skill_missing"` |
| 模型返回形状不符 | `DeclineStage: "proposal_shape"` |
| 沙箱不可用 | `DeclineStage: "sandbox_unavailable"` |
| 参考解/缺陷实现未通过自检 | `DeclineStage: "harness_validation"` |
| 模型调用失败 | `DeclineStage: "provider_error"` |
| 长输出超时 | 单次模型输出超过约 10k token 时 240s 超时可能连续失败（已知限制，见 [08](./08-development.md)） |

## 10. 测试

`exercises/*.test.ts` 覆盖：题型映射、ZPD 选择、主题落点判定、规则出题、LLM 提案守卫、代码题 harness 自检、判分与反馈来源、SM-2 排期；`learner/*.test.ts` 覆盖掌握度与快照；`adapter/outbound/sandbox/*.test.ts` 覆盖隔离探测与 runner。
