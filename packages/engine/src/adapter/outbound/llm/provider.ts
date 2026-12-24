import { proxyFetchFor } from "./proxy-fetch.js";
import { isThinkingEffortSupported } from "./thinking.js";
import type { LlmUsage, LlmToolCall, LlmMessage, LlmCompletionInput, ThinkingEffort, LlmCompletion, LlmProvider, TeachingProviderStatus } from "../../../application/port/llm-provider.js";
import { DEFAULT_MAX_TOKENS, LlmAbortedError, isLlmAborted } from "../../../application/port/llm-provider.js";
import { maskSecrets } from "@codebase-tutor/domain";
import { applyThinking } from "./thinking.js";
import { activeProfile } from "./profiles.js";

/** 出网前对 system、user、messages 过一遍密钥筛。 */
export function screenOutbound(input: LlmCompletionInput): LlmCompletionInput {
  const system = maskSecrets(input.system);
  const user = typeof input.user === "string" ? maskSecrets(input.user) : { text: input.user, masked: 0 };
  let messageMasked = 0;
  const messages = input.messages?.map((message) => {
    const content = typeof message.content === "string" ? maskSecrets(message.content) : undefined;
    const reasoning = typeof message.reasoningContent === "string" ? maskSecrets(message.reasoningContent) : undefined;
    const toolCalls = message.toolCalls?.map((call) => maskSecrets(call.argumentsJson));
    const hits = (content?.masked ?? 0) + (reasoning?.masked ?? 0) + (toolCalls?.reduce((sum, call) => sum + call.masked, 0) ?? 0);
    if (!hits) return message;
    messageMasked += hits;
    return {
      ...message,
      ...(content ? { content: content.text } : {}),
      ...(reasoning ? { reasoningContent: reasoning.text } : {}),
      ...(toolCalls ? { toolCalls: toolCalls.map((call, index) => (call.masked ? { ...message.toolCalls![index], argumentsJson: call.text } : message.toolCalls![index])) } : {})
    };
  });
  const masked = system.masked + user.masked + messageMasked;
  if (!masked) return input;
  return {
    ...input,
    system: system.text,
    ...(user.text !== input.user ? { user: user.text } : {}),
    ...(messages ? { messages } : {})
  };
}


/** 超时与外部中止共用一个 fetch signal。 */
interface LinkedFetchSignal {
  signal: AbortSignal;
  /** 必须调用以摘除监听器。 */
  dispose(): void;
}

function linkFetchSignal(timeoutMs: number, external?: AbortSignal): LinkedFetchSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const relay = (): void => controller.abort();
  if (external) {
    // 已置位的 signal 上加监听器不会回调
    if (external.aborted) controller.abort();
    else external.addEventListener("abort", relay, { once: true });
  }
  return { signal: controller.signal, dispose: () => { clearTimeout(timer); external?.removeEventListener("abort", relay); } };
}

/** 外部信号已置位时把 AbortError 换成 `LlmAbortedError`。 */
function attributeAbort(error: unknown, signal?: AbortSignal): unknown {
  if (error instanceof LlmAbortedError) return error;
  if (signal?.aborted && error instanceof Error && error.name === "AbortError") return new LlmAbortedError();
  return error;
}

/** 非 2xx 响应转为带 `httpStatus` 的错误。 */
async function httpFailure(response: Response, label: string): Promise<Error> {
  let reason = "";
  try {
    reason = maskSecrets(await response.text()).text.replace(/\s+/g, " ").trim().slice(0, 300);
  } catch {
  }
  const error = new Error(`${label}（HTTP ${String(response.status)}）${reason ? `：${reason}` : ""}`);
  Object.defineProperty(error, "httpStatus", { value: response.status, configurable: true });
  return error;
}


