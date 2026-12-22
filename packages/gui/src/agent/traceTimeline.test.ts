import { describe, expect, it } from "vitest";
import { formatTraceDuration, layoutTraceTimeline, timelineContentPx, type TimelineStep } from "./traceTimeline";

const at = (second: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();
const step = (patch: Partial<TimelineStep> & { kind: TimelineStep["kind"]; seq: number }): TimelineStep => ({
  status: "ok", at: at(10), ms: 1000, label: `step-${patch.seq}`, stepId: `s-${patch.seq}`, ...patch
});

describe("layoutTraceTimeline", () => {
  it("起算用步起点 at - ms：刻度与耗时条都落在起点", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "model", seq: 1, at: at(10), ms: 2000 }),
      step({ kind: "tool", seq: 2, at: at(12), ms: 2000 })
    ]);
    expect(layout).not.toBeNull();
    const [model, tool] = layout!.rows.filter((row) => row.kind === "model" || row.kind === "tool");
    // 活跃并集 [8s, 12s]：模型 [8,10]，工具 [10,12]
    expect(model!.blocks[0]!.leftPct).toBeCloseTo(0);
    expect(model!.blocks[0]!.widthPct).toBeCloseTo(50);
    expect(tool.blocks[0]!.leftPct).toBeCloseTo(50);
    expect(tool.blocks[0]!.widthPct).toBeCloseTo(50);
  });

  it("并发的工具调用分到不同泳道，顺序的不分", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "tool", seq: 1, at: at(11), ms: 2000 }),
      step({ kind: "tool", seq: 2, at: at(11), ms: 2000 }),
      step({ kind: "tool", seq: 3, at: at(14), ms: 2000 })
    ]);
    const tools = layout!.rows.filter((row) => row.kind === "tool");
    expect(tools).toHaveLength(2);
    expect(tools[0]!.blocks.map((block) => block.step.seq)).toEqual([1, 3]);
    expect(tools[1]!.blocks.map((block) => block.step.seq)).toEqual([2]);
  });

  it("输入轨块宽恒为 0（刻度）；模型与工具按真实耗时占宽", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "tool", seq: 1, at: at(11), ms: 10000 }),
      step({ kind: "tool", seq: 2, at: at(20), ms: 10 }),
      step({ kind: "turn", seq: 3, at: at(20), ms: undefined })
    ]);
    // 活跃并集：工具一 [1s, 11s] + 工具二 [19.99s, 20s]
    expect(layout!.displayMs).toBe(10010);
    const tools = layout!.rows.find((row) => row.kind === "tool")!.blocks;
    expect(tools[0]!.leftPct).toBeCloseTo(0);
    expect(tools[0]!.widthPct).toBeGreaterThan(99);
    expect(tools[1]!.leftPct).toBeCloseTo(99.9, 1);
    expect(tools[1]!.widthPct).toBeGreaterThan(0);
    expect(tools[1]!.widthPct).toBeLessThan(0.2);
    const turn = layout!.rows.find((row) => row.kind === "turn")!;
    expect(turn.blocks[0]!.widthPct).toBe(0);
  });

  it("模型调用超过 5s 标记 long（样式截断实心段+细尾），短调用与零耗时点不标", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "model", seq: 1, at: at(10), ms: 8000 }),
      step({ kind: "model", seq: 2, at: at(12), ms: 2000 }),
      step({ kind: "model", seq: 3, at: at(15), ms: undefined })
    ]);
    const blocks = layout!.rows.find((row) => row.kind === "model")!.blocks;
    expect(blocks[0]!.long).toBe(true);
    expect(blocks[1]!.long).toBeUndefined();
    expect(blocks[2]!.widthPct).toBe(0);
    expect(blocks[2]!.long).toBeUndefined();
  });

  it("回合步在输入轨上各画一小段（多轮不拉满整行、不互相盖住）", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "turn", seq: 1, at: at(10), ms: undefined }),
      step({ kind: "model", seq: 2, at: at(15), ms: 1000 }),
      step({ kind: "turn", seq: 3, at: at(30), ms: undefined })
    ]);
    const turn = layout!.rows.find((row) => row.kind === "turn")!;
    expect(turn.blocks).toHaveLength(2);
    expect(turn.blocks.every((block) => block.widthPct === 0)).toBe(true);
    expect(turn.blocks[0]!.leftPct).toBeLessThan(turn.blocks[1]!.leftPct);
  });

  it("非活跃空档不占横轴宽度：有耗时步时紧密排满", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "model", seq: 1, at: at(10), ms: 10000 }),
      step({ kind: "model", seq: 2, at: at(3610), ms: 10000 })
    ]);
    expect(layout!.displayMs, "总时长只算活跃段，不是跨天的真实跨度").toBe(20000);
    const model = layout!.rows.find((row) => row.kind === "model")!;
    expect(model.blocks[0]!.leftPct).toBeCloseTo(0);
    expect(model.blocks[0]!.widthPct).toBeCloseTo(50);
    expect(model.blocks[1]!.leftPct).toBeCloseTo(50);
    expect(model.blocks[1]!.widthPct).toBeCloseTo(50);
  });

  it("输入轨只标输入时刻：回合步落在起点且宽为 0，轮内模型无 ms 点仍按真实时间落位", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "turn", seq: 1, at: at(20), ms: 10000, stepId: "journal-input" }),
      step({ kind: "model", seq: 2, at: at(15), ms: undefined, stepId: "m-old" }),
      step({ kind: "turn", seq: 3, at: at(30), ms: 10000, stepId: "journal-input" })
    ]);
    const turns = layout!.rows.find((row) => row.kind === "turn")!;
    expect(turns.blocks[0]!.leftPct).toBeCloseTo(0);
    expect(turns.blocks[0]!.widthPct).toBe(0);
    expect(turns.blocks[1]!.leftPct).toBeCloseTo(50);
    expect(turns.blocks[1]!.widthPct).toBe(0);
    const model = layout!.rows.find((row) => row.kind === "model")!.blocks[0]!;
    expect(model.leftPct).toBeCloseTo(25);
  });

  it("全是点状步（无 ms）时仍按折叠空档铺开", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "turn", seq: 1, at: at(10), ms: undefined }),
      step({ kind: "turn", seq: 2, at: at(3610), ms: undefined })
    ]);
    expect(layout).not.toBeNull();
    const turn = layout!.rows.find((row) => row.kind === "turn")!;
    expect(turn.blocks[0]!.leftPct).toBeCloseTo(0);
    expect(turn.blocks[1]!.leftPct).toBeGreaterThan(90);
  });

  it("上下文步不进时间轴：只认输入 / 模型 / 工具", () => {
    const layout = layoutTraceTimeline([
      step({ kind: "model", seq: 1, at: at(10), ms: 1000 }),
      step({ kind: "context", seq: 2, at: at(20), ms: 0 })
    ]);
    expect(layout!.displayMs).toBe(1000);
    expect(layout!.rows.map((row) => row.kind)).toEqual(["model"]);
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

describe("timelineContentPx（横向滚动的内容宽度）", () => {
  it("按每秒 8px 展开：449 秒约 3.6k px；很长也不封顶、极短向下取整为 0 由样式铺满", () => {
    expect(timelineContentPx(449_000)).toBe(3592);
    expect(timelineContentPx(10_000)).toBe(80);
    expect(timelineContentPx(1_800_000)).toBe(14_400);
    expect(timelineContentPx(0)).toBe(0);
  });
});
