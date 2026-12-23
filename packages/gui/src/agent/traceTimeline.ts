import type { AgentTracePayload } from "@codebase-tutor/contract";

export type TimelineStep = Pick<AgentTracePayload, "kind" | "status" | "at" | "ms" | "label" | "stepId" | "seq">;

export interface TimelineBlock {
  key: string;
  step: TimelineStep;
  leftPx: number;
}

export interface TimelineRow {
  kind: "turn" | "model" | "tool";
  blocks: TimelineBlock[];
}

export interface TraceTimelineLayout {
  displayMs: number;
  contentPx: number;
  rows: TimelineRow[];
}

/** 全是点状步（无 ms）时，相邻事件空档超过这个值就折叠成一截，避免跨天会话把总时长撑爆。 */
const IDLE_GAP_CAP_MS = 8_000;
/** 槽位宽（与 global.css 一致）与缝；模型调用耗时长所以块更宽。 */
const MARK_WIDTH_PX: Record<TimelineRow["kind"], number> = { turn: 6, model: 10, tool: 6 };
const MARK_GAP_PX = 2;
const KIND_RANK: Record<TimelineRow["kind"], number> = { turn: 0, model: 1, tool: 2 };
const STEP_KIND_RANK: Record<string, number> = { turn: 0, context: 1, model: 2, tool: 3 };

export function formatTraceDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m${Math.floor((ms % 60_000) / 1000)}s`;
}

export function traceStepKey(step: { stepId?: string; seq?: number; kind?: string }): string {
  return step.stepId ?? `${step.kind ?? "step"}-${step.seq ?? 0}`;
}

export function traceStepBeginMs(step: Pick<TimelineStep, "at" | "ms">): number {
  const time = Date.parse(step.at);
  return (Number.isFinite(time) ? time : 0) - (step.ms ?? 0);
}

/** 步列表排序：开始时刻优先；同起点时 turn（整轮跨度）排最前，避免被首条模型步挤到后面。 */
export function compareTraceSteps(left: Pick<TimelineStep, "kind" | "at" | "ms">, right: Pick<TimelineStep, "kind" | "at" | "ms">): number {
  return traceStepBeginMs(left) - traceStepBeginMs(right)
    || (STEP_KIND_RANK[left.kind] ?? 9) - (STEP_KIND_RANK[right.kind] ?? 9)
    || left.at.localeCompare(right.at);
}

/** 三轨按事件顺序排成槽位流（对齐 DSH），不按耗时拉长；总时长仍按活跃并集，耗时见 hover/详情。 */
export function layoutTraceTimeline(stepsIn: readonly TimelineStep[]): TraceTimelineLayout | null {
  const steps = stepsIn.filter(
    (step): step is TimelineStep & { kind: TimelineRow["kind"] } => step.kind === "turn" || step.kind === "model" || step.kind === "tool"
  );
  if (!steps.length) return null;
  const endOf = (step: TimelineStep): number => {
    const time = Date.parse(step.at);
    return Number.isFinite(time) ? time : 0;
  };
  const begin = traceStepBeginMs;
  if (Math.max(...steps.map(endOf)) <= Math.min(...steps.map(begin))) return null;

  const active: { from: number; to: number }[] = [];
  for (const interval of steps
    .filter((step) => (step.ms ?? 0) > 0)
    .map((step) => ({ from: begin(step), to: endOf(step) }))
    .sort((left, right) => left.from - right.from || left.to - right.to)) {
    const last = active[active.length - 1];
    if (last && interval.from <= last.to) last.to = Math.max(last.to, interval.to);
    else active.push({ ...interval });
  }
  let displayMs = active.reduce((sum, segment) => sum + (segment.to - segment.from), 0);
  if (displayMs === 0) {
    const times = [...new Set(steps.map(endOf))].sort((left, right) => left - right);
    for (let index = 1; index < times.length; index += 1) displayMs += Math.min(times[index]! - times[index - 1]!, IDLE_GAP_CAP_MS);
  }

  const usedKeys = new Map<string, number>();
  const keyOf = (step: TimelineStep): string => {
    const base = traceStepKey(step);
    const seen = usedKeys.get(base) ?? 0;
    usedKeys.set(base, seen + 1);
    return seen ? `${base}#${seen}` : base;
  };

  const ordered = [...steps].sort(
    (left, right) => begin(left) - begin(right) || KIND_RANK[left.kind] - KIND_RANK[right.kind] || endOf(left) - endOf(right)
  );
  const blocksOf: Record<TimelineRow["kind"], TimelineBlock[]> = { turn: [], model: [], tool: [] };
  let cursor = 0;
  for (const step of ordered) {
    blocksOf[step.kind].push({ key: keyOf(step), step, leftPx: cursor });
    cursor += MARK_WIDTH_PX[step.kind] + MARK_GAP_PX;
  }
  const rows = (["turn", "model", "tool"] as const).filter((kind) => blocksOf[kind].length).map((kind) => ({ kind, blocks: blocksOf[kind] }));
  return { displayMs, contentPx: cursor - MARK_GAP_PX, rows };
}