interface FetchProviderOptions {
  endpoint: string;
  apiKey?: string;
  model: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function tokenUsage(input: {
  prompt_tokens?: number; completion_tokens?: number; input_tokens?: number; output_tokens?: number;
  prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?: number;
  /** OpenAI 兼容端点把缓存命中放在嵌套字段里；DeepSeek 原生用上面那对小写字段。 */
  prompt_tokens_details?: { cached_tokens?: number };
}): LlmUsage | undefined {
  const inputTokens = input.prompt_tokens ?? input.input_tokens;
  const outputTokens = input.completion_tokens ?? input.output_tokens;
  if (typeof inputTokens !== "number" && typeof outputTokens !== "number") return undefined;
  // 两种端点各认一种写法
  const nestedHit = input.prompt_tokens_details?.cached_tokens;
  return {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    promptCacheHitTokens: typeof input.prompt_cache_hit_tokens === "number"
      ? input.prompt_cache_hit_tokens
      : nestedHit,
    promptCacheMissTokens: input.prompt_cache_miss_tokens
  };
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((item) => typeof item === "string" ? item : (item && typeof item === "object" && "text" in item ? String((item as { text?: unknown }).text ?? "") : "")).join("").trim();
  return "";
}

function toOpenAiMessage(message: LlmMessage): Record<string, unknown> {
  if (message.role === "tool") {
    return { role: "tool", tool_call_id: message.toolCallId ?? "", content: message.content };
  }
  const payload: Record<string, unknown> = { role: message.role, content: message.content };
  if (message.toolCalls?.length) {
    payload.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.argumentsJson }
    }));
  }
  // provider 要求 reasoning_content 逐轮原样回传
  if (message.reasoningContent) payload.reasoning_content = message.reasoningContent;
  return payload;
}

/** 思考预留 token：从单次输出上限中划出，不额外增加请求的 max_tokens。 */
export function reasoningHeadroomTokens(): number {
  const raw = process.env.TUTOR_LLM_REASONING_HEADROOM?.trim();
  // 空串按默认 6000，显式填 0 才是关闭
  const headroom = raw ? Number(raw) : 6_000;
  return Number.isFinite(headroom) && headroom > 0 ? Math.floor(headroom) : 0;
}

/** profile 手填的单次输出上限；没填或非法返回 undefined。 */
function profileOutputCap(): number | undefined {
  const raw = Number(activeProfile()?.maxOutputTokens ?? "");
  return Number.isInteger(raw) && raw > 0 ? raw : undefined;
}

/**
  单次输出硬顶（token，思考 + 正文合计）：优先取当前配置手填值；
  没填时按缺省硬顶 = 正文缺省预算 + 思考预留。占位符显示的就是这个值。
*/
export function outputCapTokens(headroom: number = reasoningHeadroomTokens()): number {
  return profileOutputCap() ?? DEFAULT_MAX_TOKENS + headroom;
}

interface OutputBudget {
  /** 实际发给端点的 max_tokens（正文 + 思考预留）。 */
  maxTokens: number;
  contentTokens: number;
  reasoningTokens: number;
  /** 是否顶到单次输出硬顶。 */
  atCap: boolean;
  cap: number;
  /** 硬顶来自配置手填还是缺省。 */
  explicitCap: boolean;
}

/** 实际输出上限为正文预算加思考预留，且不超过配置的单次输出上限。 */
function outputBudgetOf(contentRequested: number, cap: number, headroom: number, explicitCap: boolean): OutputBudget {
  // 至少给正文留 1 个 token：思考预留不能把硬顶吃空
  const reasoningTokens = Math.min(headroom, Math.max(0, cap - 1));
  const contentTokens = Math.max(1, Math.min(contentRequested, cap - reasoningTokens));
  const maxTokens = contentTokens + reasoningTokens;
  return { maxTokens, contentTokens, reasoningTokens, atCap: maxTokens >= cap, cap, explicitCap };
}

export class OpenAICompatibleProvider implements LlmProvider {
  readonly name = "OpenAI-compatible teaching model";
  readonly modelVersion: string;
  private readonly fetchImpl: typeof fetch;
  /** 思考预留：从单次输出硬顶里划给思考，不计入正文预算。 */
  private readonly reasoningHeadroom: number;
  /** 单次输出硬顶（思考 + 正文合计）。 */
  private readonly outputCap: number;
  /** 硬顶是否来自配置手填。 */
  private readonly explicitCap: boolean;

