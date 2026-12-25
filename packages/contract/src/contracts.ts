import { z } from "zod";

/** 引擎与界面之间的运行时契约：类型由 schema 反推（z.infer），界面在边界校验形状，不符即抛错。 */

export const jobPhaseSchema = z.enum(["queued", "indexing", "summarizing", "completed", "failed"]);

/** 一条导入任务：`GET /api/imports/:jobId` 的返回体，也是 `import.progress` 帧的 payload。 */
export const importJobSchema = z.object({
  id: z.string(),
  repositoryPath: z.string(),
  repositoryId: z.string().optional(),
  phase: jobPhaseSchema,
  progress: z.number(),
  message: z.string(),
  createdAt: z.string(),
  completedAt: z.string().optional(),
  error: z.string().optional(),
  /** 是否在导入时参考注释；显式值会写入该仓库 settings，修改后需要重新导入。 */
  summaryHeaderComments: z.boolean().optional(),
  /** 摘要批次并发数；实验参数，默认 4，会限制在 1~8。 */
  summaryConcurrency: z.number().int().min(1).max(8).optional()
});
export type ImportJob = z.infer<typeof importJobSchema>;

/** 新鲜度判定（只报告，不重分析）：stale 表示内容不一致，drifted 表示 HEAD 变化但哈希未变，unknown 表示没有 HEAD。 */
export const repositoryFreshnessVerdictSchema = z.enum(["fresh", "drifted", "stale", "unknown"]);

export const repositoryFreshnessSchema = z.object({
  verdict: repositoryFreshnessVerdictSchema,
  analyzedAt: z.string(),
  versionStamp: z.string(),
  contentChanged: z.boolean(),
  changedFiles: z.number(),
  headAtAnalysis: z.string().optional(),
  headNow: z.string().optional()
});
export type RepositoryFreshness = z.infer<typeof repositoryFreshnessSchema>;

/** 地址簿里的一条（引擎不读产物就能列出；`mounted` 才带新鲜度）。 */
export const repositoryCatalogEntrySchema = z.object({
  repositoryId: z.string(),
  repositoryPath: z.string(),
  name: z.string(),
  mounted: z.boolean(),
  /** 目录是否仍然存在；不存在时保留条目并如实标注。 */
  exists: z.boolean(),
  /** 仓库产物是否就绪（`.tutor/tutor.db` 等四项）；未挂载时不探测。 */
  artifactsReady: z.boolean().optional(),
  freshness: repositoryFreshnessSchema.optional(),
  /** 增量监听是否正在运行；仅已挂载的仓库有值。 */
  watching: z.boolean().optional(),
  /** 监听启动失败或运行中退出时的错误原文。 */
  watchError: z.string().optional(),
  /** 监听是否被手动暂停，用于与 watching:false（引擎故障）区分。 */
  watchPaused: z.boolean().optional(),
  /** 暂停截止时间（ISO 字符串）；到期后自动恢复。 */
  watchPausedUntil: z.string().optional(),
  /** 预算检查失效时的警告文本；仅失效时有值。 */
  budgetGateNotice: z.string().optional()
});
export type RepositoryCatalogEntry = z.infer<typeof repositoryCatalogEntrySchema>;

/** 懒挂载失败的原因；GUI 据此区分清工作区还是留给用户处置。 */
export const repositoryMountReasonSchema = z.enum(["not_in_catalog", "directory_missing", "artifacts_incomplete"]);
export type RepositoryMountReason = z.infer<typeof repositoryMountReasonSchema>;

/** 线程列表按工作区区分；这些值会持久化，不能为了界面文案改名。 */
export const chatScopeSchema = z.enum(["teach", "map", "practice"]);
export type ChatScope = z.infer<typeof chatScopeSchema>;

export const THREAD_TITLE_CHARS = 5;

/** 连续空白合并后按码点取前 THREAD_TITLE_CHARS 个字符作为标题；空输入返回空字符串。 */
export function threadTitleFromQuestion(question: string): string {
  const line = question.replace(/\s+/g, " ").trim();
  return [...line].slice(0, THREAD_TITLE_CHARS).join("");
}

export function isChatScope(value: unknown): value is ChatScope {
  return chatScopeSchema.safeParse(value).success;
}

/** 对话线程的头部信息；消息正文在 chat_message 表，软删除在读取列表时过滤。 */
export const chatThreadSchema = z.object({
  id: z.string(),
  repositoryId: z.string(),
  scope: chatScopeSchema,
  /** 教学域：`file:<仓内路径>` 或 `dir:<仓内目录>`；map / practice 线程可不填。 */
  scopeRef: z.string().optional(),
  exerciseId: z.string().optional(),
  title: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});
export type ChatThread = z.infer<typeof chatThreadSchema>;

