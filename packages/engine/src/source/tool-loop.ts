import type { AgentScope } from "@codebase-tutor/contract";
import type { LlmCompletion, LlmCompletionInput, LlmMessage, LlmProvider, LlmToolCall, LlmUsage } from "../application/port/llm-provider.js";
import { LlmAbortedError, isLlmAborted } from "../application/port/llm-provider.js";
import { addUsage } from "../adapter/outbound/llm/usage.js";
import { contextWindowTokens } from "../adapter/outbound/llm/context-window.js";
import { hash } from "@codebase-tutor/platform";
import { maskSecrets } from "@codebase-tutor/domain";
import type { McpCallAudit } from "@codebase-tutor/domain";
import type { FileReadRecord } from "./read-file.js";
import type { CodeSearchRecord, SearchCorpus } from "./search-code.js";
import { askBody, type AskClaimAudit, type AskFacet, type AskResume, type AskUserAudit } from "./ask-user.js";
import { registryFor } from "./tools/registry.js";
import { exposeTools, toolIndexBrief } from "./tools/exposure.js";
import { catalogOf } from "./tools/catalog.js";
import { ToolInvoker } from "./tools/invoker.js";
import {
  toLlmTool,
  toolSchemaHash,
  type ExternalToolContext,
  type FactsToolContext,
  type ReadToolProgress,
  type SetDiagramToolContext,
  type SkillReadRecord,
  type SkillsToolContext,
  type ToolContext,
  type ToolDefinition,
  type ToolOutcome,
  type ToolTraceStep
} from "./tools/types.js";

/**
  工具循环：轮数与成功读取数用尽时回绝未应答的 tool_call，再走一轮无工具收尾；messages[0] 恒为首轮 user。
*/

export interface ReadToolLoopInput {
  provider: LlmProvider;
  /** 本轮工作区：只决定工具面过滤。 */
  scope: AgentScope;
  /** 仓库根：read_file 只在此范围内读取。 */
  repoPath?: string;
  system: string;
  user: string;
  /** 输出预算；省略即取 `DEFAULT_MAX_TOKENS`。 */
  maxTokens?: number;
  /** [DEV ONLY] 前 N 个工具轮强制 tool_choice=required；省略 = 产品现状。 */
  toolChoiceRequiredRounds?: number;
  /** 省略时用 provider 的默认采样温度。 */
  temperature?: number;
  /** 工具轮数上限；省略取 `DEFAULT_TOOL_ROUNDS`。 */
  maxRounds?: number;
  onProgress?: (progress: ReadToolProgress) => void;
  onTrace?: (step: ToolTraceStep) => void;
  /** 请求定稿（系统提示词加了工具索引、工具清单已定）后回调一次。 */
  onRequest?: (info: { system: string; tools: string[] }) => void;
  /** 每次模型调用结束（成功、失败、中止）回调一条，供审计线记录耗时。 */
  onModelCall?: (call: ModelCallRecord) => void;
  /** 每轮工具跑完后拼在最后一条工具结果末尾交给模型的进度条。 */
  budgetBrief?: (state: { round: number; maxRounds: number; filesRead: number; newFiles: number; newPaths: string[] }) => string | undefined;
  /** 场景标签，透传给每一轮 LLM 调用。 */
  scene?: string;
  /** 提供时开放 search_code 工具。 */
  search?: SearchCorpus;
  /** 外部中止信号，透传给每一轮 LLM 调用。 */
  signal?: AbortSignal;
  diagram?: SetDiagramToolContext;
  /** 静态产物的只读查询通道。 */
  facts?: FactsToolContext;
  skills?: SkillsToolContext;
  /** 回合内向用户提问的通道，一个回合最多一次。 */
  ask?: { facets: AskFacet[]; resume?: AskResume };
  external?: ExternalToolContext;
  /** 回合检查点通道；不传则不落检查点。 */
  checkpoint?: TurnCheckpointChannel;
  /** 每轮工具调用前的预算检查：返回停止原因，`undefined` 表示继续。 */
  budgetGuard?: () => string | undefined;
  /** 到上限时中断本轮并保留检查点。 */
  interruptAtLimit?: boolean;
}

/** 一次模型调用的耗时与结果摘要；写进 journal 供轨迹回放。 */
export interface ModelCallRecord {
  scene?: string;
  stepId: string;
  round: number;
  ms: number;
  outcome: "ok" | "error" | "aborted";
  finishReason?: string;
  toolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
}

