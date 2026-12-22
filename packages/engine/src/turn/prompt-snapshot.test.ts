import { describe, expect, it } from "vitest";

import { appendPromptJournal, contextInjectedPayload, renderPromptUser, requestHeaderPayload, type PromptSegment } from "./prompt-snapshot.js";

describe("prompt snapshot", () => {
  it("分段按空行拼回 user 文本，空段跳过", () => {
    expect(renderPromptUser([
      { source: "a", label: "甲", text: "第一段" },
      { source: "b", label: "乙", text: "" },
      { source: "c", label: "丙", text: "第二段" }
    ])).toBe("第一段\n\n第二段");
  });

  it("请求头与段载荷带字符数、哈希与截断标记", () => {
    const header = requestHeaderPayload({ scene: "teach", model: "m", system: "s".repeat(16_001), tools: ["read_file", "search_code"] });
    expect(header.system_chars).toBe(16_001);
    expect(String(header.system)).toHaveLength(16_001);
    expect(String(header.system).endsWith("…")).toBe(true);
    expect(header.system_truncated).toBe(true);
    expect(header.tools).toBe("read_file,search_code");

    const segment = contextInjectedPayload({ scene: "teach", index: 2, segment: { source: "excerpt", label: "源码摘录", text: "x".repeat(20_000) }, budget: 16_000 });
    expect(segment.chars).toBe(20_000);
    expect(String(segment.text)).toHaveLength(16_001);
    expect(segment.truncated).toBe(true);
  });

  it("appendPromptJournal 先写头部再按序写段；整轮 48000 额度用完的段留空并标截断", () => {
    const calls: { type: string; payload: Record<string, string | number | boolean | null>; sessionId?: string }[] = [];
    const audit = { append: (type: string, payload: Record<string, string | number | boolean | null>, sessionId?: string) => { calls.push({ type, payload, sessionId }); return {} as never; } };
    const segments: PromptSegment[] = [
      { source: "input", label: "输入", text: "a".repeat(30_000) },
      { source: "excerpt", label: "源码摘录", text: "b".repeat(30_000) },
      { source: "history", label: "对话历史", text: "c".repeat(10) }
    ];
    appendPromptJournal(audit as never, "s-1", { scene: "teach", model: "m", header: { system: "sys", tools: ["read_file"], segments } });
    expect(calls.map((call) => call.type)).toEqual(["request_header", "context_injected", "context_injected", "context_injected"]);
    expect(calls.every((call) => call.sessionId === "s-1")).toBe(true);
    expect(calls[1]!.payload).toMatchObject({ index: 0, source: "input", chars: 30_000, truncated: true });
    expect(String(calls[1]!.payload.text)).toHaveLength(16_001);
    expect(calls[2]!.payload).toMatchObject({ index: 1, chars: 30_000, truncated: true });
    expect(String(calls[2]!.payload.text)).toHaveLength(16_001);
    expect(calls[3]!.payload).toMatchObject({ index: 2, source: "history", chars: 10, text: "", truncated: true });
  });
});
