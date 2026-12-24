import {
  agentSurfaceSchema,
  checkContract,
  chatThreadMessageSchema,
  chatThreadSchema,
  costSummarySchema,
  importJobSchema,
  repositoryCatalogEntrySchema,
  scopedStreamProgressSchema,
  serverEventSchema,
  traceHistorySchema,
  type AgentScope,
  type AgentSurface,
  type ChatScope,
  type CostSummary,
  type ExerciseDeclineCode,
  type ImportJob,
  type PracticeOperation,
  type RepositoryCatalogEntry,
  type RepositoryFreshness,
  type RepositoryMountReason,
  type ScopedStreamProgress,
  type ServerEvent,
  type TraceHistory
} from "@codebase-tutor/contract";
import {
  type DiagramSummary,
  type Exercise,
  type ExerciseAnswer,
  type ExerciseBankEntry,
  type ExerciseKind,
  type ExerciseType,
  type ExerciseResult,
  type FadedState,
  type PracticeSummary,
  type RecommendedTutorSettings,
  type RepositoryIndex,
  type RepoLearningRecord,
  type Topic,
  type TutorSession,
  type TutorSettings,
  type Diagram
} from "@codebase-tutor/domain";
export type { RepositoryCatalogEntry, RepositoryFreshness, ScopedStreamProgress } from "@codebase-tutor/contract";

import {z, type ZodType } from "zod";

export interface Workspace {
  repositoryId: string;
  repositoryPath: string;
}

export function parseScopedStreamFrame(raw: unknown): ScopedStreamProgress {
  return toScopedEvent(checkContract(scopedStreamProgressSchema, raw, "stream.progress"));
}

/** 读取字段时缺省取默认值；never 断言用于保证共享类型新增帧时编译失败。 */
function toScopedEvent(event: ScopedStreamProgress): ScopedStreamProgress {
  switch (event.type) {
    case "thinking": return { type: "thinking" };
    case "reading": return { type: "reading", path: String(event.path ?? "") };
    case "searching": return { type: "searching", query: String(event.query ?? "") };
    case "loading_skill": return { type: "loading_skill", skill: String(event.skill ?? "") };
    case "editing_diagram": return { type: "editing_diagram" };
    case "querying_facts": return { type: "querying_facts" };
    case "calling_external": return { type: "calling_external" };
    case "progress": return { type: "progress", payload: event.payload };
    case "delta": return { type: "delta", delta: String(event.delta ?? "") };
    default: {
      const unhandled: never = event;
      throw new Error(`未登记的过程帧：${JSON.stringify(unhandled)}`);
    }
  }
}

export type MapDoneFrame =
  | { reply: string; provider: string; diagram?: { id: string; name: string }; asked?: { toolCallId: string; facet: string; question: string; options: string[] }; interrupted?: undefined }
  | { reply?: undefined; provider: string; diagram?: { id: string; name: string }; asked?: undefined; interrupted: { reason: string; detail: string } };

/** 一次流式回合的客户端句柄：turnId 中止引擎侧回合，signal 中止本连接。 */
export interface StreamTurn {
  turnId?: string;
  signal?: AbortSignal;
}