/** 随异常带出的工具调用与用量记录。 */
export interface ToolLoopAudits {
  fileReads: FileReadRecord[];
  codeSearches: CodeSearchRecord[];
  skillReads: SkillReadRecord[];
  mcpCalls: McpCallAudit[];
  rounds: number;
  /** 抛出前已累计的 token 用量。 */
  usage?: LlmUsage;
  /** 供中止后的记账落对 scene。 */
  scene?: string;
}

const auditsKey = Symbol("codebaseTutor.toolLoopAudits");

export function toolLoopAuditsOf(error: unknown): ToolLoopAudits | undefined {
  return error && typeof error === "object" ? (error as Record<symbol, unknown>)[auditsKey] as ToolLoopAudits | undefined : undefined;
}

function attachToolLoopAudits(error: unknown, audits: ToolLoopAudits): void {
  if (!error || typeof error !== "object") return;
  (error as Record<symbol, unknown>)[auditsKey] = audits;
}

export interface ReadToolLoopResult {
  completion: LlmCompletion;
  usage?: LlmUsage;
  rounds: number;
  fileReads: FileReadRecord[];
  /** 本回合的 search_code 调用审计，不合并去重。 */
  codeSearches: CodeSearchRecord[];
  /** 取过的技能记录，未命中的也记。 */
  skillReads: SkillReadRecord[];
  /** 外部 MCP 工具的实际调用，一条一次，失败也记。 */
  mcpCalls: McpCallAudit[];
  /** 本回合从检查点续跑时的起始轮次。 */
  resumedFromRound?: number;
  /** 回合提前停止的原因，缺省表示正常答完。 */
  stoppedBy?: TurnStopReason;
  asked?: AskUserAudit;
  askRefused?: string;
  /** 回合被中断时的结论，无成品。 */
  interrupted?: TurnInterrupt;
  /** 对上一回合提问的认领结局。 */
  askClaimed?: AskClaimAudit;
  /** 最后一发模型调用的耗时（毫秒）；回合日志的 turn_text 靠它带回放轨迹。 */
  modelMs?: number;
}

export type TurnStopReason = "budget" | "rounds";

export interface TurnInterrupt {
  reason: "budget" | "rounds";
  detail: string;
}

/** 一个工具轮结束时的回合状态快照。 */
export interface TurnLoopState {
  messages: LlmMessage[];
  rounds: number;
  succeededReads: number;
  externalCalls: number;
  fileReads: FileReadRecord[];
  codeSearches: CodeSearchRecord[];
  skillReads: SkillReadRecord[];
  mcpCalls: McpCallAudit[];
}

/** 每个工具轮一份快照，同一线程续跑。 */
export interface TurnCheckpointChannel {
  /** 上一回合留下的状态；`inputHash` 不匹配时返回 `undefined`。 */
  restore: (inputHash: string) => { round: number; state: TurnLoopState } | undefined;
  /** 按挂起的调用 id 与 `promptHash` 认领提问状态；可省略。 */
  claimAsk?: (pendingToolCallId: string, promptHash: string) => { round: number; state: TurnLoopState } | undefined;
  save: (inputHash: string, state: TurnLoopState, stoppedReason?: string, ask?: { promptHash: string; pendingToolCallId: string }) => void;
  clear: () => void;
}

/** 兜底上限：真闸是每轮预算检查；读文件不设次数上限，只限单次窗口。 */
export const DEFAULT_TOOL_ROUNDS = 100;
const DEFAULT_EXTERNAL_CALLS = 100;
/** 估算占用到窗口的这个比例才折叠工具结果。 */
export const CONTEXT_FOLD_AT = 0.6;

/** 同参数调用的指纹：参数按键名排序，避免书写顺序不同被当成新调用。 */
function callKey(call: LlmToolCall): string {
  try {
    const parsed = JSON.parse(call.argumentsJson || "{}") as Record<string, unknown>;
    const pairs = Object.keys(parsed).sort().map((key) => `${key}=${JSON.stringify(parsed[key] ?? null)}`);
    return `${call.name}?${pairs.join("&")}`;
  } catch {
    return `${call.name}?${call.argumentsJson}`;
  }
}

