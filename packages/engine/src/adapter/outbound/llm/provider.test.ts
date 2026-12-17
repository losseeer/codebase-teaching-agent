import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLlmProvider, OpenAICompatibleProvider, outputCapTokens, RetryLlmProvider, resolveLlmConfig, screenOutbound, ThinkingOverrideLlmProvider } from "./provider.js";
import { DEFAULT_MAX_TOKENS, LlmAbortedError, type LlmProvider } from "../../../application/port/llm-provider.js";

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}

function chatBody(content: unknown, finishReason: string): unknown {
  return { choices: [{ message: { content }, finish_reason: finishReason }], usage: { prompt_tokens: 10, completion_tokens: 5 } };
}

const OPTIONS = { endpoint: "https://llm.example.com/v1", apiKey: "test-key", model: "test-model", timeoutMs: 5_000 };

const temporaryDirs: string[] = [];

/** 指定当前激活 profile 的「单次最大输出」；空串 = 不填。 */
function setProfileOutputCap(maxOutputTokens: string): void {
  const dir = mkdtempSync(join(tmpdir(), "llm-output-cap-"));
  temporaryDirs.push(dir);
  const file = join(dir, "llm-profiles.json");
  writeFileSync(file, JSON.stringify({
    activeId: "p1",
    profiles: [{ id: "p1", name: "测试", provider: "openai-compatible", model: "test-model", baseUrl: "", apiKey: "", inputUsdPerMillion: "", outputUsdPerMillion: "", cacheHitUsdPerMillion: "", contextWindow: "", maxOutputTokens }]
  }));
  process.env.TUTOR_LLM_PROFILES_FILE = file;
}

