import { describe, expect, it } from "vitest";
import type { JournalEvent, JournalEventType } from "@codebase-tutor/domain";

import { buildTraceHistory } from "./trace-history.js";

const event = (id: string, type: JournalEventType, payload: Record<string, string | number | boolean | null>, traceId?: string): JournalEvent => ({
  id, type, payload,
  at: "2026-11-15T12:00:00.000Z", repositoryId: "repo_1", sessionId: "s-1",
  ...(traceId ? { traceId } : {})
});

describe("轨迹回放与消息删除", () => {
  it("被删消息对应的那一趟轨迹不再出现", () => {
    const turn = event("e-turn", "turn_text", { scene: "teach", question: "问", answer: "答" }, "trace-1");
    const deleted = event("e-del", "message_deleted", { thread_id: "s-1", message_ids: "m-1" });
    const removed = [{ sessionId: "s-1", content: "问" }];
    expect(buildTraceHistory([turn], "repo_1", 20).runs).toHaveLength(1);
    expect(buildTraceHistory([turn, deleted], "repo_1", 20, undefined, undefined, removed).runs).toHaveLength(0);
  });

  it("删除别趟的消息不影响这一趟", () => {
    const turn = event("e-turn", "turn_text", { scene: "teach", question: "问", answer: "答" }, "trace-1");
    const deleted = event("e-del", "message_deleted", { thread_id: "s-1", message_ids: "m-2", trace_event_id: "e-other" });
    expect(buildTraceHistory([turn, deleted], "repo_1", 20).runs).toHaveLength(1);
  });
});

describe("按已软删的提问正文排除轨迹", () => {
  it("同会话同正文的回合消失；别会话或别正文不受影响", () => {
    const turn = event("e-turn", "turn_text", { scene: "teach", question: "问", answer: "答" }, "trace-1");
    const other = event("e-other", "turn_text", { scene: "teach", question: "别的", answer: "答" }, "trace-2");
    const removed = [{ sessionId: "s-1", content: "问" }];
    const runs = buildTraceHistory([turn, other], "repo_1", 20, undefined, undefined, removed).runs;
    expect(runs).toHaveLength(1);
    expect(runs[0].runId).toBe("trace-2");
  });
});

describe("中断轮轨迹", () => {
  const aborted = (traceId: string): JournalEvent => event("a-" + traceId, "turn_aborted", { scene: "teach" }, traceId);
  it("有过删除事件就清掉全部「提前结束」", () => {
    const deleted = event("e-del", "message_deleted", { thread_id: "s-1", message_ids: "" });
    expect(buildTraceHistory([aborted("t1"), aborted("t2"), deleted], "repo_1", 20).runs).toEqual([]);
  });

  it("没删过消息时保留", () => {
    expect(buildTraceHistory([aborted("t1")], "repo_1", 20).runs).toHaveLength(1);
  });
});