/** 线程中的一条消息；error 非空表示这一轮失败，失败的消息也会入库。 */
export const chatThreadMessageSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant"]),
  content: z.string(),
  createdAt: z.string(),
  error: z.string().optional(),
  /** 产出这条消息的运行 id（轨迹 runId）；历史消息可能没有。 */
  runId: z.string().optional()
});
export type ChatThreadMessage = z.infer<typeof chatThreadMessageSchema>;

export const costComponentSchema = z.object({
  label: z.enum(["未命中输入", "命中输入（缓存）", "输出"]),
  tokens: z.number(),
  ratePerMillionUsd: z.number(),
  /** true 表示未配置缓存命中价，按输入价格计费。 */
  rateFallback: z.boolean(),
  estimatedCostUsd: z.number()
});
export type CostComponent = z.infer<typeof costComponentSchema>;

/** 成本分桶（按场景或按 provider）；一条 `token_usage` 记一个回合。 */
export const costBucketSchema = z.object({
  label: z.string(),
  turns: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number()
});
export type CostBucket = z.infer<typeof costBucketSchema>;

/** 按自然日聚合的用量（取 journal 中 `at` 时间戳的前 10 位）。 */
export const costDaySchema = z.object({
  date: z.string(),
  inputTokens: z.number(),
  outputTokens: z.number()
});
export type CostDay = z.infer<typeof costDaySchema>;

export const costSummarySchema = z.object({
  sessionId: z.string().optional(),
  /** 输入总用量（包含缓存命中部分，与 prompt_tokens 含义一致）。 */
  inputTokens: z.number(),
  /** 按未命中价计费的输入量，等于 inputTokens 减 cacheHitTokens 后逐条求和。 */
  billedInputTokens: z.number(),
  /** 缓存命中的输入量；provider 未上报时为 0。 */
  cacheHitTokens: z.number(),
  outputTokens: z.number(),
  estimatedCostUsd: z.number(),
  monthlyBudgetUsd: z.number(),
  remainingBudgetUsd: z.number(),
  mode: z.enum(["normal", "degraded"]),
  /** 本月计入的回合数 */
  turns: z.number(),
  /** 三档计费的逐项金额；estimatedCostUsd 等于三项之和。 */
  costComponents: z.array(costComponentSchema),
  /** 三档单价都未配置时金额恒为 0，预算检查不生效（判据见 cost.ts）。 */
  pricingConfigured: z.boolean(),
  /** 因预算达到上限而改用本地规则（不消耗 token）的回合数。 */
  degradedTurns: z.number(),
  byScene: z.array(costBucketSchema),
  byProvider: z.array(costBucketSchema),
  byDay: z.array(costDaySchema)
});
export type CostSummary = z.infer<typeof costSummarySchema>;

/** 回合场景名：与 journal 的 scene、引擎回合登记表同一套词。 */
export const turnSceneSchema = z.enum(["teach", "map_chat", "practice_chat"]);
export type TurnScene = z.infer<typeof turnSceneSchema>;

/** 教学回合过程提示；文案由界面定，思考帧不带轮数。 */
export const teachingProgressSchema = z.discriminatedUnion("stage", [
  z.object({ stage: z.literal("thinking") }),
  z.object({ stage: z.literal("reading"), path: z.string() }),
  z.object({ stage: z.literal("searching"), query: z.string() }),
  z.object({ stage: z.literal("loading_skill"), skill: z.string() }),
  z.object({ stage: z.literal("editing_diagram") }),
  z.object({ stage: z.literal("querying_facts") }),
  z.object({ stage: z.literal("calling_external") })
]);
export type TeachingProgress = z.infer<typeof teachingProgressSchema>;

/** 对话流帧类型的唯一定义位置：新增帧类型先加在这里，编译期会检查前后端是否同步。 */
export const scopedStreamProgressSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("thinking") }),
  z.object({ type: z.literal("reading"), path: z.string() }),
  z.object({ type: z.literal("searching"), query: z.string() }),
  z.object({ type: z.literal("loading_skill"), skill: z.string() }),
  z.object({ type: z.literal("editing_diagram") }),
  z.object({ type: z.literal("querying_facts") }),
  z.object({ type: z.literal("calling_external") }),
  z.object({ type: z.literal("progress"), payload: teachingProgressSchema }),
  z.object({ type: z.literal("delta"), delta: z.string() })
]);
export type ScopedStreamProgress = z.infer<typeof scopedStreamProgressSchema>;

export type ScopedStreamFrame =
  | ScopedStreamProgress
  | { type: "error"; error: string }
  | { type: "aborted"; scene: TurnScene }
  | { type: "done"; [key: string]: unknown };

