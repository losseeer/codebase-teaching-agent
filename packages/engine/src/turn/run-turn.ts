import { currentTraceId, id } from "@codebase-tutor/platform";
import type { TeachingProgress } from "@codebase-tutor/contract";
import type { Exercise, FadedState, RepositoryAnalysis, RepositoryIndex, TutorMessage, TutorSession } from "@codebase-tutor/domain";
import { policyFor } from "@codebase-tutor/domain";

import type { LlmCompletion, LlmProvider, LlmUsage } from "../application/port/llm-provider.js";
import { flagTruncatedReply, isLlmAborted } from "../application/port/llm-provider.js";
import { CONTEXT_SHARE, contextShare } from "../adapter/outbound/llm/context-window.js";
import { type ConversationBlock, renderConversation } from "../adapter/outbound/llm/conversation.js";
import { callNeighborhoodSection } from "@codebase-tutor/analysis";
import type { FileReadRecord } from "../source/read-file.js";
import type { CodeSearchRecord, SearchCorpus } from "../source/search-code.js";
import type { AskClaimAudit, AskFacet, AskResume, AskUserAudit } from "../source/ask-user.js";
import type { ExternalToolContext, FactsToolContext, ReadToolProgress, SetDiagramToolContext, SkillsToolContext, ToolTraceStep } from "../source/tools/types.js";
import type { TurnCheckpointChannel, TurnInterrupt, TurnStopReason } from "../source/tool-loop.js";
import { completeWithReadTool, type ModelCallRecord } from "../source/tool-loop.js";
import { emitAgentTrace } from "./agent-trace.js";
import { recordEgress, type EgressCollector } from "../adapter/outbound/security/egress-log.js";
import type { ScopeRef } from "../source/scope-ref.js";
import type { McpCallAudit } from "@codebase-tutor/domain";
import { assembleContext } from "./context-teaching.js";
import { graphNeighborhood, joinList, mapContextCap, scopeSection, structurePanorama } from "./context-canvas.js";
import { excerptForAnchor, excerptsWithinBudget } from "./context-excerpt.js";
import { exerciseQaSystemPrompt, overviewSystemPrompt, teachingSystemPrompt } from "./prompts.js";

/**
  练习的标准答案与锚点不进上下文；工作区同时决定工具面过滤。
  选中范围清单与已分析集交集为空时不注入选中范围段。
  */

export type { TeachingProgress };

const practiceContextCap = () => contextShare(CONTEXT_SHARE.practiceContext);

export interface ScopedChatTurn {
  role: "user" | "assistant";
  content: string;
}

function conversationBlock(history: ScopedChatTurn[] | undefined, query: string, usedCharacters: number): ConversationBlock {
  return renderConversation({ turns: history ?? [], query, usedCharacters });
}

export type MapChatProgress = ReadToolProgress;

function progressToStage(progress: ReadToolProgress): TeachingProgress {
  switch (progress.type) {
    case "thinking": return { stage: "thinking" };
    case "reading": return { stage: "reading", path: progress.path };
    case "searching": return { stage: "searching", query: progress.query };
    case "loading_skill": return { stage: "loading_skill", skill: progress.skill };
    case "editing_diagram": return { stage: "editing_diagram" };
    case "querying_facts": return { stage: "querying_facts" };
    case "calling_external": return { stage: "calling_external" };
  }
}