function callsDetail(calls: LlmToolCall[]): string {
  const lines = calls.slice(0, 5).map((call) => {
    const args = maskSecrets(call.argumentsJson).text.replace(/\s+/g, " ").trim();
    return `${call.name} ${args.length > 160 ? `${args.slice(0, 160)}…` : args}`.trim();
  });
  return [`本轮调用 ${calls.length} 个工具`, ...lines, ...(calls.length > 5 ? [`…另有 ${calls.length - 5} 个`] : [])].join("\n");
}

export async function completeWithReadTool(input: ReadToolLoopInput): Promise<ReadToolLoopResult> {
  const { provider, maxTokens, temperature } = input;
  const maxRounds = input.maxRounds ?? DEFAULT_TOOL_ROUNDS;
  const messages: LlmMessage[] = [{ role: "user", content: input.user }];
  const fileReads: FileReadRecord[] = [];
  const codeSearches: CodeSearchRecord[] = [];
  const skillReads: SkillReadRecord[] = [];
  const mcpCalls: McpCallAudit[] = [];
  let rounds = 0;
  /** 本次请求内的工具轮数，与跨续跑累计的 rounds 分开计。 */
  let attemptRounds = 0;
  let succeededReads = 0;
  let externalCalls = 0;
  /** 同参数调用记到第几轮；再次出现就不再执行，只回一句「已查过」。 */
  const seenCalls = new Map<string, number>();
  let asked: AskUserAudit | undefined;
  let askRefused: string | undefined;
  let askClaimed: AskClaimAudit | undefined;
  let interrupted: TurnInterrupt | undefined;
  let usage: LlmUsage | undefined;
  const audits = (): ToolLoopAudits => ({ fileReads, codeSearches, skillReads, mcpCalls, rounds, usage, scene: input.scene });
  const snapshot = (): TurnLoopState => ({ messages, rounds, succeededReads, externalCalls, fileReads, codeSearches, skillReads, mcpCalls });

  const baseContext: ToolContext = {
    scope: input.scope,
    ...(input.repoPath ? { repoPath: input.repoPath } : {}),
    ...(input.search ? { search: input.search } : {}),
    ...(input.diagram ? { diagram: input.diagram } : {}),
    ...(input.facts ? { facts: input.facts } : {}),
    ...(input.skills ? { skills: input.skills } : {}),
    ...(input.ask ? { ask: input.ask } : {}),
    ...(input.external ? { external: input.external } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.onProgress ? { onProgress: input.onProgress } : {})
  };
  const registry = registryFor(baseContext);
  const exposure = exposeTools(registry, baseContext);
  const system = `${input.system}${toolIndexBrief(exposure)}`;
  const tools = exposure.always.map(toLlmTool);
  input.onRequest?.({ system, tools: tools.map((tool) => tool.name) });
  let context = baseContext;
  const catalog = catalogOf(exposure.onDemand, (name) => registry.find(name, context));
  context = { ...baseContext, catalog };
  const invoker = new ToolInvoker(registry, exposure);
  const schemaKey = hash(toolSchemaHash(registry.entries(baseContext).map((entry) => entry.definition)));
  const promptHash = hash(`${provider.modelVersion}:${system}:${schemaKey}`);
  const inputHash = hash(`${promptHash}:${input.user}`);

  const guard = (definition: ToolDefinition): string | undefined => {
    if (definition.cost === "external") {
      const cap = input.external?.maxCalls ?? DEFAULT_EXTERNAL_CALLS;
      if (externalCalls >= cap) return `外部工具一个回合最多打 ${cap} 次，额度已用完。请基于已拿到的外部内容回答，并说明哪些部分没核实。`;
    }
    return undefined;
  };
  const collect = (outcome: ToolOutcome, ms?: number): void => {
    // 带真实发生时刻，审计行可能整个流程结束才落盘
    const occurredAt = new Date().toISOString();
    const spend = ms === undefined ? {} : { ms };
    for (const read of outcome.audits?.fileReads ?? []) {
      fileReads.push({ ...read, occurredAt: read.occurredAt ?? occurredAt, ...(read.ms === undefined ? spend : {}) });
      if (!read.denied) succeededReads += 1;
    }
    for (const search of outcome.audits?.codeSearches ?? []) codeSearches.push({ ...search, occurredAt: search.occurredAt ?? occurredAt, ...(search.ms === undefined ? spend : {}) });
    for (const skill of outcome.audits?.skillReads ?? []) skillReads.push({ ...skill, occurredAt: skill.occurredAt ?? occurredAt, ...(skill.ms === undefined ? spend : {}) });
    for (const call of outcome.audits?.mcpCalls ?? []) {
      mcpCalls.push({ ...call, occurredAt: call.occurredAt ?? occurredAt });
      externalCalls += 1;
    }
  };

  let resumedFromRound: number | undefined;
  let stoppedBy: TurnStopReason | undefined;
  let completion: LlmCompletion;
  let modelCalls = 0;
  let lastModelMs: number | undefined;
  const askModel = async (args: LlmCompletionInput, label: string): Promise<LlmCompletion> => {
    const stepId = `m${++modelCalls}`;
    const round = rounds + 1;
    input.onTrace?.({ kind: "model", status: "start", stepId, label, round, model: provider.modelVersion });
    const startedAt = Date.now();
    try {
      // [DEV ONLY] 前 N 个带 tools 的轮强制 tool_choice=required，之后恢复 auto。
      const effectiveArgs: LlmCompletionInput = input.toolChoiceRequiredRounds && args.tools?.length && rounds < input.toolChoiceRequiredRounds
        ? { ...args, toolChoice: "required" }
        : args;
      const result = await provider.complete(effectiveArgs);
      const ms = Date.now() - startedAt;
      lastModelMs = ms;
      const calls = result.toolCalls ?? [];
      input.onModelCall?.({
        ...(input.scene ? { scene: input.scene } : {}),
        stepId, round, ms, outcome: "ok", toolCalls: calls.length,
        ...(result.finishReason ? { finishReason: result.finishReason } : {}),
        ...(result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } : {})
      });
      input.onTrace?.({
        kind: "model", status: "ok", stepId, label: result.text ? "模型回复" : calls.length ? "调用工具" : "模型回复", round, model: provider.modelVersion,
        ms,
        ...(result.text ? { reply: result.text } : {}),
        ...(calls.length ? { detail: callsDetail(calls) } : {}),
        ...(result.usage ? { inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens } : {}),
        ...(result.finishReason ? { finishReason: result.finishReason } : {})
      });
      return result;
    } catch (error) {
      const ms = Date.now() - startedAt;
      const aborted = isLlmAborted(error) || input.signal?.aborted === true;
      input.onModelCall?.({
        ...(input.scene ? { scene: input.scene } : {}),
        stepId, round, ms, outcome: aborted ? "aborted" : "error"
      });
      input.onTrace?.({ kind: "model", status: aborted ? "aborted" : "error", stepId, label: aborted ? "已停止" : "模型调用失败", round, model: provider.modelVersion, ms, ...(error instanceof Error ? { detail: error.message } : {}) });
      throw error;
    }
  };
  try {

    const claimed = input.ask?.resume ? input.checkpoint?.claimAsk?.(input.ask.resume.toolCallId, promptHash) : undefined;
    if (input.ask?.resume) askClaimed = { toolCallId: input.ask.resume.toolCallId, outcome: claimed ? "claimed" : "missed" };
    const restored = claimed ?? input.checkpoint?.restore(inputHash);
    if (restored) {
      messages.splice(0, messages.length, ...restored.state.messages);
      if (claimed && input.ask?.resume) messages.push({ role: "tool", toolCallId: input.ask.resume.toolCallId, content: input.ask.resume.answer });
      rounds = restored.state.rounds;
      succeededReads = restored.state.succeededReads;
      externalCalls = restored.state.externalCalls;
      fileReads.push(...restored.state.fileReads);
      codeSearches.push(...restored.state.codeSearches);
      skillReads.push(...restored.state.skillReads);
      mcpCalls.push(...restored.state.mcpCalls);
      resumedFromRound = restored.round;

      input.onProgress?.({ type: "thinking" });
      compactTurnContext(messages);
      completion = await askModel({ system, messages, tools, maxTokens, temperature, scene: input.scene, signal: input.signal }, "续跑");
    } else {
      input.onProgress?.({ type: "thinking" });
      completion = await askModel({ system, user: input.user, tools, maxTokens, temperature, scene: input.scene, signal: input.signal }, "模型思考中");
    }
  } catch (error) {
    attachToolLoopAudits(error, audits());
    throw error;
  }
  usage = completion.usage;
  try {
  while (completion.toolCalls?.length) {

    if (input.signal?.aborted) throw new LlmAbortedError();
    const budgetStop = input.budgetGuard?.();
    const roundsSpent = input.interruptAtLimit ? attemptRounds >= maxRounds : rounds >= maxRounds;

    if (input.interruptAtLimit && (budgetStop || roundsSpent)) {
      messages.push({ role: "assistant", content: completion.text, toolCalls: completion.toolCalls, reasoningContent: completion.reasoningContent });
      const detail = budgetStop ?? `这一次已连开 ${attemptRounds} 轮工具调用，还没到能答完的程度`;
      for (const call of completion.toolCalls) messages.push({ role: "tool", toolCallId: call.id, content: `这一轮在这里中断：${detail}。接着做就从这里继续，已读过的内容不必重读。` });
      interrupted = { reason: budgetStop ? "budget" : "rounds", detail };
      stoppedBy = budgetStop ? "budget" : "rounds";
      break;
    }
    if (budgetStop || roundsSpent) {
      messages.push({ role: "assistant", content: completion.text, toolCalls: completion.toolCalls, reasoningContent: completion.reasoningContent });

      const refusal = budgetStop
        ? `${budgetStop}请基于已读到的正文直接回答，缺什么就照实说缺什么。`
        : `本次对话的工具轮次已用完（${rounds} 轮）。请基于已读到的正文直接回答，缺什么就照实说缺什么。`;
      stoppedBy = budgetStop ? "budget" : "rounds";
      for (const call of completion.toolCalls) {
        messages.push({ role: "tool", toolCallId: call.id, content: refusal });
      }
      input.onProgress?.({ type: "thinking" });
      compactTurnContext(messages, { keepToolResults: true });
      completion = await askModel({ system, messages, maxTokens, temperature, scene: input.scene, signal: input.signal }, "到限收尾");
      usage = addUsage(usage, completion.usage);
      break;
    }
    rounds += 1;
    attemptRounds += 1;
    const filesBefore = new Set(fileReads.map((read) => read.path));
    messages.push({ role: "assistant", content: completion.text, toolCalls: completion.toolCalls, reasoningContent: completion.reasoningContent });
    for (const call of completion.toolCalls) {
      const key = callKey(call);
      const earlier = seenCalls.get(key);
      if (earlier !== undefined) {
        // 无进展信号：同参数再调一次不会带来新信息，回一句让它换参数或换工具，不消耗额度。
        messages.push({
          role: "tool",
          toolCallId: call.id,
          content: `第 ${earlier} 轮已经用同样参数调过 ${call.name}，结果在更早的对话里，这里不再重复执行。要新信息就换参数或换工具；结构类问题用 query_facts。`
        });
        input.onTrace?.({ kind: "tool", status: "ok", stepId: `r${rounds}-${call.id}`, tool: call.name, label: "重复调用已跳过", round: rounds, detail: key });
        continue;
      }
      seenCalls.set(key, rounds);
      const invokeStartedAt = Date.now();
      const { outcome } = await invoker.invoke(call, context, { round: rounds, ...(input.onTrace ? { onTrace: input.onTrace } : {}) }, guard);
      collect(outcome, Date.now() - invokeStartedAt);
      if (outcome.askRefused) askRefused = outcome.askRefused;
      if (outcome.stop?.reason === "await_user") {
        asked = { ...outcome.stop.asked, toolCallId: call.id };
        const answered = new Set(messages.filter((message) => message.role === "tool").map((message) => message.toolCallId));
        for (const sibling of completion.toolCalls) {
          if (sibling.id !== call.id && !answered.has(sibling.id)) messages.push({ role: "tool", toolCallId: sibling.id, content: "本轮改为先向用户问一句，这一条没有执行。" });
        }
        break;
      }
      messages.push({ role: "tool", toolCallId: call.id, content: outcome.text });
    }
    if (asked) break;
    const newPaths = [...new Set(fileReads.filter((read) => !filesBefore.has(read.path)).map((read) => read.path))];
    const brief = input.budgetBrief?.({
      round: rounds,
      maxRounds,
      filesRead: new Set(fileReads.map((read) => read.path)).size,
      newFiles: newPaths.length,
      newPaths
    });
    if (brief) {
      const last = messages[messages.length - 1];
      if (last?.role === "tool") messages[messages.length - 1] = { ...last, content: `${last.content}\n\n${brief}` };
    }
    input.checkpoint?.save(inputHash, snapshot());
    input.onProgress?.({ type: "thinking" });
    compactTurnContext(messages);
    completion = await askModel({ system, messages, tools, maxTokens, temperature, scene: input.scene, signal: input.signal }, "模型思考中");
    usage = addUsage(usage, completion.usage);
  }
  if (asked) {
    input.checkpoint?.save(inputHash, snapshot(), "await_user", { promptHash, pendingToolCallId: asked.toolCallId });
  } else if (interrupted) {
    input.checkpoint?.save(inputHash, snapshot(), "interrupted");
  } else {
    input.checkpoint?.clear();
  }
  if (asked) completion = { ...completion, text: askBody(asked) };
  return { completion, usage, rounds, fileReads, codeSearches, skillReads, mcpCalls, ...(lastModelMs === undefined ? {} : { modelMs: lastModelMs }), ...(resumedFromRound === undefined ? {} : { resumedFromRound }), ...(stoppedBy === undefined ? {} : { stoppedBy }), ...(asked === undefined ? {} : { asked }), ...(askRefused === undefined ? {} : { askRefused }), ...(interrupted === undefined ? {} : { interrupted }), ...(askClaimed === undefined ? {} : { askClaimed }) };
  } catch (error) {
    attachToolLoopAudits(error, audits());
    if (isLlmAborted(error)) {
      input.checkpoint?.clear();
    } else {
      input.checkpoint?.save(inputHash, snapshot(), "error");
    }
    throw error;
  }
}

