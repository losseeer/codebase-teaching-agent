import type { AgentTracePayload } from "@codebase-tutor/contract";

/** 时间轴只依赖步的这几格；实时帧与历史回放共用。 */
export type TimelineStep = Pick<AgentTracePayload, "kind" | "status" | "at" | "ms" | "label" | "stepId" | "seq">;

export interface TimelineBlock {
  key: string;
  step: TimelineStep;
  leftPct: number;
  widthPct: number;
  /** 条够宽才写时长，窄条只留色块（悬停看整行 title）。 */
  text: string;
}

export interface TimelineRow {
  kind: TimelineStep["kind"];
  /** 工具并发的泳道号：0 起，同一泳道内互不重叠。 */
  lane: number;
  blocks: TimelineBlock[];
}

export interface TraceTimelineLayout {
  start: number;
  end: number;
  rows: TimelineRow[];
}

/** 太窄的条按比例画会看不见，给一个下限。 */
const MIN_WIDTH_PCT = 0.9;
/** 条宽不到总跨度这个比例时不写时长文字。 */
const TEXT_MIN_PCT = 6;

export function formatTraceDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.round((ms % 60_000) / 1000)}s`;
}

export function traceStepKey(step: { stepId?: string; seq?: number; kind?: string }): string {
  return step.stepId ?? `${step.kind ?? "step"}-${step.seq ?? 0}`;
}

/**
  把一步的起止换算成时间轴上的横向位置。
  一步的 `at` 是结束时刻、`ms` 是耗时，起算要用 `at - ms`；工具按时间重叠贪心分泳道（同一轮并行调用各占一行）。
*/
export function layoutTraceTimeline(steps: readonly TimelineStep[]): TraceTimelineLayout | null {
  if (!steps.length) return null;
  const at = (step: TimelineStep): number => {
    const time = Date.parse(step.at);
    return Number.isFinite(time) ? time : 0;
  };
  const begin = (step: TimelineStep): number => at(step) - (step.ms ?? 0);
  const start = Math.min(...steps.map(begin));
  const end = Math.max(...steps.map(at));
  const span = end - start;
  if (!Number.isFinite(span) || span <= 0) return null;

  const blockOf = (step: TimelineStep): TimelineBlock => {
    const leftPct = Math.max(0, Math.min(100, ((begin(step) - start) / span) * 100));
    const widthPct = Math.max(MIN_WIDTH_PCT, Math.min(100 - leftPct, ((at(step) - begin(step)) / span) * 100));
    const text = widthPct >= TEXT_MIN_PCT ? formatTraceDuration(step.ms) : "";
    return { key: traceStepKey(step), step, leftPct, widthPct, text };
  };

  const rows: TimelineRow[] = [];
  // 回合步在「输入」轨上各画一小段：一整段的宽度只标出这次输入发生的时刻，不拉满整行（多轮时也不会互相盖住）
  const turns = steps.filter((step) => step.kind === "turn").sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  if (turns.length) rows.push({ kind: "turn", lane: 0, blocks: turns.map(blockOf) });

  const byBegin = (left: TimelineStep, right: TimelineStep): number => at(left) - at(right);
  const models = steps.filter((step) => step.kind === "model").sort(byBegin);
  if (models.length) rows.push({ kind: "model", lane: 0, blocks: models.map(blockOf) });

  const tools = steps.filter((step) => step.kind === "tool").sort(byBegin);
  const laneEnds: number[] = [];
  const toolLanes: TimelineBlock[][] = [];
  for (const step of tools) {
    const from = begin(step);
    const to = Math.max(from, at(step));
    let lane = laneEnds.findIndex((last) => from >= last);
    if (lane < 0) {
      lane = laneEnds.length;
      laneEnds.push(to);
      toolLanes.push([]);
    } else {
      laneEnds[lane] = to;
    }
    toolLanes[lane]!.push(blockOf(step));
  }
  toolLanes.forEach((blocks, lane) => rows.push({ kind: "tool", lane, blocks }));
  return { start, end, rows };
}
