import type { AgentTracePayload } from "@codebase-tutor/contract";

export type TimelineStep = Pick<AgentTracePayload, "kind" | "status" | "at" | "ms" | "label" | "stepId" | "seq">;

export interface TimelineBlock {
  key: string;
  step: TimelineStep;
  /** 在该行内的横向像素位置（顺序槽位流，不是线性时间轴）。 */
  leftPx: number;
}

export interface TimelineRow {
  kind: TimelineStep["kind"];
  blocks: TimelineBlock[];
}

export interface TraceTimelineLayout {
  /** 「总时长」标签显示的毫秒数：各步起止并集之和；全是点状步（历史回放没有 ms）时退到折叠后的横轴总长。 */
  displayMs: number;
  /** 顺序槽位流的总像素宽（最后一块右缘），用于横向滚动内容宽度。 */
  contentPx: number;
  rows: TimelineRow[];
}

/** 只有点状步（历史回放没有 ms）时，相邻事件之间的空档超过这个值就折叠成一截，避免跨天的会话把内容挤扁。 */
const IDLE_GAP_CAP_MS = 8_000;

/** 顺序槽位的块宽（px，与 global.css 的 .trace-timeline-block 宽一致）与块间距：模型调用耗时长、块更宽。 */
export const TIMELINE_MARK_WIDTH_PX: Record<"turn" | "model" | "tool", number> = { turn: 6, model: 10, tool: 6 };
export const TIMELINE_MARK_GAP_PX = 2;
const KIND_RANK: Record<string, number> = { turn: 0, model: 1, tool: 2 };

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
  按事件发生顺序把三轨排成一条「槽位流」（对齐 DSH 的样式，不用线性时间宽度）：
  每步占一个自己的槽位（模型 10px、输入/工具 6px，槽间 2px），按步起点 at - ms 排序、同时刻按 输入→模型→工具，
  所以块不会互相压住，也不会在大段思考耗时之间留空白；真实耗时仍体现在总时长、hover 与详情里。
*/
export function layoutTraceTimeline(stepsIn: readonly TimelineStep[]): TraceTimelineLayout | null {
  const steps = stepsIn.filter(
    (step): step is TimelineStep & { kind: "turn" | "model" | "tool" } => step.kind === "turn" || step.kind === "model" || step.kind === "tool"
  );
  if (!steps.length) return null;
  const at = (step: TimelineStep): number => {
    const time = Date.parse(step.at);
    return Number.isFinite(time) ? time : 0;
  };
  const begin = (step: TimelineStep): number => at(step) - (step.ms ?? 0);
  const start = Math.min(...steps.map(begin));
  const end = Math.max(...steps.map(at));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;

  // 活跃段：有耗时的步的起止并集，用来算「总时长」；全是点状步时退回折叠空档后的横轴总长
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
  const points = [...new Set(steps.flatMap((step) => [begin(step), at(step)]))].filter(Number.isFinite).sort((left, right) => left - right);
  if (points.length < 2) return null;
  // 无耗时步时把相邻事件间超过 8s 的空档折成一截，仅用于总时长兜底
  let virtualTotal = 0;
  if (activeMs === 0) {
    for (let index = 1; index < points.length; index += 1) {
      virtualTotal += Math.min(points[index]! - points[index - 1]!, IDLE_GAP_CAP_MS);
    }
    if (!Number.isFinite(virtualTotal) || virtualTotal <= 0) return null;
  }
  const displayMs = activeMs > 0 ? activeMs : virtualTotal;

  // 多轮历史运行会合成同一条时间轴，各轮固定 stepId 相同；同一次布局里给重复键补序号
  const usedKeys = new Map<string, number>();
  const keyOf = (step: TimelineStep): string => {
    const base = traceStepKey(step);
    const seen = usedKeys.get(base) ?? 0;
    usedKeys.set(base, seen + 1);
    return seen ? `${base}#${seen}` : base;
  };

  const ordered = [...steps].sort(
    (left, right) => begin(left) - begin(right) || (KIND_RANK[left.kind] ?? 9) - (KIND_RANK[right.kind] ?? 9) || at(left) - at(right)
  );
  const blocksOf: Record<"turn" | "model" | "tool", TimelineBlock[]> = { turn: [], model: [], tool: [] };
  let cursor = 0;
  for (const step of ordered) {
    blocksOf[step.kind]!.push({ key: keyOf(step), step, leftPx: cursor });
    cursor += TIMELINE_MARK_WIDTH_PX[step.kind] + TIMELINE_MARK_GAP_PX;
  }
  const contentPx = Math.max(0, cursor - TIMELINE_MARK_GAP_PX);
  const rows: TimelineRow[] = [];
  for (const kind of ["turn", "model", "tool"] as const) {
    if (blocksOf[kind]!.length) rows.push({ kind, blocks: blocksOf[kind]! });
  }
  return { displayMs, contentPx, rows };
}
