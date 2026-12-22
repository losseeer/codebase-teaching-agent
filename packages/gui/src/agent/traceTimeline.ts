import type { AgentTracePayload } from "@codebase-tutor/contract";

export type TimelineStep = Pick<AgentTracePayload, "kind" | "status" | "at" | "ms" | "label" | "stepId" | "seq">;

export interface TimelineBlock {
  key: string;
  step: TimelineStep;
  leftPct: number;
  widthPct: number;
  /** 耗时超过实心段上限：样式只把前 40px 画成实心条，其余画成细线尾巴。 */
  long?: boolean;
}

export interface TimelineRow {
  kind: TimelineStep["kind"];
  /** 工具并发的泳道号：0 起，同一泳道内互不重叠。 */
  lane: number;
  blocks: TimelineBlock[];
}

export interface TraceTimelineLayout {
  /** 「总时长」标签显示的毫秒数：各步起止并集之和；全是点状步（历史回放没有 ms）时退到折叠后的横轴总长。 */
  displayMs: number;
  rows: TimelineRow[];
}

/** 只有点状步（历史回放没有 ms）时，相邻事件之间的空档超过这个值就折叠成一截，避免跨天的会话把内容挤扁。 */
const IDLE_GAP_CAP_MS = 8_000;

/** 横向展开比例：每秒占多少像素；内容不够一屏时由样式铺满，不出现滚动条。 */
export const TIMELINE_PX_PER_SECOND = 8;
export function timelineContentPx(displayMs: number): number {
  return Math.max(0, Math.round((displayMs / 1000) * TIMELINE_PX_PER_SECOND));
}

/** 耗时条实心段上限（px，须与 global.css 的 .long 渐变断点一致）：超出部分只留细线尾巴，避免模型长条压场。 */
export const TIMELINE_BAR_CAP_PX = 40;
const TIMELINE_BAR_CAP_MS = (TIMELINE_BAR_CAP_PX / TIMELINE_PX_PER_SECOND) * 1000;

export function formatTraceDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.floor((ms % 60_000) / 1000)}s`;
}

export function traceStepKey(step: { stepId?: string; seq?: number; kind?: string }): string {
  return step.stepId ?? `${step.kind ?? "step"}-${step.seq ?? 0}`;
}

/**
  把一步的起点换算成时间轴上的横向位置：`at` 是结束时刻、`ms` 是耗时，起算要用 `at - ms`；
  输入轨画「输入时刻」刻度（宽 0），模型/工具轨按真实耗时占宽（模型超 5s 标记 long 由样式收成实心段+细尾），
  工具按真实执行区间重叠贪心分子泳道（界面在同一「工具」行内叠画）。
*/
export function layoutTraceTimeline(stepsIn: readonly TimelineStep[]): TraceTimelineLayout | null {
  const steps = stepsIn.filter((step) => step.kind === "turn" || step.kind === "model" || step.kind === "tool");
  if (!steps.length) return null;
  const at = (step: TimelineStep): number => {
    const time = Date.parse(step.at);
    return Number.isFinite(time) ? time : 0;
  };
  const begin = (step: TimelineStep): number => at(step) - (step.ms ?? 0);
  const start = Math.min(...steps.map(begin));
  const end = Math.max(...steps.map(at));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;

  // 活跃段：有耗时的步的起止并集；历史回放没有 ms 时为空
  const active: { from: number; to: number }[] = [];
  for (const interval of steps
    .filter((step) => (step.ms ?? 0) > 0)
    .map((step) => ({ from: begin(step), to: at(step) }))
    .filter((interval) => Number.isFinite(interval.from) && Number.isFinite(interval.to))
    .sort((left, right) => left.from - right.from || left.to - right.to)) {
    const last = active[active.length - 1];
    if (last && interval.from <= last.to) last.to = Math.max(last.to, interval.to);
    else active.push({ ...interval });
  }
  const activeMs = active.reduce((sum, segment) => sum + (segment.to - segment.from), 0);
  const inActive = (from: number, to: number): boolean => active.some((segment) => segment.from <= from && to <= segment.to);

  const points = [...new Set(steps.flatMap((step) => [begin(step), at(step)]))].filter(Number.isFinite).sort((left, right) => left - right);
  if (points.length < 2) return null;
  // 有耗时步时横轴只铺活跃段，非活跃空档不占宽度；全是点状步时退回按折叠空档排布
  const hasDurations = activeMs > 0;
  const virtualAt = new Map<number, number>();
  let cursor = 0;
  virtualAt.set(points[0]!, 0);
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]!;
    const point = points[index]!;
    const gap = point - previous;
    cursor += inActive(previous, point) ? gap : hasDurations ? 0 : Math.min(gap, IDLE_GAP_CAP_MS);
    virtualAt.set(point, cursor);
  }
  const virtualTotal = cursor;
  if (!Number.isFinite(virtualTotal) || virtualTotal <= 0) return null;

  // 多轮历史运行会合成同一条时间轴，各轮固定 stepId 相同；同一次布局里给重复键补序号
  const usedKeys = new Map<string, number>();
  const keyOf = (step: TimelineStep): string => {
    const base = traceStepKey(step);
    const seen = usedKeys.get(base) ?? 0;
    usedKeys.set(base, seen + 1);
    return seen ? `${base}#${seen}` : base;
  };
  // 有耗时的步按真实起止占宽（模型调用秒级、工具毫秒级）；零宽的点只画刻度
  const blockOf = (step: TimelineStep): TimelineBlock => {
    const from = virtualAt.get(begin(step)) ?? 0;
    const to = Math.max(from, virtualAt.get(at(step)) ?? from);
    const widthPct = Math.max(0, Math.min(100, ((to - from) / virtualTotal) * 100));
    const leftPct = Math.max(0, Math.min(100 - widthPct, (from / virtualTotal) * 100));
    const long = (step.ms ?? 0) > TIMELINE_BAR_CAP_MS;
    return { key: keyOf(step), step, leftPct, widthPct, ...(long ? { long: true } : {}) };
  };
  // 输入轨只标「输入发生的时刻」（回合起点 at - ms）：宽为 0，由样式画成 2px 刻度
  const markOf = (step: TimelineStep): TimelineBlock => {
    const from = virtualAt.get(begin(step)) ?? 0;
    const leftPct = Math.max(0, Math.min(100, (from / virtualTotal) * 100));
    return { key: keyOf(step), step, leftPct, widthPct: 0 };
  };

  const rows: TimelineRow[] = [];
  const turns = steps.filter((step) => step.kind === "turn").sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  if (turns.length) rows.push({ kind: "turn", lane: 0, blocks: turns.map(markOf) });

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
  return { displayMs: activeMs > 0 ? activeMs : virtualTotal, rows };
}