afterEach(() => {
  delete process.env.TUTOR_LLM_REASONING_HEADROOM;
  delete process.env.TUTOR_LLM_PROFILES_FILE;
  for (const dir of temporaryDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("OpenAICompatibleProvider", () => {
  it("出网前的总闸口：装配点漏筛的密钥在发送边被隐去，请求体里不留明文", async () => {
    let raw = "";
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      raw = String(init?.body);
      return jsonResponse(chatBody("ok", "stop"));
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    await provider.complete({
      system: "你是代码学习产品",
      messages: [{ role: "user", content: "const awsKey = \"AKIAIOSFODNN7EXAMPLE\";" }]
    });
    expect(raw).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(raw).toContain("已隐去");
  });

  it("screenOutbound：没命中密钥时原样返回同一个对象（缓存前缀不能因为过筛而逐次变）", () => {
    const clean = { system: "系统", user: "这一段没有任何密钥形态的串" };
    expect(screenOutbound(clean)).toBe(clean);
    const dirty = { system: "系统", user: "token = sk-abcdefghijklmnopqrstuvwxyz0123456789" };
    const screened = screenOutbound(dirty);
    expect(screened).not.toBe(dirty);
    expect(screened.user).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123456789");
    expect(screenOutbound(screened)).toBe(screened);
  });

  it("私钥块连正文一起隐去：只挡 BEGIN 标记行等于把密钥本身发出去", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\nAgMBAAECggEAR8UJ6YUkPz0wZ3tQ9Y4hY1mXc0kM2n7u\n-----END PRIVATE KEY-----";
    const screened = screenOutbound({ system: "s", user: `配置贴在这里：\n${pem}\n下一行正常文字` });
    expect(screened.user).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7");
    expect(screened.user).not.toContain("AgMBAAECggEAR8UJ6YUkPz0wZ3tQ9Y4hY1mXc0kM2n7u");
    expect(screened.user).toContain("下一行正常文字");
  });

  it("出网筛覆盖工具参数与 reasoning：模型复述的密钥回传时不能再原样发走", () => {
    const input = {
      system: "s",
      user: "u",
      messages: [{
        role: "assistant" as const,
        content: "看一下",
        reasoningContent: "key=sk-abcdefghijklmnopqrstuvwxyz0123456789",
        toolCalls: [{ id: "c1", name: "read_file", argumentsJson: "{\"path\":\"x\",\"note\":\"AKIAABCDEFGHIJKLMNOP\"}" }]
      }]
    };
    const screened = screenOutbound(input);
    const message = screened.messages?.[0];
    expect(message?.reasoningContent).not.toContain("sk-abcdefghijklmnopqrstuvwxyz0123456789");
    expect(message?.toolCalls?.[0].argumentsJson).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(screenOutbound(screened)).toBe(screened);
  });


  it("超时只认用户配置；越界钳进区间而不是照收", () => {
    expect(resolveLlmConfig({ timeoutMs: "180000" }).timeoutMs).toBe(180_000);
    expect(resolveLlmConfig({ timeoutMs: "" }).timeoutMs, "空串 = 没填，用默认").toBe(12_000);
    expect(resolveLlmConfig({ timeoutMs: "abc" }).timeoutMs, "脏串按没填").toBe(12_000);
    expect(resolveLlmConfig({ timeoutMs: "0" }).timeoutMs, "0ms 会把每一发请求判成超时，不给放行").toBe(12_000);
    expect(resolveLlmConfig({ timeoutMs: "999999" }).timeoutMs, "超过上限按上限").toBe(600_000);
    expect(resolveLlmConfig({ timeoutMs: "1" }).timeoutMs, "低于下限不给放行").toBe(1_000);
  });

  it("max_tokens 加上推理余量（默认 6000）", async () => {
    let captured: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(chatBody("ok", "stop"));
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    await provider.complete({ system: "s", user: "u", maxTokens: 12 });
    expect(captured?.max_tokens).toBe(12 + 6_000);
  });

  it("TUTOR_LLM_REASONING_HEADROOM=0 关闭余量", async () => {
    process.env.TUTOR_LLM_REASONING_HEADROOM = "0";
    let captured: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(chatBody("ok", "stop"));
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    await provider.complete({ system: "s", user: "u", maxTokens: 700 });
    expect(captured?.max_tokens).toBe(700);
  });

  it("finish=length 且 content 为空：单发即抛，报实际发出的 max_tokens", async () => {
    const sent: number[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      sent.push((JSON.parse(String((init as RequestInit).body)) as { max_tokens: number }).max_tokens);
      return jsonResponse(chatBody("", "length"));
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    await expect(provider.complete({ system: "s", user: "u", maxTokens: 300 }))
      .rejects.toThrow(/max_tokens=6300 截断.*TUTOR_LLM_REASONING_HEADROOM=6000/);
    expect(sent, "正文预算 300 + 思考预留 6000，只发一次").toEqual([6300]);
  });

  it("非 length 的空 content 保持通用错误", async () => {
    const fetchImpl = (async () => jsonResponse(chatBody("  ", "stop"))) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    await expect(provider.complete({ system: "s", user: "u" })).rejects.toThrow("模型没有返回内容");
  });

  it("请求中止时抛显式超时错误", async () => {
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const error = new Error("This operation was aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl, timeoutMs: 20 });
    await expect(provider.complete({ system: "s", user: "u" })).rejects.toThrow(/模型请求超时（20ms）/);
  });

  it("finish=length 但 content 非空时正常返回", async () => {
    const fetchImpl = (async () => jsonResponse(chatBody("部分内容", "length"))) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    const completion = await provider.complete({ system: "s", user: "u" });
    expect(completion.text).toBe("部分内容");
    expect(completion.finishReason).toBe("length");
  });

  it("tools 进入请求体；tool_calls 被解析且空 content 不报错", async () => {
    let captured: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        choices: [{ message: { content: "", tool_calls: [{ id: "call_1", function: { name: "read_file", arguments: "{\"path\":\"src/app.ts\"}" } }] }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 20, completion_tokens: 8 }
      });
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    const completion = await provider.complete({
      system: "s", user: "u", maxTokens: 700,
      tools: [{ name: "read_file", description: "读文件", parameters: { type: "object", properties: {} } }]
    });
    const tools = captured?.tools as { type: string; function: { name: string } }[];
    expect(tools?.[0]?.function?.name).toBe("read_file");
    expect(captured?.tool_choice).toBe("auto");
    expect(completion.toolCalls).toEqual([{ id: "call_1", name: "read_file", argumentsJson: "{\"path\":\"src/app.ts\"}" }]);
    expect(completion.finishReason).toBe("tool_calls");
  });

  it("工具循环历史映射：assistant toolCalls + reasoning_content 回传 + tool 结果", async () => {
    let captured: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(chatBody("最终回答", "stop"));
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    const completion = await provider.complete({
      system: "s",
      messages: [
        { role: "user", content: "问题" },
        { role: "assistant", content: "", reasoningContent: "思考链", toolCalls: [{ id: "call_9", name: "read_file", argumentsJson: "{}" }] },
        { role: "tool", toolCallId: "call_9", content: "文件内容" }
      ],
      tools: [{ name: "read_file", description: "d", parameters: {} }]
    });
    const messages = captured?.messages as Record<string, unknown>[];
    expect(messages[0]).toMatchObject({ role: "system", content: "s" });
    expect(messages[1]).toMatchObject({ role: "user", content: "问题" });
    expect(messages[2]).toMatchObject({ role: "assistant", reasoning_content: "思考链" });
    expect((messages[2].tool_calls as { id: string }[])[0]?.id).toBe("call_9");
    expect(messages[3]).toMatchObject({ role: "tool", tool_call_id: "call_9", content: "文件内容" });
    expect(completion.text).toBe("最终回答");
  });

  it("响应无 reasoning_content 时回传字段不出现（对真实 OpenAI 无多余字段）", async () => {
    let captured: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(chatBody("ok", "stop"));
    }) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    await provider.complete({
      system: "s",
      messages: [{ role: "assistant", content: "上轮", toolCalls: [{ id: "c1", name: "read_file", argumentsJson: "{}" }] }, { role: "tool", toolCallId: "c1", content: "r" }]
    });
    expect(JSON.stringify(captured)).not.toContain("reasoning_content");
  });

  it("外部 signal 挂到 fetch 的 signal 上，中止抛 LlmAbortedError 而不是超时文案", async () => {
    const controller = new AbortController();
    let handedSignal: AbortSignal | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      handedSignal = init?.signal ?? undefined;
      handedSignal?.addEventListener("abort", () => {
        const error = new Error("This operation was aborted");
        error.name = "AbortError";
        reject(error);
      });
    })) as typeof fetch;
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl, timeoutMs: 5_000 });
    const pending = provider.complete({ system: "s", user: "u", signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(LlmAbortedError);
    expect(handedSignal?.aborted).toBe(true);
  });
});