/** 全局广播事件：产物变化发 repository.updated，图变化发 diagram_updated；几何拖动不广播。 */
export const serverEventSchema = z.object({
  type: z.enum(["import.progress", "repository.updated", "diagram_updated", "exercise.progress", "agent.trace"]),
  payload: z.record(z.string(), z.unknown())
});
export type ServerEvent = z.infer<typeof serverEventSchema>;

/** 运行轨迹帧：模型回复保留截断后的正文，工具返回不记录原文。 */
export const agentTracePayloadSchema = z.object({
  repositoryId: z.string(),
  runId: z.string(),
  threadId: z.string().optional(),
  seq: z.number(),
  at: z.string(),
  scene: z.string(),
  kind: z.enum(["turn", "model", "tool", "context"]),
  status: z.enum(["start", "ok", "error", "aborted", "limited"]),
  label: z.string(),
  detail: z.string().optional(),
  reply: z.string().optional(),
  stepId: z.string().optional(),
  round: z.number().optional(),
  tool: z.string().optional(),
  model: z.string().optional(),
  ms: z.number().optional(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  finishReason: z.string().optional(),
  /** 上下文类步（kind=context）的来源与正文：source 是机器名（system/scope/excerpt…），text 已隐去敏感值并截断。 */
  source: z.string().optional(),
  text: z.string().optional(),
  chars: z.number().optional(),
  truncated: z.boolean().optional(),
  /** 工具调用参数的（脱敏、截断后）原文；仅用于详情面板，不提供给模型。 */
  args: z.string().optional(),
  /** 工具返回内容的预览（截取前 N 字并脱敏），仅用于详情面板。 */
  result: z.string().optional()
});
export type AgentTracePayload = z.infer<typeof agentTracePayloadSchema>;

/** 只读能力面的工作区取值，与 `ChatScope` 中的 teach 属于两套词表，存储值固定。 */
export const agentScopeSchema = z.enum(["teaching", "map", "practice"]);
export type AgentScope = z.infer<typeof agentScopeSchema>;

/** 练习工作区里实际走模型的那几种操作；能力清单按它的取证面给。 */
export const practiceOperationSchema = z.enum(["chat", "generate", "grade", "explain"]);
export type PracticeOperation = z.infer<typeof practiceOperationSchema>;

export const agentToolEntrySchema = z.object({
  name: z.string(),
  description: z.string(),
  available: z.boolean(),
  /** 仅在满足额外条件时出现（例如连接了提问通道或外部工具）。 */
  conditional: z.boolean().optional(),
  reason: z.string().optional(),
  external: z.boolean().optional()
});
export type AgentToolEntry = z.infer<typeof agentToolEntrySchema>;

/** `GET /api/repositories/:id/agent-surface` 的返回体：技能清单与当前工作区的工具面。 */
export const agentSurfaceSchema = z.object({
  scope: agentScopeSchema,
  /** 练习工作区的当前操作；其他工作区不返回该字段。 */
  operation: practiceOperationSchema.optional(),
  directories: z.array(z.string()),
  skills: z.array(z.object({ name: z.string(), description: z.string(), directory: z.string() })),
  skillSkipped: z.array(z.object({ dir: z.string(), reason: z.string() })),
  tools: z.array(agentToolEntrySchema)
});
export type AgentSurface = z.infer<typeof agentSurfaceSchema>;

/** 历史回放：按 traceId 汇总的一回合，只还原审计线记下的步骤。 */
export const traceHistoryRunSchema = z.object({
  runId: z.string(),
  scene: z.string(),
  threadId: z.string().optional(),
  status: z.enum(["ok", "error", "aborted", "limited"]),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  /** 出题运行的题目标签；对话运行不返回（标题由当前会话决定）。 */
  title: z.string().optional(),
  summary: z.string().optional(),
  steps: z.array(agentTracePayloadSchema)
});
export type TraceHistoryRun = z.infer<typeof traceHistoryRunSchema>;

export const traceHistorySchema = z.object({ runs: z.array(traceHistoryRunSchema) });
export type TraceHistory = z.infer<typeof traceHistorySchema>;

/** 出题被拒时对外公开的错误码，界面据此展示处理建议；内部阶段名不会出现在这里。 */
export const exerciseDeclineCodeSchema = z.enum(["theme_not_found"]);
export type ExerciseDeclineCode = z.infer<typeof exerciseDeclineCodeSchema>;

export class ContractViolation extends Error {
  constructor(contract: string, issues: string[]) {
    super(`${contract} 的形状不符：${issues.join("；")}`);
    this.name = "ContractViolation";
  }
}

/** 校验并返回窄化后的值；失败时抛出 ContractViolation，不降级也不补默认值。 */
export function checkContract<S extends z.ZodType>(contract: S, value: unknown, name: string): z.infer<S> {
  const parsed = contract.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new ContractViolation(name, parsed.error.issues.map((issue) => `${issue.path.join(".") || "(根)"}：${issue.message}`));
}
