import { describe, expect, it } from "vitest";
import { compareTraceSteps, formatTraceDuration, layoutTraceTimeline, type TimelineStep } from "./traceTimeline";

const at = (second: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const step = (patch: Partial<TimelineStep> & { kind: TimelineStep["kind"]; seq: number }): TimelineStep => ({
  status: "ok", at: at(10), ms: 1000, label: `step-${patch.seq}`, stepId: `s-${patch.seq}`, ...patch
});

describe("layoutTraceTimeline（顺序槽位流，对齐 DSH）", () => {
  it("按步起点 at - ms 排序排槽位，而不是按耗时算横向宽度", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "turn", seq: 1, at: at(10), ms: undefined }), // begin 10s
      step({ kind: "model", seq: 2, at: at(10), ms: 2000 }), // begin 8s
      step({ kind: "tool", seq: 3, at: at(12), ms: 2000 }) // begin 10s（同时刻排在输入之后）
    ]);
    expect(layout).not.toBeNull();
    expect(layout!.displayMs).toBe(4000);
    // 顺序：模型(8s, x0, 宽10) → 输入(10s, x12, 宽6) → 工具(10s, x20, 宽6)；总宽 26
    expect(layout!.rows.map((row) => row.kind)).toEqual(["turn", "model", "tool"]);
    const byKind = Object.fromEntries(layout!.rows.map((row) => [row.kind, row.blocks.map((block) => block.leftPx)]));
    expect(byKind).toEqual({ turn: [12], model: [0], tool: [20] });
    expect(layout!.contentPx).toBe(26);
  });

  it("同一时刻按 输入→模型→工具 排序，多条同类顺次占槽", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "tool", seq: 4, at: at(11), ms: 2000 }),
      step({ kind: "model", seq: 2, at: at(10), ms: 1000 }),
      step({ kind: "turn", seq: 1, at: at(10), ms: 1000 }),
      step({ kind: "model", seq: 3, at: at(10), ms: 1000 })
    ]);
    // 输入 x0(宽6) → 模型 x8、x20(宽10) → 工具 x32(宽6)；总宽 32+6
    const byKind = Object.fromEntries(layout!.rows.map((row) => [row.kind, row.blocks.map((block) => block.leftPx)]));
    expect(byKind).toEqual({ turn: [0], model: [8, 20], tool: [32] });
    expect(layout!.contentPx).toBe(38);
  });

  it("块宽按类型（输入/工具 6px、模型 10px）、槽间距 2px，总宽等于各块宽之和加缝", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "turn", seq: 1, at: at(10), ms: 1000 }),
      step({ kind: "model", seq: 2, at: at(11), ms: 1000 }),
      step({ kind: "model", seq: 3, at: at(12), ms: 1000 }),
      step({ kind: "turn", seq: 4, at: at(13), ms: 1000 }),
      step({ kind: "tool", seq: 5, at: at(14), ms: 1000 }),
      step({ kind: "tool", seq: 6, at: at(15), ms: 1000 }),
      step({ kind: "tool", seq: 7, at: at(16), ms: 1000 }),
      step({ kind: "tool", seq: 8, at: at(17), ms: 1000 }),
      step({ kind: "model", seq: 9, at: at(18), ms: 1000 })
    ]);
    // 宽：2×6 + 3×10 + 4×6 = 66；9 块 8 条缝 = 16
    expect(layout!.contentPx).toBe(82);
    const byKind = Object.fromEntries(layout!.rows.map((row) => [row.kind, row.blocks.map((block) => block.leftPx)]));
    expect(byKind).toEqual({ turn: [0, 32], model: [8, 20, 72], tool: [40, 48, 56, 64] });
    expect(layout!.displayMs).toBe(9000);
  });

  it("耗时只影响总时长，不影响块宽与槽位（1s 与 70s 的会话排布相同）", () => {
    const brief = layoutTraceTimeline([
      step({ kind: "model", seq: 1, at: at(10), ms: 2000 }),
      step({ kind: "tool", seq: 2, at: at(12), ms: 1000 })
    ]);
    const slow = layoutTraceTimeline([
      step({ kind: "model", seq: 1, at: at(20), ms: 20000 }),
      step({ kind: "tool", seq: 2, at: at(120), ms: 50000 })
    ]);
    expect(brief!.displayMs).toBe(3000);
    expect(slow!.displayMs).toBe(70000);
    expect(brief!.contentPx).toBe(18);
    expect(slow!.contentPx).toBe(18);
    expect(brief!.rows.map((row) => row.blocks.map((block) => block.leftPx))).toEqual(slow!.rows.map((row) => row.blocks.map((block) => block.leftPx)));
  });

  it("全是点状步（无 ms）时总时长仍按折叠空档算，槽位照常", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "turn", seq: 1, at: at(10), ms: undefined }),
      step({ kind: "turn", seq: 2, at: at(3610), ms: undefined })
    ]);
    expect(layout!.displayMs).toBe(8000);
    expect(layout!.contentPx).toBe(14);
    expect(layout!.rows[0]!.blocks.map((block) => block.leftPx)).toEqual([0, 8]);
  });

  it("上下文步不进时间轴：只认输入 / 模型 / 工具", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "model", seq: 1, at: at(10), ms: 1000 }),
      step({ kind: "context", seq: 2, at: at(20), ms: 0 })
    ]);
    expect(layout!.displayMs).toBe(1000);
    expect(layout!.rows.map((row) => row.kind)).toEqual(["model"]);
    expect(layout!.contentPx).toBe(10);
  });

  it("跨度为 0 或没有步时返回 null", () => {
    expect(layoutTraceTimeline([])).toBeNull();
    expect(layoutTraceTimeline([step({ kind: "turn", seq: 1, at: at(10), ms: 0 })])).toBeNull();
  });

  it("多轮历史运行合成同一时间轴时，重复的 stepId 也得到唯一键", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "turn", seq: 1, at: at(10), ms: 1000, stepId: "journal-input" }),
      step({ kind: "turn", seq: 2, at: at(20), ms: 1000, stepId: "journal-input" }),
      step({ kind: "model", seq: 3, at: at(11), ms: 1000, stepId: "journal-model-1" }),
      step({ kind: "model", seq: 4, at: at(21), ms: 1000, stepId: "journal-model-1" })
    ]);
    const keys = layout!.rows.flatMap((row) => row.blocks.map((block) => block.key));
    expect(new Set(keys).size).toBe(4);
    expect(keys).toContain("journal-input#1");
    expect(keys).toContain("journal-model-1#1");
  });

  it("时长文案按量级切", () => {
    expect(formatTraceDuration(240)).toBe("240ms");
    expect(formatTraceDuration(1500)).toBe("1.5s");
    expect(formatTraceDuration(75_000)).toBe("1m15s");
  });
});

describe("compareTraceSteps", () => {
  it("同开始时刻时 turn 步排在首条模型步之前", () => {
    const sorted = [
      step({ kind: "model", seq: 1, at: at(20), ms: 10000, stepId: "m1" }),
      step({ kind: "turn", seq: 2, at: at(20), ms: 10000, stepId: "journal-input" })
    ].sort(compareTraceSteps);
    expect(sorted.map((item) => item.kind)).toEqual(["turn", "model"]);
  });
});