describe("createLlmProvider（单一配置）", () => {
  const ENV_KEYS = ["TUTOR_LLM_PROVIDER", "TUTOR_LLM_MODEL", "TUTOR_TEACHING_PROVIDER", "TUTOR_TEACHING_MODEL", "TUTOR_OPENAI_URL", "TUTOR_OPENAI_API_KEY", "OPENAI_API_KEY", "TUTOR_ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY", "TUTOR_OLLAMA_URL"];

  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    vi.unstubAllGlobals();
  });

  function captureStub(captured: { url: string; auth: string; model: string }): void {
    vi.stubGlobal("fetch", (async (url: unknown, init?: RequestInit) => {
      captured.url = String(url);
      captured.auth = String(new Headers(init?.headers).get("authorization") ?? "");
      captured.model = (JSON.parse(String(init?.body)) as { model: string }).model;
      return jsonResponse(chatBody("ok", "stop"));
    }) as typeof fetch);
  }

  it("环境变量不再是配置来源：没有用户配置就不建实例", () => {
    process.env.TUTOR_LLM_PROVIDER = "openai-compatible";
    process.env.TUTOR_LLM_MODEL = "env-model";
    process.env.TUTOR_OPENAI_URL = "https://llm.example.com/v1";
    process.env.OPENAI_API_KEY = "env-key";
    expect(createLlmProvider()).toBeUndefined();
  });

  it("provider 未配置时返回 undefined（调用方回落本地启发式，不静默造空模型实例）", () => {
    expect(createLlmProvider()).toBeUndefined();
  });

  it("GUI 覆盖模型生效；空白覆盖 = 未配置模型", () => {
    expect(createLlmProvider({ provider: "openai-compatible", model: "gui-model", baseUrl: "https://gui.example.com/v1" })?.modelVersion).toContain("gui-model");
    expect(createLlmProvider({ provider: "openai-compatible", model: "  " })).toBeUndefined();
  });

  it("GUI 覆盖服务商/端点/密钥：整条链路换掉，.env 的 provider 与 OPENAI_API_KEY 都不参与", async () => {
    process.env.TUTOR_LLM_PROVIDER = "ollama";
    process.env.OPENAI_API_KEY = "env-key";
    const captured = { url: "", auth: "", model: "" };
    captureStub(captured);
    const provider = createLlmProvider({ provider: "openai-compatible", baseUrl: "https://gui.example.com/v1", apiKey: "gui-key", model: "gui-model" });
    expect(provider?.name).toContain("OpenAI-compatible");
    await provider!.complete({ system: "s", user: "u" });
    expect(captured.url).toBe("https://gui.example.com/v1/chat/completions");
    expect(captured.auth).toBe("Bearer gui-key");
    expect(captured.model).toBe("gui-model");
  });

  it("覆盖项留空 = 未配置，不拼接任何环境变量", () => {
    expect(createLlmProvider({ provider: "openai-compatible", model: "" })).toBeUndefined();
    expect(createLlmProvider({ apiKey: "gui-key" }), "只有密钥不算配置").toBeUndefined();
  });

  it("官方 openai 缺密钥就不建实例；兼容端点允许无密钥", () => {
    for (const key of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "TUTOR_OPENAI_API_KEY"]) delete process.env[key];
    expect(createLlmProvider({ provider: "openai", model: "gpt-5" })).toBeUndefined();
    expect(createLlmProvider({ provider: "openai-compatible", model: "gpt-5", baseUrl: "https://x/v1" })).toBeDefined();
  });

});

