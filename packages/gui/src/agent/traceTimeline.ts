import type { AgentTracePayload } from "@codebase-tutor/contract";

export type TimelineStep = Pick<AgentTracePayload, "kind" | "status" | "at" | "ms" | "label" | "stepId" | "seq">;

export interface TimelineBlock {
  key: string;
  step: TimelineStep;
  leftPct: number;
}

export interface TimelineRow {
  kind: TimelineStep["kind"];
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

/** 事件块的像素宽与间隙（块宽须与 global.css 的 .trace-timeline-block width 一致）：对齐 DSH 的统一小方块，挨太近就顺推不叠一起。 */
export const TIMELINE_MARK_PX = 6;
export const TIMELINE_MARK_GAP_PX = 2;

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
  三轨统一画「事件发生时刻」的等大小块（宽 6px，不按耗时拉长），同轨前后块至少隔 8px（6+2），
  挨得比这更近的块顺推右移保持每块可见；耗时只体现在刻度的相对间距、总时长与详情/tooltip 里。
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
  const displayMs = activeMs > 0 ? activeMs : virtualTotal;
  const contentPx = Math.max(TIMELINE_MARK_PX, Math.round(timelineContentPx(displayMs)));
  const stepPx = TIMELINE_MARK_PX + TIMELINE_MARK_GAP_PX;
  const marksOf = (rowSteps: TimelineStep[]): TimelineBlock[] => {
    let minX = 0;
    return rowSteps.map((step) => {
      const from = virtualAt.get(begin(step)) ?? 0;
      const wanted = (from / virtualTotal) * contentPx;
      const x = Math.min(contentPx - TIMELINE_MARK_PX, Math.max(wanted, minX));
      minX = x + stepPx;
      return { key: keyOf(step), step, leftPct: (x / contentPx) * 100 };
    });
  };

  const rows: TimelineRow[] = [];
  const byBegin = (left: TimelineStep, right: TimelineStep): number => begin(left) - begin(right) || at(left) - at(right);
  const turns = steps.filter((step) => step.kind === "turn").sort(byBegin);
  if (turns.length) rows.push({ kind: "turn", blocks: marksOf(turns) });
  const models = steps.filter((step) => step.kind === "model").sort(byBegin);
  if (models.length) rows.push({ kind: "model", blocks: marksOf(models) });
  const tools = steps.filter((step) => step.kind === "tool").sort(byBegin);
  if (tools.length) rows.push({ kind: "tool", blocks: marksOf(tools) });
  return { displayMs, rows };
}