export function withSkillsBrief(system: string, skills?: SkillsToolContext): string {
  return skills ? `${system}\n\n${skills.brief}` : system;
}

/** 工具结果完整保留的最近轮数；窗口再紧也留最近的轮，避免模型刚看的就没了。 */
export const TOOL_CONTEXT_KEEP_ROUNDS = 2;
/** 短于这个字符数的结果不值得折叠。 */
const FOLD_MIN_CHARS = 200;

/** 估算当前对话占用：CJK 按字计，其余按 4 字符 1 token 计。粗到够用来判折叠时机。 */
export function estimateTokens(messages: LlmMessage[]): number {
  let cjk = 0;
  let other = 0;
  for (const message of messages) {
    for (const char of `${message.content}${message.reasoningContent ?? ""}`) {
      if (char >= "\u4e00" && char <= "\u9fff") cjk += 1;
      else other += 1;
    }
  }
  return cjk + Math.ceil(other / 4);
}

/** 折叠一条工具结果：留下「读过哪份、多少行」这个事实，不留正文，也不诱导重读。 */
function foldedContent(content: string): string {
  const head = (content.split("\n")[0] ?? "").slice(0, 120);
  const lines = content.split("\n").filter((line) => line.trim()).length;
  return `${head}\n…（这条结果共 ${lines} 行，已折叠以省窗口：文件读过、结论在对话里，不要用同样的参数再调一次；要结构细节用 query_facts。）`;
}