describe("ThinkingOverrideLlmProvider + thinking 参数", () => {
  function captureProvider(): { fetchImpl: typeof fetch; body: () => Record<string, unknown> | undefined } {
    let captured: Record<string, unknown> | undefined;
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse(chatBody("ok", "stop"));
    }) as typeof fetch;
    return { fetchImpl, body: () => captured };
  }

  it("off → thinking disabled 且不带 reasoning_effort（DeepSeek V4 模型）", async () => {
    const { fetchImpl, body } = captureProvider();
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, model: "deepseek-v4-flash", fetchImpl });
    await provider.complete({ system: "s", user: "u", thinking: "off" });
    expect(body()?.thinking).toEqual({ type: "disabled" });
    expect(body()?.reasoning_effort).toBeUndefined();
  });

  it("high → thinking enabled + reasoning_effort=high（DeepSeek V4 模型）", async () => {
    const { fetchImpl, body } = captureProvider();
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, model: "deepseek-v4-flash", fetchImpl });
    await provider.complete({ system: "s", user: "u", thinking: "high" });
    expect(body()?.thinking).toEqual({ type: "enabled" });
    expect(body()?.reasoning_effort).toBe("high");
  });

  it("未指定 thinking → 不发任何思考字段（其他端点行为不变）", async () => {
    const { fetchImpl, body } = captureProvider();
    const provider = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl });
    await provider.complete({ system: "s", user: "u" });
    expect(body()?.thinking).toBeUndefined();
    expect(body()?.reasoning_effort).toBeUndefined();
  });

  it("包装器注入档位；auto 透传；调用点显式指定时不覆盖", async () => {
    const seen: Array<string | undefined> = [];
    const inner: LlmProvider = {
      name: "inner",
      modelVersion: "inner:model",
      async complete(input) {
        seen.push(input.thinking);
        return { text: "ok", finishReason: "stop" };
      }
    };
    await new ThinkingOverrideLlmProvider(inner, "high").complete({ system: "s", user: "u" });
    await new ThinkingOverrideLlmProvider(inner, "auto").complete({ system: "s", user: "u" });
    await new ThinkingOverrideLlmProvider(inner, "off").complete({ system: "s", user: "u", thinking: "low" });
    expect(seen).toEqual(["high", undefined, "low"]);
  });

  it("强制思考模型不支持 off 时不覆盖；light 任务不会因此整条失败", async () => {
    const seen: Array<string | undefined> = [];
    const inner: LlmProvider = {
      name: "inner", modelVersion: "openai:kimi-k2.7-code",
      async complete(input) { seen.push(input.thinking); return { text: "ok", finishReason: "stop" }; }
    };
    const wrapped = new ThinkingOverrideLlmProvider(inner, "off");
    await wrapped.complete({ system: "s", user: "u" });
    await wrapped.complete({ system: "s", user: "u", thinking: "low" });
    expect(seen).toEqual([undefined, "low"]);
  });


  it("DeepSeek usage 的 prompt_cache_hit_tokens 透传进 LlmUsage；无该字段的端点保持 undefined", async () => {
    const withCache = new OpenAICompatibleProvider({
      ...OPTIONS,
      fetchImpl: (async () => jsonResponse({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 64, prompt_cache_miss_tokens: 36 }
      })) as typeof fetch
    });
    const completion = await withCache.complete({ system: "s", user: "u" });
    expect(completion.usage).toMatchObject({ inputTokens: 100, outputTokens: 20, promptCacheHitTokens: 64, promptCacheMissTokens: 36 });

    const withoutCache = new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl: (async () => jsonResponse(chatBody("ok", "stop"))) as typeof fetch });
    const plain = await withoutCache.complete({ system: "s", user: "u" });
    expect(plain.usage?.promptCacheHitTokens).toBeUndefined();
    expect(plain.usage?.promptCacheMissTokens).toBeUndefined();
  });

  it("OpenAI 兼容端点的缓存命中在 prompt_tokens_details.cached_tokens，也要认", async () => {
    const provider = new OpenAICompatibleProvider({
      ...OPTIONS,
      fetchImpl: (async () => jsonResponse({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1200, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 1024 } }
      })) as typeof fetch
    });
    const completion = await provider.complete({ system: "s", user: "u" });
    expect(completion.usage).toMatchObject({ inputTokens: 1200, promptCacheHitTokens: 1024 });
  });
});