  constructor(private readonly options: FetchProviderOptions) {
    this.modelVersion = `openai:${options.model}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.reasoningHeadroom = reasoningHeadroomTokens();
    const own = profileOutputCap();
    this.explicitCap = own !== undefined;
    this.outputCap = own ?? DEFAULT_MAX_TOKENS + this.reasoningHeadroom;
  }

  async complete(input: LlmCompletionInput): Promise<LlmCompletion> {
    input = screenOutbound(input);
    const budget = outputBudgetOf(input.maxTokens ?? DEFAULT_MAX_TOKENS, this.outputCap, this.reasoningHeadroom, this.explicitCap);
    const attempt = await this.attemptOnce(input, budget.maxTokens);
    if (attempt.truncated) throw OpenAICompatibleProvider.truncatedError(budget);
    return attempt.completion;
  }

  private static truncatedError(budget: OutputBudget): Error {
    const head = `LLM 补全被 max_tokens=${String(budget.maxTokens)} 截断且正文为空：推理模型的思考 token 计入这个上限。`;
    if (budget.atCap) {
      if (budget.explicitCap) {
        return new Error(`${head}当前上限 ${String(budget.cap)} 已用满（配置里的「单次最大输出」），其中思考预留 ${String(budget.reasoningTokens)}、正文可用 ${String(budget.contentTokens)}；调大 TUTOR_LLM_REASONING_HEADROOM 不会增大上限，请调大配置里的「单次最大输出」，或改用非推理模型。`);
      }
      // 默认输出上限等于默认正文预算加思考预留；调整 headroom 只会增加思考预留，正文预算不变。
      return new Error(`${head}当前上限 ${String(budget.cap)} 已用满：缺省硬顶 = 正文缺省 ${String(DEFAULT_MAX_TOKENS)} + 思考预留 ${String(budget.reasoningTokens)}，正文可用 ${String(budget.contentTokens)}；调大 TUTOR_LLM_REASONING_HEADROOM 只增大思考份、不会扩大正文，请在模型配置里填「单次最大输出」，或改用非推理模型。`);
    }
    return new Error(`${head}当前余量 TUTOR_LLM_REASONING_HEADROOM=${String(budget.reasoningTokens)}——必要时调大它，或改用非推理模型。`);
  }

  /** 发送一次请求并解析；截断时返回 `truncated` 而不抛错。 */
  private async attemptOnce(input: LlmCompletionInput, budget: number): Promise<{ truncated: true } | { truncated: false; completion: LlmCompletion }> {
    const messages: Record<string, unknown>[] = [{ role: "system", content: input.system }];
    if (input.messages?.length) {
      messages.push(...input.messages.map(toOpenAiMessage));
    } else {
      messages.push({ role: "user", content: input.user });
    }
    const payload: Record<string, unknown> = {
      model: this.options.model,
      temperature: input.temperature ?? 0.2,
      max_tokens: budget,
      messages
    };
    // 不支持的思考档位由 applyThinking 抛错
    if (input.thinking) applyThinking(payload, this.options.model, input.thinking);
    if (input.tools?.length) {
      payload.tools = input.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
      payload.tool_choice = input.toolChoice ?? "auto";
    }
    const body = await this.requestJson(`${this.options.endpoint.replace(/\/$/, "")}/chat/completions`, payload, input.signal) as {
      choices?: { message?: { content?: unknown; reasoning_content?: unknown; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?: number };
    };
    const choice = body.choices?.[0];
    const text = contentText(choice?.message?.content);
    const toolCalls: LlmToolCall[] = (choice?.message?.tool_calls ?? []).flatMap((call) => {
      const name = call.function?.name;
      if (!name) return [];
      return [{ id: call.id ?? `call_${Math.random().toString(36).slice(2, 10)}`, name, argumentsJson: call.function?.arguments ?? "{}" }];
    });
    if (!text && !toolCalls.length) {
      if (choice?.finish_reason === "length") return { truncated: true };
      throw new Error("模型没有返回内容");
    }
    const reasoningRaw = choice?.message?.reasoning_content;
    return {
      truncated: false,
      completion: {
        text,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        reasoningContent: typeof reasoningRaw === "string" && reasoningRaw ? reasoningRaw : undefined,
        usage: body.usage ? tokenUsage(body.usage) : undefined,
        finishReason: choice?.finish_reason
      }
    };
  }

  /** 发送一次请求并取回 JSON；超时与外部中止覆盖到正文读完。 */
  private async requestJson(url: string, payload: unknown, signal?: AbortSignal): Promise<unknown> {
    const timeoutMs = this.options.timeoutMs ?? 12_000;
    const linked = linkFetchSignal(timeoutMs, signal);
    try {
      const response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}) },
        body: JSON.stringify(payload),
        signal: linked.signal
      });
      if (!response.ok) throw await httpFailure(response, "模型服务出错");
      return await response.json();
    } catch (error) {
      const attributed = attributeAbort(error, signal);
      // 外部中止优先于超时归因
      if (attributed instanceof LlmAbortedError) throw attributed;
      if (attributed instanceof Error && attributed.name === "AbortError") {
        throw new Error(`模型请求超时（${String(timeoutMs)}ms）：推理模型较慢时可以调大超时时长。`);
      }
      throw attributed;
    } finally {
      linked.dispose();
    }
  }
}

export class RetryLlmProvider implements LlmProvider {
  readonly name: string;
  readonly modelVersion: string;

  constructor(private readonly primary: LlmProvider, private readonly attempts = 2) {
    this.name = `${primary.name} with retry`;
    this.modelVersion = primary.modelVersion;
  }

  async complete(input: LlmCompletionInput): Promise<LlmCompletion> {
    let lastError: unknown;
    const attemptMs: number[] = [];
    for (let attempt = 0; attempt < Math.max(1, this.attempts); attempt += 1) {
      const started = Date.now();
      try {
        const completion = await this.primary.complete(input);
        attemptMs.push(Date.now() - started);
        return { ...completion, attempts: attempt + 1, attemptMs };
      } catch (error) {
        attemptMs.push(Date.now() - started);
        // 外部中止不进重试判定
        if (isLlmAborted(error, input.signal)) throw markAttempts(error instanceof LlmAbortedError ? error : new LlmAbortedError(), attempt + 1, attemptMs);
        if (isNonRetryable(error)) throw markAttempts(error, attempt + 1, attemptMs);
        lastError = markAttempts(error, attempt + 1, attemptMs);
        if (attempt + 1 < this.attempts) await new Promise((resolve) => setTimeout(resolve, 80 * (attempt + 1)));
      }
    }
    throw lastError instanceof Error ? lastError : markAttempts(new Error("LLM request failed"), attemptMs.length, attemptMs);
  }
}

function markAttempts(error: unknown, attempts: number, attemptMs: number[]): unknown {
  if (error instanceof Error) {
    Object.defineProperty(error, "attempts", { value: attempts, configurable: true });
    Object.defineProperty(error, "attemptMs", { value: attemptMs, configurable: true });
  }
  return error;
}

/** 确定性 4xx（除 408 / 429）不重试。 */
function isNonRetryable(error: unknown): boolean {
  const code = httpStatusOf(error);
  return code !== undefined && code >= 400 && code < 500 && code !== 408 && code !== 429;
}

/** 状态码优先取错误上的 `httpStatus`，再从错误消息解析。 */
function httpStatusOf(error: unknown): number | undefined {
  const attached = (error as { httpStatus?: unknown } | null | undefined)?.httpStatus;
  if (typeof attached === "number") return attached;
  const matched = /(?:LLM returned|HTTP) (\d{3})/.exec(error instanceof Error ? error.message : String(error));
  const code = Number(matched?.[1] ?? matched?.[2]);
  return Number.isFinite(code) && matched ? code : undefined;
}

/** 给包装内 provider 的每次调用附加思考档位；`"auto"` 原样透传。 */
export class ThinkingOverrideLlmProvider implements LlmProvider {
  readonly name: string;
  readonly modelVersion: string;
  constructor(private readonly inner: LlmProvider, private readonly effort: "auto" | ThinkingEffort) {
    this.name = effort === "auto" ? inner.name : `${inner.name} (thinking:${effort})`;
    this.modelVersion = inner.modelVersion;
  }

  async complete(input: LlmCompletionInput): Promise<LlmCompletion> {
    const requested = this.effort === "auto" ? input.thinking : (input.thinking ?? this.effort);
    // 轻任务强制 off，但强制思考模型不支持 off：不覆盖，按模型默认行为走
    const model = this.modelVersion.replace(/^[^:]+:/, "");
    if (requested === "off" && !isThinkingEffortSupported(model, "off")) {
      const { thinking: _ignored, ...rest } = input;
      return this.inner.complete(rest);
    }
    return this.inner.complete(requested ? { ...input, thinking: requested } : input);
  }
}

/** GUI 运行时可改的 LLM 配置覆盖：省略或空串 = 该字段未配置。 */
export interface LlmConfigOverrides {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  /** 单次请求超时（毫秒）；空串与非法值按未填处理。 */
  timeoutMs?: string;
}

const trimmed = (value?: string): string => value?.trim() ?? "";

export const TIMEOUT_MIN_MS = 1_000;
export const TIMEOUT_MAX_MS = 600_000;
const DEFAULT_TIMEOUT_MS = 12_000;

/** 单次请求超时：GUI 配置 → 默认值，再钳进 `[TIMEOUT_MIN_MS, TIMEOUT_MAX_MS]`。 */
export function resolveTimeoutMs(override: string | undefined): number {
  const picked = trimmed(override);
  const value = Number.isFinite(Number(picked)) && Number(picked) > 0 ? Number(picked) : DEFAULT_TIMEOUT_MS;
  return Math.min(TIMEOUT_MAX_MS, Math.max(TIMEOUT_MIN_MS, value));
}

/** LLM 配置：只认用户配置；地址留空时按协议给默认，模型留空即未配置。 */
export function resolveLlmConfig(overrides: LlmConfigOverrides = {}): ResolvedLlmConfig {
  const provider = trimmed(overrides.provider).toLowerCase();
  const baseUrl = trimmed(overrides.baseUrl);
  const apiKey = trimmed(overrides.apiKey);
  const model = trimmed(overrides.model);
  const timeoutMs = resolveTimeoutMs(overrides.timeoutMs);
  return { provider, model, baseUrl: baseUrl || "https://api.openai.com/v1", apiKey, timeoutMs };
}

export interface ResolvedLlmConfig {
  /** 空串 = 未配置。 */
  provider: string;
  model: string;
  baseUrl: string;
  apiKey?: string;
  timeoutMs: number;
}

function createProvider(config: ResolvedLlmConfig): LlmProvider | undefined {
  const { provider, model, baseUrl, apiKey, timeoutMs } = config;
  // 模型是必填项：留空即视为未配置，不发请求
  if (!model) return undefined;
  if (provider === "openai" || provider === "openai-compatible") {
    // openai 协议需要 key，兼容端点可以不填
    if (provider === "openai" && !apiKey) return undefined;
    return new RetryLlmProvider(new OpenAICompatibleProvider({ endpoint: baseUrl, apiKey, model, timeoutMs, fetchImpl: proxyFetchFor(baseUrl) }));
  }
  return undefined;
}

export function createLlmProvider(overrides?: LlmConfigOverrides): LlmProvider | undefined {
  const config = resolveLlmConfig(overrides);
  return config.provider ? createProvider(config) : undefined;
}

export function teachingProviderStatus(provider?: LlmProvider): TeachingProviderStatus {
  return provider
    ? { provider: provider.name, model: provider.modelVersion, mode: "remote" }
    : { provider: "local deterministic fallback", model: "local-heuristic-v1", mode: "local" };
}