export interface ScopedChatResult {
  reply: string;
  provider: string;
  usage?: LlmUsage;
  fileReads?: FileReadRecord[];
  codeSearches?: CodeSearchRecord[];
  toolRounds: number;
  /** 本回合从第几轮检查点续跑。 */
  resumedFromRound?: number;
  stoppedBy?: TurnStopReason;
  /** 本回合的外部工具调用记录，含失败。 */
  mcpCalls?: McpCallAudit[];
  skillReads?: { skill: string; chars: number; found: boolean; ms?: number }[];
  asked?: AskUserAudit;
  askRefused?: string;
  /** 本回合被中断时的结论，无成品。 */
  interrupted?: TurnInterrupt;
  /** 对上一回合提问的认领结局。 */
  askClaimed?: AskClaimAudit;
  /** 本回合历史折叠与找回的条数。 */
  conversation: { foldedMessages: number; recalledMessages: number };
  modelMs?: number;
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n…（上下文过长已截断）` : text;
}

export interface TutorReply {
  session: TutorSession;
  assistant: TutorMessage;
  provider: string;
  usage?: LlmUsage;
  fileReads?: FileReadRecord[];
  codeSearches?: CodeSearchRecord[];
  /** 工具循环实际轮数；单轮调用为 0。 */
  toolRounds?: number;
  /** 外部工具调用记录，含失败。 */
  mcpCalls?: McpCallAudit[];
  skillReads?: { skill: string; chars: number; found: boolean; ms?: number }[];
  /** 历史折叠与找回的条数。 */
  conversation: { foldedMessages: number; recalledMessages: number };
  /** 从第几轮检查点续跑。 */
  resumedFromRound?: number;
  stoppedBy?: TurnStopReason;
  modelMs?: number;
}

export interface RespondOptions {
  /** 索引：提供时教学域可列出目录内文件。 */
  index?: RepositoryIndex;
  /** 依赖图：提供时上下文注入调用邻接。 */
  analysis?: RepositoryAnalysis;
  /** search_code 语料：提供时开放检索工具。 */
  search?: SearchCorpus;
  /** 静态产物的只读查询通道：提供时开放 `query_facts`。 */
  facts?: FactsToolContext;
  onProgress?: (progress: TeachingProgress) => void;
  /** 外部中止信号：贯穿工具循环。 */
  signal?: AbortSignal;
  /** 每轮工具调用前的预算闸门。 */
  budgetGuard?: () => string | undefined;
  checkpoint?: TurnCheckpointChannel;
  skills?: SkillsToolContext;
  external?: ExternalToolContext;
  /** 运行轨迹的归属；不传则不发轨迹。 */
  trace?: TurnTraceContext;
  /** 每次模型调用结束回调一条，供审计线记录耗时。 */
  onModelCall?: (call: ModelCallRecord) => void;
  /** 由教学层生成并注入 system prompt；不含教学档位。 */
  learnerSnapshot?: string;
  /** 跨仓库的用户画像；空值时提示词里不出现这一段。 */
  profile?: string;
}

export interface TurnTraceContext {
  repositoryId: string;
  threadId?: string;
  prompt?: string;
}

export interface RunTurnInput {
  /** 工作区：过滤工具面，并决定落库与埋点的口径。 */
  scope: "teaching" | "map" | "practice";
  provider: LlmProvider;
  /** 装配好的系统提示词与本轮用户消息，不再加工。 */
  system: string;
  user: string;
  /** 输出预算；省略即取 `DEFAULT_MAX_TOKENS`。 */
  maxTokens?: number;
  temperature: number;
  /** 场景标签，透传给每一轮调用。 */
  scene: string;
  /** 已分析仓库根：read_file 只在此范围内读取。 */
  repositoryPath?: string;
  search?: SearchCorpus;
  diagram?: SetDiagramToolContext;
  facts?: FactsToolContext;
  skills?: SkillsToolContext;
  /** 提问通道；`resume` 表示本句是回答上一回合的提问。 */
  ask?: { facets: AskFacet[]; resume?: AskResume };
  external?: ExternalToolContext;
  checkpoint?: TurnCheckpointChannel;
  budgetGuard?: () => string | undefined;
  /** 到上限时中断回合并保留检查点。 */
  interruptAtLimit?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: ReadToolProgress) => void;
  /** 运行轨迹的归属；不传则不发轨迹。 */
  trace?: TurnTraceContext;
  /** 每次模型调用结束回调一条，供审计线记录耗时。 */
  onModelCall?: (call: ModelCallRecord) => void;
}

export interface RunTurnResult {
  completion: LlmCompletion;
  usage?: LlmUsage;
  /** 工具循环实际轮数；单轮调用为 0。 */
  rounds: number;
  fileReads: FileReadRecord[];
  codeSearches: CodeSearchRecord[];
  mcpCalls: McpCallAudit[];
  skillReads: { skill: string; chars: number; found: boolean }[];
  resumedFromRound?: number;
  stoppedBy?: TurnStopReason;
  modelMs?: number;
  /** 本回合以向用户提问收尾。 */
  asked?: AskUserAudit;
  askRefused?: string;
  /** 本回合被中断时的结论，无成品。 */
  interrupted?: TurnInterrupt;
  /** 对上一回合提问的认领结局。 */
  askClaimed?: AskClaimAudit;
}

/** 回合的唯一发射处：按工作区与通道选工具循环或单轮调用。 */
export async function runTurn(input: RunTurnInput): Promise<RunTurnResult> {
  const trace = input.trace;
  const runId = trace ? currentTraceId() ?? id() : undefined;
  const startedAt = Date.now();
  const emit = (step: ToolTraceStep | { kind: "turn"; status: "start" | "ok" | "error" | "aborted"; label: string; detail?: string; ms?: number; inputTokens?: number; outputTokens?: number; finishReason?: string; model?: string }): void => {
    if (!trace || !runId) return;
    emitAgentTrace({ repositoryId: trace.repositoryId, runId, ...(trace.threadId ? { threadId: trace.threadId } : {}), scene: input.scene, ...step });
  };
  const prompt = trace?.prompt?.trim();
  emit({ kind: "turn", status: "start", label: prompt ? prompt.slice(0, 80) : "开始处理", ...(prompt ? { detail: prompt.slice(0, 500) } : {}), model: input.provider.modelVersion });
  const finish = (result: RunTurnResult): RunTurnResult => {
    const parts: string[] = [];
    if (result.asked) parts.push(`问：${result.asked.question.slice(0, 120)}`);
    if (result.rounds) parts.push(`${result.rounds} 轮工具`);
    if (result.fileReads.length) parts.push(`读 ${result.fileReads.length} 个文件`);
    if (result.codeSearches.length) parts.push(`检索 ${result.codeSearches.length} 次`);
    if (result.skillReads.length) parts.push(`技能 ${result.skillReads.length} 份`);
    if (result.mcpCalls.length) parts.push(`外部 ${result.mcpCalls.length} 次`);
    if (result.usage) parts.push(`输入 ${result.usage.inputTokens} / 输出 ${result.usage.outputTokens}`);
    if (result.asked) {
      emit({ kind: "tool", status: "ok", stepId: result.asked.toolCallId, tool: "ask_user", label: "向你提问", round: result.rounds, detail: result.asked.question.slice(0, 200) });
    }
    emit({
      kind: "turn",
      status: result.stoppedBy ? "aborted" : "ok",
      label: result.asked ? "等你回答" : result.stoppedBy ? "提前结束" : "回合完成",
      ...(parts.length ? { detail: parts.join(" · ") } : {}),
      ms: Date.now() - startedAt,
      ...(result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } : {}),
      ...(result.completion.finishReason ? { finishReason: result.completion.finishReason } : {})
    });
    return result;
  };
  try {
    if (input.repositoryPath) {
      const result = await completeWithReadTool({
        provider: input.provider,
        scope: input.scope,
        repoPath: input.repositoryPath,
        system: input.system,
        user: input.user,
        maxTokens: input.maxTokens,
        temperature: input.temperature,
        scene: input.scene,
        ...(input.search ? { search: input.search } : {}),
        ...(input.diagram ? { diagram: input.diagram } : {}),
        ...(input.facts ? { facts: input.facts } : {}),
        ...(input.skills ? { skills: input.skills } : {}),
        ...(input.ask ? { ask: input.ask } : {}),
        ...(input.external ? { external: input.external } : {}),
        ...(input.budgetGuard ? { budgetGuard: input.budgetGuard } : {}),
        ...(input.interruptAtLimit ? { interruptAtLimit: true } : {}),
        ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        ...(input.onModelCall ? { onModelCall: input.onModelCall } : {}),
        onTrace: emit,
        ...(input.signal ? { signal: input.signal } : {})
      });
      return finish({
        completion: result.completion,
        ...(result.usage ? { usage: result.usage } : {}),
        rounds: result.rounds,
        fileReads: result.fileReads,
        codeSearches: result.codeSearches,
        mcpCalls: result.mcpCalls,
        skillReads: result.skillReads,
        ...(result.modelMs === undefined ? {} : { modelMs: result.modelMs }),
        ...(result.resumedFromRound === undefined ? {} : { resumedFromRound: result.resumedFromRound }),
        ...(result.stoppedBy === undefined ? {} : { stoppedBy: result.stoppedBy }),
        ...(result.asked === undefined ? {} : { asked: result.asked }),
        ...(result.askRefused === undefined ? {} : { askRefused: result.askRefused }),
        ...(result.interrupted === undefined ? {} : { interrupted: result.interrupted }),
        ...(result.askClaimed === undefined ? {} : { askClaimed: result.askClaimed })
      });
    }
    input.onProgress?.({ type: "thinking" });
    const stepId = "m1";
    emit({ kind: "model", status: "start", stepId, label: "模型思考中", round: 1, model: input.provider.modelVersion });
    const modelStartedAt = Date.now();
    let completion: LlmCompletion;
    try {
      completion = await input.provider.complete({ system: input.system, user: input.user, maxTokens: input.maxTokens, temperature: input.temperature, scene: input.scene, ...(input.signal ? { signal: input.signal } : {}) });
    } catch (error) {
      const ms = Date.now() - modelStartedAt;
      input.onModelCall?.({ scene: input.scene, stepId, round: 1, ms, outcome: input.signal?.aborted || isLlmAborted(error) ? "aborted" : "error" });
      emit({ kind: "model", status: "error", stepId, label: "模型调用失败", round: 1, model: input.provider.modelVersion, ms, ...(error instanceof Error ? { detail: error.message } : {}) });
      throw error;
    }
    const modelMs = Date.now() - modelStartedAt;
    input.onModelCall?.({
      scene: input.scene, stepId, round: 1, ms: modelMs, outcome: "ok",
      ...(completion.finishReason ? { finishReason: completion.finishReason } : {}),
      ...(completion.usage ? { inputTokens: completion.usage.inputTokens, outputTokens: completion.usage.outputTokens } : {})
    });
    emit({ kind: "model", status: "ok", stepId, label: "模型回复", round: 1, model: input.provider.modelVersion, ms: modelMs, ...(completion.text ? { reply: completion.text } : {}), ...(completion.usage ? { inputTokens: completion.usage.inputTokens, outputTokens: completion.usage.outputTokens } : {}), ...(completion.finishReason ? { finishReason: completion.finishReason } : {}) });
    return finish({ completion, ...(completion.usage ? { usage: completion.usage } : {}), rounds: 0, fileReads: [], codeSearches: [], mcpCalls: [], skillReads: [], modelMs });
  } catch (error) {
    emit({ kind: "turn", status: input.signal?.aborted ? "aborted" : "error", label: input.signal?.aborted ? "已停止" : "回合失败", detail: error instanceof Error ? error.message : "未知错误", ms: Date.now() - startedAt });
    throw error;
  }
}

export async function respondWithProvider(session: TutorSession, scope: ScopeRef, learnerContent: string, provider: LlmProvider, faded?: FadedState, repositoryPath?: string, options: RespondOptions = {}): Promise<TutorReply> {
  const policy = policyFor(session.settings);
  /** 上下文里放了哪几段仓内源码。 */
  const egress: EgressCollector = [];
  const conversationAudit = { foldedMessages: 0, recalledMessages: 0 };
  const context = assembleContext({
    scope,
    policy,
    history: session.messages,
    query: learnerContent,
    conversationAudit,
    ...(repositoryPath ? { repositoryPath, egress } : {}),
    ...(options.index ? { index: options.index } : {}),
    ...(options.analysis ? { analysis: options.analysis } : {})
  });
  const readToolAvailable = Boolean(repositoryPath);
  const searchToolAvailable = readToolAvailable && Boolean(options.search);
  const system = teachingSystemPrompt({ policy, faded, learnerSnapshot: options.learnerSnapshot, profile: options.profile, readToolAvailable, searchToolAvailable });
  // 技能清单贴在上下文尾部，不进系统提示词
  const skillsBrief = options.skills ? `\n\n${options.skills.brief}` : "";
  const user = `学习者本轮输入：${learnerContent}\n\n可审计代码上下文：\n${context}${skillsBrief}`;
  if (repositoryPath) recordEgress({ repositoryPath, scene: "teaching.turn", sessionId: session.id, sources: egress, sent: user });
  const outcome = await runTurn({
    scope: "teaching",
    provider,
    system,
    user,
    temperature: 0.2,
    scene: "teaching.turn",
    ...(repositoryPath ? { repositoryPath } : {}),
    ...(options.search ? { search: options.search } : {}),
    ...(options.facts ? { facts: options.facts } : {}),
    ...(options.skills ? { skills: options.skills } : {}),
    ...(options.external ? { external: options.external } : {}),
    ...(options.budgetGuard ? { budgetGuard: options.budgetGuard } : {}),
    ...(options.checkpoint ? { checkpoint: options.checkpoint } : {}),
    ...(options.trace ? { trace: options.trace } : {}),
    ...(options.onModelCall ? { onModelCall: options.onModelCall } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.onProgress ? { onProgress: (progress: ReadToolProgress): void => { options.onProgress?.(progressToStage(progress)); } } : {})
  });
  const content = flagTruncatedReply(outcome.completion.text, outcome.completion.finishReason === "length");
  const userMessage: TutorMessage = { id: id(), role: "user", content: learnerContent, createdAt: new Date().toISOString() };
  const assistant: TutorMessage = { id: id(), role: "assistant", content, createdAt: new Date().toISOString() };
  return {
    session: { ...session, messages: [...session.messages, userMessage, assistant] },
    assistant,
    provider: provider.modelVersion,
    conversation: conversationAudit,
    ...(outcome.resumedFromRound === undefined ? {} : { resumedFromRound: outcome.resumedFromRound }),
    ...(outcome.stoppedBy === undefined ? {} : { stoppedBy: outcome.stoppedBy }),
    ...(outcome.usage ? { usage: outcome.usage } : {}),
    ...(outcome.fileReads.length ? { fileReads: outcome.fileReads } : {}),
    ...(outcome.codeSearches.length ? { codeSearches: outcome.codeSearches } : {}),
    ...(outcome.mcpCalls.length ? { mcpCalls: outcome.mcpCalls } : {}),
    ...(outcome.skillReads.length ? { skillReads: outcome.skillReads } : {}),
    ...(outcome.modelMs === undefined ? {} : { modelMs: outcome.modelMs }),
    toolRounds: outcome.rounds
  };
}

/** 绑定目录时列出的文件上限：再多也只给清单，正文交给 query_facts 与 read_file。 */
const MAX_DIR_FILES = 40;

/** 架构全景工作区的一轮对话，带图结构写工具与现状快照。 */
export async function mapChat(input: { repoPath: string; analysis: RepositoryAnalysis; scopePaths?: string[]; path?: string; content: string; history?: ScopedChatTurn[]; provider: LlmProvider; search?: SearchCorpus; threadId?: string; trace?: TurnTraceContext; onModelCall?: (call: ModelCallRecord) => void; onProgress?: (progress: MapChatProgress) => void; signal?: AbortSignal; profile?: string; /** 图结构改动通道；给了工具就必须给 `inventory` 现状。 */ diagram?: SetDiagramToolContext; /** 静态产物的只读查询通道。 */ facts?: FactsToolContext; /** 技能清单与正文取用通道。 */ skills?: SkillsToolContext; /** 提问通道；`resume` 表示本句是回答上一回合的提问。 */ ask?: { facets: AskFacet[]; resume?: AskResume }; /** 外部 MCP 工具面。 */ external?: ExternalToolContext; /** 回合检查点通道。 */ checkpoint?: TurnCheckpointChannel; /** 每轮工具调用前的预算检查。 */ budgetGuard?: () => string | undefined }): Promise<ScopedChatResult> {
  const { analysis, path, provider } = input;
  const sections: string[] = [];
  const egress: EgressCollector = [];
  const panorama = structurePanorama(analysis);
  if (panorama) sections.push(panorama);
  // 画布上送的文件清单只作选中范围提示
  const scope = input.scopePaths?.length ? scopeSection(analysis, input.search, input.scopePaths) : "";
  if (scope) sections.push(scope);
  // 画布现场快照：set_diagram 需要图元 id
  if (input.diagram?.inventory) sections.push(input.diagram.inventory);
  if (input.facts?.inventory) sections.push(input.facts.inventory);
  // 绑定目标可能是文件，也可能是目录（架构全景左栏可以选目录）
  const analyzed = new Set(Object.keys(analysis.graph.imports));
  for (const symbol of analysis.graph.symbols) analyzed.add(symbol.path);
  const dirPrefix = path ? `${path.replace(/\/+$/, "")}/` : "";
  const dirFiles = dirPrefix ? [...analyzed].filter((file) => file.startsWith(dirPrefix)).sort() : [];
  const boundDir = dirFiles.length ? path! : undefined;
  const target = boundDir ? undefined : path;
  if (target) {
    const { importsOut, importedBy, outTwo, inTwo } = graphNeighborhood(analysis, target);
    if (importsOut.length || importedBy.length || outTwo.length || inTwo.length) {
      sections.push(`依赖关系（${target}，含二度邻接）：\n它 import：${joinList(importsOut)}\n被这些文件 import：${joinList(importedBy)}\n二度下游（它 import 的文件再 import）：${joinList(outTwo)}\n二度上游（import 它的文件再被 import）：${joinList(inTwo)}`);
    }
    const calls = callNeighborhoodSection(analysis, target);
    if (calls) sections.push(calls);
  }
  if (boundDir) {
    // 目录不做摘录（读目录没有内容）：给文件清单，职责描述由模型经 query_facts 核
    const listed = dirFiles.slice(0, MAX_DIR_FILES);
    sections.push(`绑定目录 ${boundDir}（该目录下 ${dirFiles.length} 个已分析文件）：\n${listed.join("\n")}${dirFiles.length > MAX_DIR_FILES ? `\n…其余 ${dirFiles.length - MAX_DIR_FILES} 个未列出` : ""}`);
  } else if (path) {
    const bound = excerptForAnchor(input.repoPath, { path, line: 1, label: "绑定文件" }, true, egress);
    if (bound) sections.push(bound);
  }
  const context = clip(sections.filter(Boolean).join("\n\n") || "（暂无可用的代码上下文）", mapContextCap());
  // 技能清单贴在上下文尾部，不进系统提示词
  const skillsBrief = input.skills ? `\n\n${input.skills.brief}` : "";
  const system = overviewSystemPrompt({ searchAvailable: Boolean(input.search), profile: input.profile });
  // 已占用字符数 = 系统提示词 + 代码上下文 + 技能清单。
  const conversation = conversationBlock(input.history, input.content, system.length + context.length + skillsBrief.length);
  const userMessage = `代码上下文：\n${context}${skillsBrief}\n\n${conversation.text}学习者的问题：${input.content}`;

  recordEgress({ repositoryPath: input.repoPath, scene: "map.chat", sessionId: input.threadId, sources: egress, sent: userMessage });
  const result = await runTurn({
    scope: "map",
    provider,
    system,
    user: userMessage,
    temperature: 0.3,
    scene: "map.chat",
    repositoryPath: input.repoPath,
    ...(input.search ? { search: input.search } : {}),
    ...(input.diagram ? { diagram: input.diagram } : {}),
    ...(input.facts ? { facts: input.facts } : {}),
    ...(input.skills ? { skills: input.skills } : {}),
    ...(input.ask ? { ask: input.ask } : {}),
    ...(input.external ? { external: input.external } : {}),
    ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}),
    ...(input.budgetGuard ? { budgetGuard: input.budgetGuard } : {}),
    ...(input.trace ? { trace: input.trace } : {}),
    ...(input.onModelCall ? { onModelCall: input.onModelCall } : {}),
    interruptAtLimit: true,
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
    ...(input.signal ? { signal: input.signal } : {})
  });
  const reply = flagTruncatedReply(result.completion.text, result.completion.finishReason === "length") || "（模型未返回内容，请重试。）";
  return {
    reply,
    provider: provider.modelVersion,
    usage: result.usage,
    toolRounds: result.rounds,
    ...(result.fileReads.length ? { fileReads: result.fileReads } : {}),
    ...(result.codeSearches.length ? { codeSearches: result.codeSearches } : {}),
    ...(result.mcpCalls.length ? { mcpCalls: result.mcpCalls } : {}),
    ...(result.skillReads.length ? { skillReads: result.skillReads } : {}),
    ...(result.modelMs === undefined ? {} : { modelMs: result.modelMs }),
    ...(result.resumedFromRound === undefined ? {} : { resumedFromRound: result.resumedFromRound }),
    ...(result.stoppedBy === undefined ? {} : { stoppedBy: result.stoppedBy }),
    ...(result.asked === undefined ? {} : { asked: result.asked }),
    ...(result.askRefused === undefined ? {} : { askRefused: result.askRefused }),
    ...(result.interrupted === undefined ? {} : { interrupted: result.interrupted }),
    ...(result.askClaimed === undefined ? {} : { askClaimed: result.askClaimed }),
    conversation: { foldedMessages: conversation.foldedMessages, recalledMessages: conversation.recalledMessages }
  };
}

export async function practiceChat(input: { repoPath: string; exercise: Exercise; content: string; history?: ScopedChatTurn[]; provider: LlmProvider; threadId?: string; trace?: TurnTraceContext; onModelCall?: (call: ModelCallRecord) => void; signal?: AbortSignal; skills?: SkillsToolContext; profile?: string; /** 本题已提交后由学习者手动开启：讲解模式。 */ explainMode?: boolean;   /** 过程事件回调。 */ onProgress?: (progress: MapChatProgress) => void }): Promise<ScopedChatResult> {
  const exercise = input.exercise;
  const sections: string[] = [`题型：${exercise.kind}\n题目：${exercise.title}\n${exercise.prompt}`];
  const egress: EgressCollector = [];
  if (exercise.options?.length) {
    sections.push(`选项：\n${exercise.options.map((option) => `- ${option.id}. ${option.label}${option.detail ? `（${option.detail}）` : ""}`).join("\n")}`);
  }
  excerptsWithinBudget(input.repoPath, exercise.anchors.slice(0, 3), false, egress).forEach((block) => sections.push(block));
  const context = clip(sections.filter(Boolean).join("\n\n"), practiceContextCap());
  const system = `${exerciseQaSystemPrompt({ profile: input.profile, explainMode: input.explainMode === true })}${input.skills ? `\n\n${input.skills.brief}` : ""}`;
  const conversation = conversationBlock(input.history, input.content, system.length + context.length);
  const user = `练习上下文：\n${context}\n\n${conversation.text}学习者的追问：${input.content}`;
  recordEgress({ repositoryPath: input.repoPath, scene: "practice.chat", sessionId: input.threadId, sources: egress, sent: user });
  const result = await runTurn({ scope: "practice", provider: input.provider, system, user, temperature: 0.3, scene: "practice.chat", repositoryPath: input.repoPath, ...(input.skills ? { skills: input.skills } : {}), ...(input.trace ? { trace: input.trace } : {}), ...(input.onModelCall ? { onModelCall: input.onModelCall } : {}), ...(input.onProgress ? { onProgress: input.onProgress } : {}), ...(input.signal ? { signal: input.signal } : {}) });
  return {
    reply: flagTruncatedReply(result.completion.text, result.completion.finishReason === "length"),
    provider: input.provider.name,
    usage: result.usage,
    toolRounds: result.rounds,
    ...(result.skillReads.length ? { skillReads: result.skillReads } : {}),
    ...(result.modelMs === undefined ? {} : { modelMs: result.modelMs }),
    conversation: { foldedMessages: conversation.foldedMessages, recalledMessages: conversation.recalledMessages }
  };
}