describe("RetryLlmProvider", () => {
  const INPUT = { system: "s", user: "u" };

  function scripted(behaviors: Array<() => Promise<never> | Promise<{ text: string; finishReason: string }>>): { provider: RetryLlmProvider; calls: () => number } {
    let count = 0;
    const provider = new RetryLlmProvider({
      name: "scripted",
      modelVersion: "scripted:model",
      async complete() {
        const behavior = behaviors[Math.min(count, behaviors.length - 1)];
        count += 1;
        return behavior();
      }
    }, 3);
    return { provider, calls: () => count };
  }

  it("确定性 4xx（除 408/429）不重试：立即抛出且只调一次", async () => {
    const { provider, calls } = scripted([() => Promise.reject(new Error("LLM returned 400"))]);
    await expect(provider.complete(INPUT)).rejects.toThrow("LLM returned 400");
    expect(calls()).toBe(1);
  });

  it("429 限速重试后成功", async () => {
    const { provider, calls } = scripted([
      () => Promise.reject(new Error("LLM returned 429")),
      () => Promise.resolve({ text: "ok", finishReason: "stop" })
    ]);
    const result = await provider.complete(INPUT);
    expect(result.text).toBe("ok");
    expect(calls()).toBe(2);
  });

  it("非 HTTP 状态的瞬态错误（网络/超时）仍按原策略重试", async () => {
    const { provider, calls } = scripted([
      () => Promise.reject(new Error("LLM request timeout")),
      () => Promise.reject(new Error("fetch failed")),
      () => Promise.resolve({ text: "late", finishReason: "stop" })
    ]);
    const result = await provider.complete(INPUT);
    expect(result.text).toBe("late");
    expect(calls()).toBe(3);
  });

  it("重试过的读数带得出来：attempts=2，attemptMs 一条一次（这就是超时率的真读数来源）", async () => {
    const { provider, calls } = scripted([
      () => Promise.reject(new Error("LLM 请求超时（60000ms）")),
      () => Promise.resolve({ text: "ok", finishReason: "stop" })
    ]);
    const result = await provider.complete(INPUT);
    expect(result.text).toBe("ok");
    expect(calls()).toBe(2);
    expect(result.attempts).toBe(2);
    expect(result.attemptMs).toHaveLength(2);
  });

  it("一次成的也要写 attempts=1：缺这个字段的是历史行，不能把「没记」读成 1", async () => {
    const { provider } = scripted([() => Promise.resolve({ text: "first try", finishReason: "stop" })]);
    const result = await provider.complete(INPUT);
    expect(result.attempts).toBe(1);
    expect(result.attemptMs).toHaveLength(1);
  });

  it("最终失败也带次数，且挂在错误上的这两个字段不可枚举（不改错误对象的对外形状）", async () => {
    const { provider, calls } = scripted([
      () => Promise.reject(new Error("LLM returned 500")),
      () => Promise.reject(new Error("LLM returned 503")),
      () => Promise.reject(new Error("LLM returned 503"))
    ]);
    const caught = await provider.complete(INPUT).catch((error: Error) => error);
    expect(calls()).toBe(3);
    expect(caught).toBeInstanceOf(Error);
    expect((caught as unknown as { attempts?: number }).attempts).toBe(3);
    expect(JSON.stringify({ e: caught })).toBe('{"e":{}}');
    expect(Object.keys(caught)).toEqual([]);
  });

  it("中止不重试：哨兵错误立即上抛，只调一次", async () => {
    const controller = new AbortController();
    let count = 0;
    const provider = new RetryLlmProvider({
      name: "scripted",
      modelVersion: "scripted:model",
      async complete() {
        count += 1;
        controller.abort();
        throw new LlmAbortedError();
      }
    }, 3);
    await expect(provider.complete({ ...INPUT, signal: controller.signal })).rejects.toBeInstanceOf(LlmAbortedError);
    expect(count).toBe(1);
  });

  it("裸 AbortError（响应体读取阶段被打断）也不重试，并归一成 LlmAbortedError", async () => {
    const controller = new AbortController();
    let count = 0;
    const provider = new RetryLlmProvider({
      name: "scripted",
      modelVersion: "scripted:model",
      async complete() {
        count += 1;
        controller.abort();
        const error = new Error("This operation was aborted");
        error.name = "AbortError";
        throw error;
      }
    }, 3);
    await expect(provider.complete({ ...INPUT, signal: controller.signal })).rejects.toBeInstanceOf(LlmAbortedError);
    expect(count).toBe(1);
  });
});

