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
});