async function sseStream<TDone>(url: string, payload: unknown, onEvent: (event: ScopedStreamProgress) => void, signal?: AbortSignal): Promise<TDone> {
  const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), ...(signal ? { signal } : {}) });
  if (!response.ok || !response.body) {
    const body = await response.json().catch(() => ({ error: "请求失败" })) as { error?: string };
    throw new Error(body.error ?? "请求失败");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let final: TDone | undefined;
  const consume = (chunk: string): void => {
    const line = chunk.startsWith("data: ") ? chunk.slice(6) : "";
    if (!line) return;
    const event = JSON.parse(line) as Record<string, unknown> & { type: string };
    if (event.type === "error") throw new Error(String(event.error ?? "LLM 对话失败"));
    if (event.type === "done") {
      final = event as TDone;
      return;
    }
    // 中止帧由调用方本地收尾，这里跳过
    if (event.type === "aborted") return;
    onEvent(parseScopedStreamFrame(event));
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let boundary = buffer.indexOf("\n\n");
    while (boundary >= 0) {
      consume(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
    }
  }
  if (!final) throw new Error("连接中断，未收到完整回复");
  return final;
}

export type ThinkingEffort = "auto" | "off" | "low" | "high" | "max";

/** 必须与引擎 llm/runtime.ts 中的 LLM_PROVIDERS 保持一致；空串表示使用 .env 配置。 */
export type LlmProviderKind = "openai-compatible" | "openai";

/** efforts 为该模型支持的显式思考档位；auto 始终可用。 */
export interface ThinkingCapabilityInfo {
  model: string;
  style: "deepseek" | "openai" | "anthropic" | "none" | "unknown";
  efforts: Exclude<ThinkingEffort, "auto">[];
}

/** 引擎读取 .env 后一次性下发的运行时配置。 */
export /** 协议给的默认值（不是环境变量，也不是用户配置）。 */
interface LlmProtocolDefaults {
  baseUrl: string;
  timeoutMs: number;
  /** 生效的上下文窗口（token）：占位符直接显示这个数。 */
  contextWindow: number;
  /** 默认单次输出上限（token，含思考与正文）。 */
  maxOutputTokens: number;
}

/** 单价某一档的来源：runtime 来自 LLM 配置，env 来自 .env，unset 表示两层都未配置。 */
export type PricingSource = "runtime" | "env" | "unset";

export interface LlmSettings {
  /** 运行时服务商覆盖；空串 = 用 .env。 */
  provider: string;
  /** 运行时模型覆盖；空串 = 用 .env。 */
  model: string;
  baseUrl: string;
  thinking: ThinkingEffort;
  /** 只回掩码，引擎从不回显明文。 */
  apiKeyMasked: string;
  hasApiKey: boolean;
  defaults: LlmProtocolDefaults;
  thinkingCapability?: ThinkingCapabilityInfo;
  /** 空串表示该项使用 .env 配置；单位为人民币/百万 token（字段名中的 USD 实际表示人民币）。 */
  inputUsdPerMillion?: string;
  outputUsdPerMillion?: string;
  cacheHitUsdPerMillion?: string;
  /** 单次请求超时（毫秒），空串 = 用 .env。 */
  timeoutMs?: string;
  /** 该模型的上下文窗口（token），空串 = 按环境变量与缺省。 */
  contextWindow?: string;
  /** 该模型的单次输出上限（token，含思考与正文）；空串表示使用默认上限。 */
  maxOutputTokens?: string;
  activeTimeoutMs?: number;
  timeoutRange?: { minMs: number; maxMs: number };
  /** 当前生效的三档单价（人民币 / 百万 token）。 */
  pricing?: { inputPerMillionUsd: number; cacheHitPerMillionUsd?: number; outputPerMillionUsd: number };
  pricingSources?: { input: PricingSource; output: PricingSource; cacheHit: PricingSource };
  /** local 表示配置不完整或缺少密钥。 */
  activeModel?: string;
  activeProvider?: string;
  activeMode?: "remote" | "local";
}

/** PUT 的部分更新：省略 = 保持不变，空串 = 清除该项并回落 .env（apiKey 空串即删除已存密钥）。 */
export interface LlmProfileView {
  id: string;
  name: string;
  provider: string;
  model: string;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  inputUsdPerMillion: string;
  outputUsdPerMillion: string;
  cacheHitUsdPerMillion: string;
  contextWindow: string;
  maxOutputTokens: string;
}

export interface LlmProfilesView {
  activeId: string;
  profiles: LlmProfileView[];
  /** 切换时的提醒（例如思考档位被重置）。 */
  notice?: string;
}

export interface SkillItem {
  name: string;
  description: string;
  /** 出厂包里存在同名技能。 */
  bundled: boolean;
  /** 同名但内容与出厂版不同。 */
  modified: boolean;
  files: string[];
}

/** 与出厂版本的逐行差异（界面常驻显示）。 */
export interface SkillDiffLine {
  kind: "same" | "add" | "del";
  text: string;
}

export interface SkillFileDiff {
  file: string;
  status: "added" | "removed" | "modified";
  hunks: SkillDiffLine[][];
}

export interface SkillDiff {
  bundled: boolean;
  files: SkillFileDiff[];
}

export interface McpConfigView {
  path: string;
  text: string;
  servers: Array<{ name: string; command: string; args?: string[]; cwd?: string; allowedTools?: string[]; envKeys: string[] }>;
  skipped: Array<{ server: string; reason: string }>;
}

export type LlmSettingsPatch = Partial<{
  provider: LlmProviderKind | "";
  model: string;
  baseUrl: string;
  apiKey: string;
  thinking: ThinkingEffort;
  inputUsdPerMillion: string;
  outputUsdPerMillion: string;
  cacheHitUsdPerMillion: string;
  timeoutMs: string;
  contextWindow: string;
  maxOutputTokens: string;
}>;

/** 带状态码的 HTTP 失败；仓库类 404 带 reason，出题被拒带 code。 */
export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly reason?: RepositoryMountReason, readonly code?: ExerciseDeclineCode, /** no_theme_hits 时的替代主题词，界面提示「换个主题试试」。 */ readonly suggestions?: string[]) {
    super(message);
    this.name = "ApiError";
  }
}