// Response 的 body 只能读一次，夹具按工厂函数逐次新建
describe("OpenAICompatibleProvider 的单次输出硬顶与思考预留", () => {
  function scripted(bodies: Array<() => Response>) {
    const sent: number[] = [];
    let call = 0;
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      const payload = JSON.parse(String((init as RequestInit).body)) as { max_tokens: number };
      sent.push(payload.max_tokens);
      const factory = bodies[Math.min(call, bodies.length - 1)];
      call += 1;
      return factory();
    }) as unknown as typeof fetch;
    return { fetchImpl, sent };
  }

  it("没填输出上限：缺省硬顶 = 正文缺省 8000 + 思考预留 6000", () => {
    process.env.TUTOR_LLM_REASONING_HEADROOM = "6000";
    expect(outputCapTokens()).toBe(DEFAULT_MAX_TOKENS + 6000);
    process.env.TUTOR_LLM_REASONING_HEADROOM = "0";
    expect(outputCapTokens()).toBe(DEFAULT_MAX_TOKENS);
  });

  it("配置了单次输出上限：上限是硬顶，思考从顶内预留，不再加在顶外", async () => {
    setProfileOutputCap("8000");
    process.env.TUTOR_LLM_REASONING_HEADROOM = "6000";
    const { fetchImpl, sent } = scripted([() => jsonResponse(chatBody("ok", "stop"))]);
    await new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl }).complete({ system: "s", user: "u", maxTokens: 8000 });
    // 正文预算被钳到 8000 - 6000 = 2000；请求恰好等于硬顶 8000，不会发出 14000
    expect(sent).toEqual([8000]);
  });

  it("截断且上限已用满：只发一发，直说调大思考余量不会增大上限", async () => {
    setProfileOutputCap("8000");
    process.env.TUTOR_LLM_REASONING_HEADROOM = "6000";
    const { fetchImpl, sent } = scripted([() => jsonResponse(chatBody("", "length"))]);
    await expect(new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl }).complete({ system: "s", user: "u", maxTokens: 8000 }))
      .rejects.toThrow(/max_tokens=8000 截断.*上限 8000 已用满.*正文可用 2000.*调大 TUTOR_LLM_REASONING_HEADROOM 不会增大上限.*单次最大输出/);
    expect(sent, "同样的 max_tokens 不再发第二发").toEqual([8000]);
  });

  it("上限高于需求时按需请求；截断提示调大思考余量", async () => {
    setProfileOutputCap("16000");
    process.env.TUTOR_LLM_REASONING_HEADROOM = "6000";
    const { fetchImpl, sent } = scripted([() => jsonResponse(chatBody("", "length"))]);
    await expect(new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl }).complete({ system: "s", user: "u", maxTokens: 700 }))
      .rejects.toThrow(/max_tokens=6700 截断.*TUTOR_LLM_REASONING_HEADROOM=6000/);
    expect(sent).toEqual([6700]);
  });

  it("思考预留大于输出上限：硬顶不动，至少给正文留 1 个 token", async () => {
    setProfileOutputCap("4000");
    process.env.TUTOR_LLM_REASONING_HEADROOM = "6000";
    const { fetchImpl, sent } = scripted([() => jsonResponse(chatBody("ok", "stop"))]);
    await new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl }).complete({ system: "s", user: "u", maxTokens: 8000 });
    expect(sent).toEqual([4000]);
  });

  it("思考预留关成 0：请求等于正文预算，不超过硬顶", async () => {
    setProfileOutputCap("5000");
    process.env.TUTOR_LLM_REASONING_HEADROOM = "0";
    const { fetchImpl, sent } = scripted([() => jsonResponse(chatBody("", "length"))]);
    await expect(new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl }).complete({ system: "s", user: "u", maxTokens: 8000 }))
      .rejects.toThrow(/max_tokens=5000 截断.*上限 5000 已用满/);
    expect(sent).toEqual([5000]);
  });

  it("缺省硬顶截断：说明调思考预留不扩大正文，并指向配置里的「单次最大输出」", async () => {
    process.env.TUTOR_LLM_REASONING_HEADROOM = "6000";
    const { fetchImpl, sent } = scripted([() => jsonResponse(chatBody("", "length"))]);
    await expect(new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl }).complete({ system: "s", user: "u", maxTokens: 8000 }))
      .rejects.toThrow(/max_tokens=14000 截断.*缺省硬顶 = 正文缺省 8000 \+ 思考预留 6000.*正文可用 8000.*只增大思考份、不会扩大正文.*单次最大输出/);
    expect(sent).toEqual([14000]);
  });

  it("没写预算用缺省正文预算，且余量关成 0 时按缺省硬顶请求一次", async () => {
    process.env.TUTOR_LLM_REASONING_HEADROOM = "0";
    const { fetchImpl, sent } = scripted([() => jsonResponse(chatBody("", "length"))]);
    await expect(new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl }).complete({ system: "s", user: "u" }))
      .rejects.toThrow(`max_tokens=${String(DEFAULT_MAX_TOKENS)}`);
    expect(sent).toEqual([DEFAULT_MAX_TOKENS]);
  });

  it("正文没被截断时行为一字不变：单发、不带升档痕迹", async () => {
    process.env.TUTOR_LLM_REASONING_HEADROOM = "6000";
    const { fetchImpl, sent } = scripted([() => jsonResponse(chatBody("正常正文", "stop"))]);
    const done = await new OpenAICompatibleProvider({ ...OPTIONS, fetchImpl }).complete({ system: "s", user: "u", maxTokens: 700 });
    expect(sent).toEqual([6700]);
    expect(done.text).toBe("正常正文");
  });
});