/**
 * 就地压缩，只改正文与 reasoning，不删消息。
 * reasoning 一律丢（下一轮用不上）；正文折叠看窗口占用，`keepToolResults` 时不折正文。
 */
export function compactTurnContext(messages: LlmMessage[], options: { keepToolResults?: boolean; keepRounds?: number; window?: number } = {}): boolean {
  const window = options.window ?? contextWindowTokens();
  const foldBodies = !options.keepToolResults && estimateTokens(messages) >= window * CONTEXT_FOLD_AT;
  const keepRounds = Math.max(1, options.keepRounds ?? TOOL_CONTEXT_KEEP_ROUNDS);
  const roundStarts: number[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    if (messages[index].role === "assistant" && messages[index].toolCalls?.length) roundStarts.push(index);
  }
  const newestRound = roundStarts.length ? roundStarts[roundStarts.length - 1] : undefined;
  const foldBoundary = roundStarts.length ? roundStarts[Math.max(0, roundStarts.length - keepRounds)] : 0;
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role === "assistant" && index !== newestRound) message.reasoningContent = undefined;
    if (!foldBodies || index >= foldBoundary) continue;
    if (message.role === "tool" && message.content.length > FOLD_MIN_CHARS) message.content = foldedContent(message.content);
  }
  return foldBodies;
}