export const isNotFound = (error: unknown): boolean => error instanceof ApiError && error.status === 404;

async function requestRaw(path: string, init?: RequestInit): Promise<unknown> {
  // 仅带 body 时声明 JSON Content-Type：Fastify 会以 400 拒「json 头 + 空 body」的无体请求
  const response = await fetch(path, { ...init, headers: { ...(init?.body ? { "Content-Type": "application/json" } : {}), ...(init?.headers ?? {}) } });
  const body = await response.json() as { error?: string; reason?: RepositoryMountReason; code?: ExerciseDeclineCode; suggestions?: string[] };
  if (!response.ok) throw new ApiError(response.status, body.error ?? "请求失败", body.reason, body.code, body.suggestions);
  return body;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return (await requestRaw(path, init)) as T;
}

async function checked<T>(name: string, schema: ZodType<T>, path: string, init?: RequestInit): Promise<T> {
  return checkContract(schema, await requestRaw(path, init), name);
}

export interface DiagramPosition {
  id: string;
  x: number;
  y: number;
}

/** ref 已不在当前索引，界面画成失效。 */
export interface DiagramWarning {
  node: string;
  reason: string;
}

/** failed 状态必须明确显示，写入失败时不能显示为「已保存」。 */
export type SaveState = "synced" | "queued" | "saving" | "saved" | "failed";