describe("轨迹步的耗时（时间轴宽度）", () => {
  it("从 journal 读回工具与模型步的 ms", () => {
    const turn = event("e-turn", "turn_text", { scene: "teach", question: "问", answer: "答", ms: 2400 }, "trace-1");
    const read = event("e-read", "file_read", { path: "a.ts", lines: 10, truncated: false, denied: false, masked: 0, ms: 35, occurred_at: "2026-11-15T12:00:01.000Z" }, "trace-1");
    const [run] = buildTraceHistory([read, turn], "repo_1", 20).runs;
    const model = run!.steps.find((step) => step.kind === "model")!;
    const tool = run!.steps.find((step) => step.kind === "tool" && step.tool === "read_file")!;
    expect(model.ms).toBe(2400);
    expect(tool.ms).toBe(35);
  });

  it("每次模型调用各还原一条模型步，带各自耗时与读数", () => {
    const call1: JournalEvent = { ...event("e-m1", "model_call", { scene: "map_chat", step_id: "m1", round: 1, ms: 1200, outcome: "ok", finish_reason: "tool_calls", tool_calls: 1, input_tokens: 100, output_tokens: 10 }, "trace-1"), at: "2026-11-15T12:00:01.200Z" };
    const read = event("e-read", "file_read", { path: "a.ts", lines: 10, truncated: false, denied: false, masked: 0, ms: 35, occurred_at: "2026-11-15T12:00:02.000Z" }, "trace-1");
    const call2: JournalEvent = { ...event("e-m2", "model_call", { scene: "map_chat", step_id: "m2", round: 2, ms: 800, outcome: "ok", finish_reason: "stop", tool_calls: 0, input_tokens: 200, output_tokens: 20 }, "trace-1"), at: "2026-11-15T12:00:03.000Z" };
    const turn = event("e-turn", "turn_text", { scene: "map_chat", question: "问", answer: "答", ms: 800 }, "trace-1");
    const [run] = buildTraceHistory([turn, call1, read, call2], "repo_1", 20).runs;
    const models = run!.steps.filter((step) => step.kind === "model");
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({ stepId: "m1", status: "ok", label: "调用工具", detail: "本轮调用 1 个工具", ms: 1200, round: 1, finishReason: "tool_calls", inputTokens: 100, outputTokens: 10 });
    expect(models[0].reply).toBeUndefined();
    expect(models[1]).toMatchObject({ stepId: "m2", status: "ok", label: "模型回复", ms: 800, round: 2, finishReason: "stop", inputTokens: 200, outputTokens: 20, reply: "答" });
    expect(run!.steps.map((step) => `${step.kind}:${step.stepId ?? ""}`)).toEqual(["turn:journal-input", "model:m1", "tool:e-read", "model:m2"]);
  });

  it("旧数据缺耗时：回合步按首末事件补整轮跨度，旧轨迹不塌成一个点", () => {
    const start: JournalEvent = { ...event("e-egress", "code_egress", { scene: "teaching.turn", path: "a.ts", chars: 10 }, "trace-1"), at: "2026-11-15T12:00:00.000Z" };
    const read = event("e-read", "file_read", { path: "a.ts", occurred_at: "2026-11-15T12:00:02.000Z" }, "trace-1");
    const turn: JournalEvent = { ...event("e-turn", "turn_text", { scene: "teach", question: "问", answer: "答" }, "trace-1"), at: "2026-11-15T12:00:05.000Z" };
    const [run] = buildTraceHistory([start, read, turn], "repo_1", 20).runs;
    const turnStep = run!.steps.find((step) => step.kind === "turn")!;
    expect(turnStep.at).toBe("2026-11-15T12:00:05.000Z");
    expect(turnStep.ms).toBe(5000);
    expect(run!.startedAt).toBe("2026-11-15T12:00:00.000Z");
    expect(run!.endedAt).toBe("2026-11-15T12:00:05.000Z");
  });

  it("失败与中止的模型调用按 outcome 还原状态", () => {
    const failed = event("e-m1", "model_call", { scene: "teach", step_id: "m1", round: 1, ms: 500, outcome: "error" }, "trace-1");
    const aborted = event("e-m2", "model_call", { scene: "teach", step_id: "m2", round: 1, ms: 300, outcome: "aborted" }, "trace-1");
    const [run] = buildTraceHistory([failed, aborted], "repo_1", 20).runs;
    const models = run!.steps.filter((step) => step.kind === "model");
    expect(models.map((step) => [step.status, step.label, step.ms])).toEqual([["error", "模型调用失败", 500], ["aborted", "已停止", 300]]);
  });
});

describe("请求输入快照的回放", () => {
  it("request_header 与 context_injected 投影成 context 步，按记录顺序排在模型与工具之前", () => {
    const at = (second: number): string => `2026-11-15T12:00:${String(second).padStart(2, "0")}.000Z`;
    const turn = { ...event("e-turn", "turn_text", { scene: "teach", question: "问", answer: "答" }, "trace-1"), at: at(5) };
    const header = { ...event("e-head", "request_header", { scene: "teach", model: "m", system: "系统提示词", system_chars: 5, system_hash: "h", system_truncated: false, tools: "read_file", tools_hash: "t" }, "trace-1"), at: at(0) };
    const seg0 = { ...event("e-ctx0", "context_injected", { scene: "teach", index: 0, source: "input", label: "学习者输入", text: "问", chars: 1, hash: "a", truncated: false }, "trace-1"), at: at(0) };
    const seg1 = { ...event("e-ctx1", "context_injected", { scene: "teach", index: 1, source: "excerpt", label: "源码摘录", text: "x".repeat(10), chars: 10, hash: "b", truncated: true }, "trace-1"), at: at(0) };
    const read = event("e-read", "file_read", { path: "a.ts", lines: 10, truncated: false, denied: false, masked: 0, ms: 5, occurred_at: at(1) }, "trace-1");
    const [run] = buildTraceHistory([header, turn, seg0, seg1, read], "repo_1", 20).runs;
    const contexts = run!.steps.filter((step) => step.kind === "context");
    expect(contexts.map((step) => step.label)).toEqual(["系统提示词", "学习者输入", "源码摘录"]);
    expect(contexts.map((step) => step.source)).toEqual(["system", "input", "excerpt"]);
    expect(contexts[0]!.text).toBe("系统提示词");
    expect(contexts[2]!.truncated).toBe(true);
    const order = run!.steps.map((step) => `${step.kind}:${step.label}`);
    expect(order.indexOf("context:系统提示词")).toBeLessThan(order.indexOf("tool:读取 a.ts"));
    expect(order.indexOf("context:源码摘录")).toBeLessThan(order.indexOf("model:模型回复"));
  });
});