export const api = {
  getLlmSettings: () => request<LlmSettings>("/api/llm/settings"),
  updateLlmSettings: (partial: LlmSettingsPatch) => request<LlmSettings>("/api/llm/settings", { method: "PUT", body: JSON.stringify(partial) }),
  getSkills: () => request<{ skills: SkillItem[] }>("/api/skills"),
  readSkill: (name: string) => request<{ text: string; files: string[] }>(`/api/skills/${encodeURIComponent(name)}`),
  readSkillFile: (name: string, file: string) => request<{ text: string; files: string[] }>(`/api/skills/${encodeURIComponent(name)}/files/${encodeURIComponent(file)}`),
  writeSkillFile: (name: string, file: string, text: string) => request<{ files: string[] }>(`/api/skills/${encodeURIComponent(name)}/files/${encodeURIComponent(file)}`, { method: "PUT", body: JSON.stringify({ text }) }),
  createSkillFile: (name: string, file: string) => request<{ files: string[] }>(`/api/skills/${encodeURIComponent(name)}/files`, { method: "POST", body: JSON.stringify({ file }) }),
  skillDiff: (name: string) => request<SkillDiff>(`/api/skills/${encodeURIComponent(name)}/diff`),
  writeSkill: (name: string, text: string) => request<{ files: string[] }>(`/api/skills/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify({ text }) }),
  createSkill: (name: string) => request<{ text: string; files: string[] }>("/api/skills", { method: "POST", body: JSON.stringify({ name }) }),
  uploadSkill: (name: string, fileName: string, base64: string) => request<{ files: string[] }>("/api/skills/upload", { method: "POST", body: JSON.stringify({ name, fileName, base64 }) }),
  deleteSkill: (name: string) => request<{ name: string }>(`/api/skills/${encodeURIComponent(name)}`, { method: "DELETE" }),
  getMcpConfig: () => request<McpConfigView>("/api/mcp/config"),
  putMcpConfig: (text: string) => request<McpConfigView>("/api/mcp/config", { method: "PUT", body: JSON.stringify({ text }) }),
  getLlmProfiles: () => request<LlmProfilesView>("/api/llm/profiles"),
  captureLlmProfile: (name: string) => request<LlmProfilesView>("/api/llm/profiles/capture", { method: "POST", body: JSON.stringify({ name }) }),
  saveLlmProfile: (payload: { id?: string; name?: string; provider?: string; model?: string; baseUrl?: string; apiKey?: string; inputUsdPerMillion?: string; outputUsdPerMillion?: string; cacheHitUsdPerMillion?: string; contextWindow?: string; maxOutputTokens?: string }) => request<LlmProfilesView>("/api/llm/profiles", { method: "POST", body: JSON.stringify(payload) }),
  deleteLlmProfile: (id: string) => request<LlmProfilesView>(`/api/llm/profiles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  activateLlmProfile: (id: string) => request<LlmProfilesView>(`/api/llm/profiles/${encodeURIComponent(id)}/activate`, { method: "POST" }),
  testLlmProfile: (payload: { id?: string; provider?: string; model?: string; baseUrl?: string; apiKey?: string }) => request<{ ok: boolean }>("/api/llm/profiles/test", { method: "POST", body: JSON.stringify(payload) }),
  submitImport: (path: string, summaryHeaderComments?: boolean) => request<ImportJob>("/api/imports", { method: "POST", body: JSON.stringify({ path, ...(summaryHeaderComments === undefined ? {} : { summaryHeaderComments }) }) }),
  /** 打开本机目录选择窗口；取消不是错误。 */
  pickDirectory: () => request<{ path?: string; canceled?: boolean }>("/api/imports/pick-directory", { method: "POST" }),
  getImport: (jobId: string) => checked<ImportJob>("import", importJobSchema, `/api/imports/${jobId}`),
  /** 地址簿列表：只读登记信息，不读取仓库产物。 */
  listRepositories: () => checked("repositories", z.object({ repositories: z.array(repositoryCatalogEntrySchema) }), "/api/repositories"),
  mountRepository: (repositoryId: string) => request<{ repositoryId: string; repositoryPath: string; freshness: RepositoryFreshness }>(`/api/repositories/${repositoryId}/mount`, { method: "POST" }),
  /** 移出地址簿；只动引擎登记，不碰仓库里的 .tutor/。 */
  forgetRepository: (repositoryId: string, artifacts = false) => request<{ repositories: RepositoryCatalogEntry[]; artifacts?: "removed" | "absent" | "refused" }>(`/api/repositories/${repositoryId}${artifacts ? "?artifacts=1" : ""}`, { method: "DELETE" }),
  getIndex: (repositoryId: string) => request<RepositoryIndex>(`/api/repositories/${repositoryId}/index`),
  /** 恢复出厂技能：把用户技能目录里出厂技能的副本覆盖回出厂版本（用户自建技能不动）。 */
  restoreSkills: () => request<{ restored: string[]; files: number }>("/api/skills/restore", { method: "POST" }),
  getProfile: () => checked("profile", z.object({ profile: z.string(), path: z.string() }), "/api/profile"),
  putProfile: (profile: string) => request<{ profile: string; path: string }>("/api/profile", { method: "PUT", body: JSON.stringify({ profile }) }),
  chatProfile: (message: string) => request<{ reply: string; profile: string }>("/api/profile/chat", { method: "POST", body: JSON.stringify({ message }) }),
  polishText: (text: string, label: string, instruction?: string) => request<{ text: string }>("/api/text/edit", { method: "POST", body: JSON.stringify({ text, label, instruction }) }),
  /** 只查询能力列表（技能与工具面），不调用模型。 */
  getAgentSurface: (repositoryId: string, scope: AgentScope, operation?: PracticeOperation) => checked<AgentSurface>("agent-surface", agentSurfaceSchema, `/api/repositories/${repositoryId}/agent-surface?scope=${scope}${operation ? `&operation=${operation}` : ""}`),
  /** 按 traceId 汇总 journal；传入 threadId 时只返回该会话的记录。只读操作。 */
  getTraceHistory: (repositoryId: string, scope: AgentScope, limit = 20, threadId?: string | null) => checked<TraceHistory>("trace-history", traceHistorySchema, `/api/repositories/${repositoryId}/trace?limit=${limit}&scope=${scope}${threadId ? `&threadId=${encodeURIComponent(threadId)}` : ""}`),
  getReport: (repositoryId: string) => request<{ index: RepositoryIndex; estimate: { cachedFiles: number; summarizedFiles: number; estimatedInputTokens: number; estimatedCostUsd: number; provider: string } }>(`/api/repositories/${repositoryId}/report`),
  getSource: (repositoryId: string, path: string, line: number) => request<{ path: string; line: number; content: string }>(`/api/repositories/${repositoryId}/source?path=${encodeURIComponent(path)}&line=${line}`),
  /* 画图路由只读写图元，不发模型；结构改动只经 agent 的 set_diagram。 */
  listDiagrams: (repositoryId: string) => request<{ diagrams: DiagramSummary[] }>(`/api/repositories/${repositoryId}/diagrams`),
  /** 新建空白图；未指定名称时由引擎生成「未命名图」并去重。 */
  createDiagram: (repositoryId: string, name?: string) => request<{ diagram: Diagram }>(`/api/repositories/${repositoryId}/diagrams`, { method: "POST", body: JSON.stringify(name ? { name } : {}) }),
  getDiagram: (repositoryId: string, diagramId: string) => request<{ diagram: Diagram; warnings: DiagramWarning[]; filesByNode: Record<string, { path: string; line: number }[]> }>(`/api/repositories/${repositoryId}/diagrams/${encodeURIComponent(diagramId)}`),
  renameDiagram: (repositoryId: string, diagramId: string, name: string) => request<{ diagram: Diagram }>(`/api/repositories/${repositoryId}/diagrams/${encodeURIComponent(diagramId)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  deleteDiagram: (repositoryId: string, diagramId: string) => request<{ deleted: boolean; diagramId: string }>(`/api/repositories/${repositoryId}/diagrams/${encodeURIComponent(diagramId)}`, { method: "DELETE" }),
  /** 只提交发生变化的位置，不生成新版本（版本只由 agent 修改结构时产生）。 */
  saveDiagramGeometry: (repositoryId: string, diagramId: string, positions: DiagramPosition[], groups?: DiagramPosition[]) => request<{ diagram: Diagram }>(`/api/repositories/${repositoryId}/diagrams/${encodeURIComponent(diagramId)}/geometry`, { method: "PUT", body: JSON.stringify({ positions, ...(groups ? { groups } : {}) }) }),
  /** 恢复到指定版本的快照（index 为 versions 下标，从旧到新）；引擎会新增一条恢复记录，不截断历史。 */
  restoreDiagram: (repositoryId: string, diagramId: string, index: number) => request<{ diagram: Diagram }>(`/api/repositories/${repositoryId}/diagrams/${encodeURIComponent(diagramId)}/restore`, { method: "POST", body: JSON.stringify({ index }) }),
  getPractice: (repositoryId: string) => request<PracticeSummary>(`/api/repositories/${repositoryId}/practice`),
  getLearner: (repositoryId: string) => request<RepoLearningRecord>(`/api/repositories/${repositoryId}/learner`),
  /** 用户级主题：所有仓库共用，删除是软删。 */
  listTopics: () => request<{ topics: Topic[] }>("/api/topics"),
  createTopic: (input: { id?: string; label: string; hint?: string }) => request<{ topic: Topic }>("/api/topics", { method: "POST", body: JSON.stringify(input) }),
  updateTopic: (topicId: string, patch: { label?: string; hint?: string }) => request<{ topic: Topic }>(`/api/topics/${encodeURIComponent(topicId)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  deleteTopic: (topicId: string) => request<{ deleted: boolean }>(`/api/topics/${encodeURIComponent(topicId)}`, { method: "DELETE" }),
  mergeTopics: (topicId: string, targetId: string) => request<{ topic: Topic }>(`/api/topics/${encodeURIComponent(topicId)}/merge`, { method: "POST", body: JSON.stringify({ targetId }) }),
  listExercises: (repositoryId: string) => request<{ exercises: ExerciseBankEntry[] }>(`/api/repositories/${repositoryId}/exercises`),
  deleteExercise: (repositoryId: string, exerciseId: string) => request<{ deleted: number }>(`/api/repositories/${repositoryId}/exercises/${encodeURIComponent(exerciseId)}`, { method: "DELETE" }),
  createExercise: (repositoryId: string, options: { kind?: ExerciseKind; type?: ExerciseType; targetUnitId?: string; tag?: string; tagId?: string; variantNonce?: number; jobId?: string; themeFallback?: boolean } = {}, signal?: AbortSignal) => request<Exercise>(`/api/repositories/${repositoryId}/exercises`, { method: "POST", body: JSON.stringify(options), ...(signal ? { signal } : {}) }),
  /** 已结束时返回 canceled=false。 */
  cancelExerciseGeneration: (repositoryId: string, jobId: string) => request<{ canceled: boolean }>(`/api/repositories/${repositoryId}/exercises/${encodeURIComponent(jobId)}/cancel`, { method: "POST" }),
  submitExercise: (repositoryId: string, exerciseId: string, answer: ExerciseAnswer) => request<ExerciseResult>(`/api/repositories/${repositoryId}/exercises/${encodeURIComponent(exerciseId)}/answer`, { method: "POST", body: JSON.stringify(answer) }),
  /** 为已提交的作答生成讲评；每次调用会发起一次 LLM 请求。 */
  explainExercise: (repositoryId: string, exerciseId: string, answer: ExerciseAnswer) => request<{ explanation: string }>(`/api/repositories/${repositoryId}/exercises/${encodeURIComponent(exerciseId)}/explain`, { method: "POST", body: JSON.stringify(answer) }),
  getCost: (repositoryId: string, sessionId?: string) => checked<CostSummary>("cost", costSummarySchema, `/api/repositories/${repositoryId}/cost${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ""}`),
  setBudget: (repositoryId: string, monthlyBudgetUsd: number) => checked<CostSummary>("budget", costSummarySchema, `/api/repositories/${repositoryId}/settings`, { method: "PUT", body: JSON.stringify({ monthlyBudgetUsd }) }),
  createSession: (repositoryId: string, scopeRef: string, settings?: TutorSettings) => request<{ session: TutorSession; recommendedSettings: RecommendedTutorSettings; faded: FadedState }>("/api/sessions", { method: "POST", body: JSON.stringify({ repositoryId, scopeRef, ...(settings ? { settings } : {}) }) }),
  updateSessionSettings: (sessionId: string, settings: TutorSettings) => request<{ settings: TutorSettings }>(`/api/sessions/${encodeURIComponent(sessionId)}/settings`, { method: "PATCH", body: JSON.stringify({ settings }) }),
  /** 按 id 获取代码问答会话；未命中时由引擎从 chat_session 和 chat_message 重建。 */
  getSession: (sessionId: string) => request<TutorSession>(`/api/sessions/${encodeURIComponent(sessionId)}`),
  // 删除为软删除：数据库行保留，但列表和正文中不可见。
  /** 会话列表：threads 只包含已有发言的会话；current 返回界面当前打开的会话（即使尚未发言也返回）。 */
  listThreads: (repositoryId: string, scope: ChatScope, current?: string) => checked("threads", z.object({ threads: z.array(chatThreadSchema), current: chatThreadSchema.nullable() }), `/api/repositories/${repositoryId}/threads?scope=${scope}${current ? `&current=${encodeURIComponent(current)}` : ""}`),
  createThread: (repositoryId: string, payload: { scope: ChatScope; scopeRef?: string; exerciseId?: string; title?: string }) => checked("thread", z.object({ thread: chatThreadSchema }), `/api/repositories/${repositoryId}/threads`, { method: "POST", body: JSON.stringify(payload) }),
  getThreadMessages: (threadId: string) => checked("threadMessages", z.object({ thread: chatThreadSchema, messages: z.array(chatThreadMessageSchema) }), `/api/threads/${encodeURIComponent(threadId)}/messages`),
  /** 切换文件或目录时改变当前会话绑定的 scopeRef，历史消息保留。 */
  rebindThread: (threadId: string, scopeRef: string) => checked("thread", z.object({ thread: chatThreadSchema }), `/api/threads/${encodeURIComponent(threadId)}`, { method: "PATCH", body: JSON.stringify({ scopeRef }) }),
  renameThread: (threadId: string, title: string) => checked("thread", z.object({ thread: chatThreadSchema }), `/api/threads/${encodeURIComponent(threadId)}`, { method: "PATCH", body: JSON.stringify({ title }) }),
  deleteThread: (threadId: string) => checked("threadDelete", z.object({ deleted: z.boolean(), threadId: z.string() }), `/api/threads/${encodeURIComponent(threadId)}`, { method: "DELETE" }),
  deleteThreadMessage: (threadId: string, messageId: string, target: { text: string; user: boolean }) => checked("threadMessageDelete", z.object({ deleted: z.array(z.string()) }), `/api/threads/${encodeURIComponent(threadId)}/messages/${encodeURIComponent(messageId)}`, { method: "DELETE", body: JSON.stringify(target) }),
  sendMessageStream: (sessionId: string, content: string, settings: TutorSettings, onEvent: (event: ScopedStreamProgress) => void, turn: StreamTurn = {}) =>
    sseStream<{ session: TutorSession; message: { content: string }; cost: CostSummary; provider: string }>(
      `/api/sessions/${sessionId}/messages`,
      { content, settings, ...(turn.turnId ? { turnId: turn.turnId } : {}) },
      onEvent,
      turn.signal
    ),
  /** diagramId 为画布当前打开的图 id。 */
  mapChatStream: (repositoryId: string, payload: { content: string; scopePaths?: string[]; path?: string; threadId?: string; diagramId?: string; resumeAsk?: string }, onEvent: (event: ScopedStreamProgress) => void, turn: StreamTurn = {}) =>
    sseStream<MapDoneFrame>(`/api/repositories/${repositoryId}/map-chat/stream`, { ...payload, ...(turn.turnId ? { turnId: turn.turnId } : {}) }, onEvent, turn.signal),
  practiceChat: (repositoryId: string, payload: { content: string; exerciseId: string; threadId?: string; explainMode?: boolean }, onEvent: (event: ScopedStreamProgress) => void, turn: StreamTurn = {}) =>
    sseStream<{ reply: string; provider: string; diagram?: undefined; asked?: undefined; interrupted?: undefined }>(`/api/repositories/${repositoryId}/practice-chat`, { ...payload, ...(turn.turnId ? { turnId: turn.turnId } : {}) }, onEvent, turn.signal),
  /** 请求停止生成；返回 404 表示该轮已结束，调用方可以忽略该错误。 */
  stopTurn: (turnId: string) => request<{ stopped: boolean }>("/api/turns/stop", { method: "POST", body: JSON.stringify({ turnId }) })
};

// 空闲超时阈值：引擎每 25s 发送一次心跳，75s 相当于连续丢失三帧。
const STREAM_IDLE_MS = 75_000;

export function subscribeServerEvents(onEvent: (event: ServerEvent) => void, signal?: AbortSignal): () => void {
  const controller = new AbortController();
  let stopped = false;
  const abortBoth = (): void => { stopped = true; controller.abort(); };
  signal?.addEventListener("abort", abortBoth, { once: true });

  const delay = (ms: number): Promise<void> => new Promise((resolve) => {
    const timer = window.setTimeout(resolve, ms);
    controller.signal.addEventListener("abort", () => { window.clearTimeout(timer); resolve(); }, { once: true });
  });

  void (async () => {
    let failures = 0;
    while (!stopped && !controller.signal.aborted) {
      // 每次重连使用独立 controller，空闲超时只中止当前连接。
      const attempt = new AbortController();
      const relayAbort = (): void => attempt.abort();
      controller.signal.addEventListener("abort", relayAbort);
      try {
        const response = await fetch("/api/events", { signal: attempt.signal });
        if (!response.ok || !response.body) {
          throw new Error(`事件流建立失败（HTTP ${String(response.status)}）`);
        }
        failures = 0;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          let idleTimer = 0;
          const idle = new Promise<never>((_, reject) => { idleTimer = window.setTimeout(() => reject(new Error("事件流空闲超时")), STREAM_IDLE_MS); });
          let chunk;
          try {
            chunk = await Promise.race([reader.read(), idle]);
          } finally {
            window.clearTimeout(idleTimer);
          }
          const { done, value } = chunk;
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let boundary = buffer.indexOf("\n\n");
          while (boundary >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const line = frame.split("\n").find((entry) => entry.startsWith("data: "));
            if (line) {
              try {
                // 解析或校验失败的帧直接跳过，不中断事件流。
                onEvent(checkContract(serverEventSchema, JSON.parse(line.slice(6)), "events"));
              } catch (error) {
                console.error("[gui] 事件流有一帧不符契约，已跳过：", error instanceof Error ? error.message : error);
              }
            }
            boundary = buffer.indexOf("\n\n");
          }
        }
      } catch {
        // 空闲超时进入这里，随后按退避策略重连。
        attempt.abort();
        if (stopped || controller.signal.aborted) break;
      } finally {
        controller.signal.removeEventListener("abort", relayAbort);
      }
      if (stopped || controller.signal.aborted) break;
      // 服务端正常结束连接后也进入重连流程。
      await delay(Math.min(1_000 * 2 ** failures++, 20_000));
    }
  })();

  return abortBoth;
}
