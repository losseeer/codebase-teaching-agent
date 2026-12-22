import { Fragment, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactElement } from "react";
import type { AgentScope, AgentSurface, AgentToolEntry, PracticeOperation } from "@codebase-tutor/contract";
import { EXERCISE_SEGMENT_ACTIVE, exerciseSegmentOf } from "@codebase-tutor/domain";

import { Icon } from "../ui/icons";
import { useModalLayer } from "../ui/modalLayer";
import { showToast } from "../ui/toast";
import { usePracticeOperation } from "./practiceOperation";
import { useAgentSurface } from "./useAgentSurface";
import { useAgentTrace, type TraceRun, type TraceStep } from "./useAgentTrace";
import { inScope } from "./traceScope";
import { useTraceHistory } from "./useTraceHistory";
import { formatTraceDuration, layoutTraceTimeline, timelineContentPx, traceStepKey } from "./traceTimeline";

const SCENE_LABEL: Record<string, string> = { "teaching.turn": "代码问答", "map.chat": "架构全景", "practice.chat": "练习答疑", "practice.generate": "出题" };
const SCOPE_LABEL: Record<AgentScope, string> = { map: "架构全景", teaching: "代码问答", practice: "练习" };
const PRACTICE_OPERATION_LABEL: Record<PracticeOperation, string> = { chat: "答疑", generate: "出题", grade: "判分", explain: "讲评" };
const STATUS_LABEL: Record<TraceRun["status"], string> = { running: "进行中", ok: "完成", error: "失败", aborted: "提前结束", limited: "受限" };
const FINISH_LABEL: Record<string, string> = { stop: "结束", length: "截断", tool_calls: "调工具" };

type TraceTab = "trace" | "skills" | "tools";

interface SurfaceBadge {
  label: string;
  tone: "ok" | "warn" | "off";
}

const sceneLabel = (scene: string): string => SCENE_LABEL[scene] ?? scene;

function shortTime(at: string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString("zh-CN", { month: "2-digit", day: "2-digit" })} ${time}`;
}

function stepMeta(step: TraceStep): string {
  if (step.kind === "context") {
    const chars = step.chars ?? step.text?.length ?? 0;
    return [chars ? `${chars} 字` : "", step.truncated ? "已截断" : ""].filter(Boolean).join(" · ");
  }
  const round = step.round === undefined ? "" : step.kind === "model" ? `第 ${step.round} 次` : `第 ${step.round} 轮`;
  // 模型调用非流式，拿不到首 token 时刻；显示输出速度
  const speed = step.kind === "model" && step.status === "ok" && step.outputTokens && step.ms && step.ms > 200
    ? `${Math.round(step.outputTokens / (step.ms / 1000))} tok/s`
    : "";
  return [
    round,
    formatTraceDuration(step.ms),
    speed,
    step.finishReason ? FINISH_LABEL[step.finishReason] ?? step.finishReason : ""
  ].filter(Boolean).join(" · ");
}

function mergeRuns(live: TraceRun[], history: TraceRun[]): TraceRun[] {
  const seen = new Set(live.map((run) => run.runId));
  return [...live, ...history.filter((run) => !seen.has(run.runId))]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** 会话轨迹：对话只看当前会话；练习保留不属于会话的出题运行。 */
function inSession(run: TraceRun, scope: AgentScope, threadId?: string | null): boolean {
  if (scope === "practice" && run.scene === "practice.generate") return true;
  if (!threadId) return false;
  // 缺 threadId 的运行来自没写 sessionId 的历史行：它没有归属，不等于属于别的会话。
  // 直接丢掉会让「前 N 轮轨迹看不见」，所以放行；同一 runId 在 mergeRuns 里仍会去重。
  return !run.threadId || run.threadId === threadId;
}

/** 出题记录用题目名；没有题名的旧行/失败行用状态加时刻区分。 */
function generationLabel(run: TraceRun): string {
  const title = run.title?.trim() || /题目「(.+?)」/.exec(run.summary ?? "")?.[1]?.trim();
  if (title) return title.length > 24 ? `${title.slice(0, 24)}…` : title;
  const status = run.status === "running" ? "生成中" : run.status === "aborted" ? "已取消" : run.status === "error" ? "出题失败" : run.status === "limited" ? "受限" : "出题";
  return `${status} · ${shortTime(run.startedAt)}`;
}

/** 悬浮球：打开当前仓、当前工作区的运行轨迹；对话轨迹跟随当前会话。 */
export function AgentTraceBall({ repositoryId, scope, threadId }: { repositoryId: string | null; scope: AgentScope; threadId?: string | null }): ReactElement | null {
  const { runs } = useAgentTrace(repositoryId);
  const practiceOperation = usePracticeOperation();
  const [open, setOpen] = useState(false);
  if (!repositoryId) return null;
  const scoped = runs.filter((run) => inScope(run.scene, scope) && inSession(run, scope, threadId));
  const running = scoped.some((run) => run.status === "running");
  return (
    <>
      <button type="button" className={`trace-ball${running ? " running" : ""}`} aria-label="运行轨迹" title="运行轨迹" onClick={() => setOpen(true)}>
        <Icon name="zap" size={18} />
        {running ? <span className="trace-ball-dot" /> : null}
      </button>
      {open ? <TraceModal runs={scoped} repositoryId={repositoryId} scope={scope} threadId={threadId} practiceOperation={scope === "practice" ? practiceOperation : undefined} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function TraceModal({ runs, repositoryId, scope, threadId, practiceOperation, onClose }: { runs: TraceRun[]; repositoryId: string; scope: AgentScope; threadId?: string | null; practiceOperation?: PracticeOperation; onClose: () => void }): ReactElement {
  const [tab, setTab] = useState<TraceTab>("trace");
  const [generationId, setGenerationId] = useState<string>();
  const [query, setQuery] = useState("");
  const [failedOnly, setFailedOnly] = useState(false);
  const [selected, setSelected] = useState<{ runId: string; key: string } | null>(null);
  const { surface, error, loading, reload } = useAgentSurface(repositoryId, scope, practiceOperation);
  // 练习区要保留 repo 级的出题历史，所以这里不按会话过滤，取回后再筛
  const { runs: historyRuns, error: historyError, loading: historyLoading } = useTraceHistory(repositoryId, scope, 100, scope === "practice" ? undefined : threadId);
  useModalLayer(onClose);
  const sessionHistory = historyRuns.filter((run) => inSession(run, scope, threadId));
  const merged = mergeRuns(runs, sessionHistory).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  const chatRuns = merged.filter((run) => run.scene !== "practice.generate");
  const generationRuns = scope === "practice"
    ? merged.filter((run) => run.scene === "practice.generate").sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    : [];
  const needle = query.trim().toLowerCase();
  const filtering = Boolean(needle) || failedOnly;
  const totalSteps = [...chatRuns, ...generationRuns].reduce((sum, run) => sum + run.steps.length, 0);
  const filterRun = (run: TraceRun): TraceRun | null => {
    if (!filtering) return run;
    const steps = run.steps.filter((step) => stepMatches(step, needle, failedOnly));
    return steps.length ? { ...run, steps } : null;
  };
  const shownChat = chatRuns.map(filterRun).filter((run): run is TraceRun => run !== null);
  const shownGenerations = generationRuns.map(filterRun).filter((run): run is TraceRun => run !== null);
  const matchedSteps = [...shownChat, ...shownGenerations].reduce((sum, run) => sum + run.steps.length, 0);
  const selectedRun = selected ? merged.find((run) => run.runId === selected.runId) : undefined;
  const selectedStep = selected && selectedRun ? selectedRun.steps.find((step) => traceStepKey(step) === selected.key) : undefined;
  const pick = (run: TraceRun, step: TraceStep): void => setSelected({ runId: run.runId, key: traceStepKey(step) });
  /** 找到这一轮对应的消息：先按 runId；老消息没有 runId，按「消息落库时刻 ≈ 回合结束时刻」兜底。 */
  const findRunNode = (run: TraceRun): HTMLElement | null => {
    const byRun = document.querySelector<HTMLElement>(`[data-run-id="${run.runId.replace(/"/g, '\\"')}"]`);
    if (byRun) return byRun;
    const endedAt = run.endedAt ? Date.parse(run.endedAt) : Number.NaN;
    if (!Number.isFinite(endedAt)) return null;
    let best: { node: HTMLElement; delta: number; user: boolean } | null = null;
    for (const el of document.querySelectorAll<HTMLElement>(".rail-entry[data-created-at]")) {
      const at = Date.parse(el.getAttribute("data-created-at") ?? "");
      if (!Number.isFinite(at)) continue;
      const delta = Math.abs(at - endedAt);
      if (delta > 10_000) continue;
      const user = el.getAttribute("data-role") === "user";
      if (!best || delta < best.delta || (delta === best.delta && user && !best.user)) best = { node: el, delta, user };
    }
    return best?.node ?? null;
  };
    const locate = (run: TraceRun): void => {
    onClose();
    window.setTimeout(() => {
      const node = findRunNode(run);
      if (!node) {
        showToast("当前对话里找不到这一轮的消息（可能不在本会话或已被删除）");
        return;
      }
      const box = node.closest<HTMLElement>(".rail-msgs");
      if (box) {
        const top = node.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - Math.max(12, (box.clientHeight - node.offsetHeight) / 2);
        box.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
      } else {
        node.scrollIntoView({ block: "center", behavior: "smooth" });
      }
      node.classList.add("trace-locate-hit");
      window.setTimeout(() => node.classList.remove("trace-locate-hit"), 1800);
    }, 90);
  };
  const visibleGeneration = shownGenerations.find((run) => run.runId === generationId) ?? shownGenerations.find((run) => run.status === "running") ?? shownGenerations[0];
  // 同一会话合成一条流水；轮次按原会话顺序编号。步按开始时刻排序，turn 步（at 为结束、ms 为整轮跨度）才能排在轮首
  const beginMs = (step: TraceStep): number => {
    const end = Date.parse(step.at);
    return Number.isFinite(end) ? end - (step.ms ?? 0) : 0;
  };
  const stepsOfRun = (run: TraceRun): TraceStep[] => [...run.steps].sort((a, b) => beginMs(a) - beginMs(b) || a.at.localeCompare(b.at));
  const sessionSteps = shownChat.flatMap(stepsOfRun);
  const roundOf = new Map(chatRuns.map((run, index) => [run.runId, index + 1]));
  // 时间轴胶囊只带 step：反查所属运行再跳行
  const runOfStep = new Map<TraceStep, TraceRun>();
  for (const run of shownChat) for (const step of run.steps) runOfStep.set(step, run);
  const attr = (value: string): string => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const jump = (run: TraceRun, step: TraceStep): void => {
    const key = traceStepKey(step);
    setSelected({ runId: run.runId, key });
    window.setTimeout(() => {
      const row = bodyRef.current?.querySelector<HTMLElement>(`[data-run-id="${attr(run.runId)}"][data-step-key="${attr(key)}"]`);
      if (!row) return;
      row.scrollIntoView({ block: "center", behavior: "smooth" });
      row.classList.add("trace-locate-hit");
      window.setTimeout(() => row.classList.remove("trace-locate-hit"), 1400);
    }, 60);
  };
  const waitingForSession = scope !== "practice" && !threadId;
  /** 打开时落到最新回合：轨迹异步到达，首次有内容才滚；之后不抢用户的手动滚动。 */
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const jumpedToLatest = useRef(false);
  useEffect(() => { jumpedToLatest.current = false; }, [threadId]);
  useEffect(() => {
    if (jumpedToLatest.current || historyLoading || !chatRuns.length) return;
    const body = bodyRef.current;
    if (!body) return;
    body.scrollTop = body.scrollHeight;
    jumpedToLatest.current = true;
  }, [chatRuns.length, historyLoading]);
  const tabs: { id: TraceTab; label: string }[] = [
    { id: "trace", label: "轨迹" },
    { id: "skills", label: "技能" },
    { id: "tools", label: "工具" }
  ];
  return (
    <div className="modal-mask" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="modal wide trace-modal" role="dialog" aria-modal="true" aria-label="运行轨迹">
        <div className="modal-head">
          <h3>运行轨迹</h3>
          <button type="button" className="icon-btn" aria-label="关闭" title="关闭" onClick={onClose}><Icon name="x" size={14} /></button>
        </div>
        <div className="trace-tabs" role="tablist" aria-label="轨迹视图">
          {tabs.map((item) => (
            <button key={item.id} id={`trace-tab-${item.id}`} type="button" role="tab" aria-selected={tab === item.id} aria-controls="trace-panel" className={`trace-tab${tab === item.id ? " active" : ""}`} onClick={() => setTab(item.id)}>{item.label}</button>
          ))}
          <span className="trace-scope" title="当前工作区">{SCOPE_LABEL[scope]}{practiceOperation ? ` · ${PRACTICE_OPERATION_LABEL[practiceOperation]}` : ""}</span>
        </div>
        <div className="modal-body" id="trace-panel" role="tabpanel" ref={bodyRef} aria-labelledby={`trace-tab-${tab}`}>
          {tab === "trace" ? (
            waitingForSession ? (
              <p className="field-note">选择一条会话后显示它的轨迹。</p>
            ) : historyLoading && !merged.length ? (
              <p className="field-note">正在读取轨迹…</p>
            ) : !chatRuns.length && !generationRuns.length ? (
              <p className="field-note">{historyError ? `轨迹读取失败：${historyError}` : "这条会话还没有对话。"}</p>
            ) : (
            <>
              {(chatRuns.length || generationRuns.length) ? (
                <div className="trace-toolbar">
                  <input
                    className="text-input trace-search"
                    type="search"
                    value={query}
                    placeholder="搜索步骤：标签、参数、返回、回复"
                    aria-label="搜索轨迹步骤"
                    onChange={(event) => setQuery(event.target.value)}
                  />
                  <label className="trace-filter-toggle" title="只留出错的步骤">
                    <input type="checkbox" checked={failedOnly} onChange={(event) => setFailedOnly(event.target.checked)} />
                    <span>只看失败</span>
                  </label>
                  {filtering ? <span className="trace-filter-count">命中 {matchedSteps} / {totalSteps} 步</span> : null}
                </div>
              ) : null}
              {filtering && !shownChat.length && !shownGenerations.length ? (
                <p className="field-note">没有匹配的步骤。</p>
              ) : (
                <div className={`trace-layout${selectedStep ? " with-inspector" : ""}`}>
                  <div className="trace-list">
                    {shownGenerations.length ? (
                      <section className="trace-generation">
                        <div className="trace-generation-head">
                          <span className="trace-run-group-label">出题记录</span>
                          <select className="select trace-generation-select" aria-label="选择出题记录" value={visibleGeneration?.runId ?? ""} onChange={(event) => setGenerationId(event.target.value)}>
                            {shownGenerations.map((run) => <option key={run.runId} value={run.runId}>{generationLabel(run)}</option>)}
                          </select>
                        </div>
                        {visibleGeneration ? (
                          <RunView
                            run={visibleGeneration}
                            selectedKey={selected?.runId === visibleGeneration.runId ? selected.key : null}
                            onSelect={pick}
                          />
                        ) : null}
                      </section>
                    ) : null}
                    {shownChat.length ? (
                      <>
                        <Timeline steps={sessionSteps} onBlock={(step) => { const run = runOfStep.get(step); if (run) jump(run, step); }} />
                        <div className="trace-steps">
                          {shownChat.map((run) => (
                            <Fragment key={run.runId}>
                              <div className="trace-round-row">
                                <span className="trace-round-label">第 {roundOf.get(run.runId) ?? 1} 轮</span>
                                <span className={`trace-dot ${run.status}`} />
                                <span className="trace-round-status">{STATUS_LABEL[run.status]}</span>
                                <span className="trace-round-line" />
                              </div>
                              {stepsOfRun(run).map((step) => {
                                const key = traceStepKey(step);
                                return (
                                  <TraceRow
                                    key={key}
                                    runId={run.runId}
                                    step={step}
                                    selected={selected?.runId === run.runId && selected.key === key}
                                    onSelect={() => pick(run, step)}
                                  />
                                );
                              })}
                            </Fragment>
                          ))}
                        </div>
                      </>
                    ) : null}
                    {historyError ? <p className="field-note">轨迹读取失败：{historyError}</p> : null}
                  </div>
                  {selectedRun && selectedStep ? (
                    <TraceInspector
                      run={selectedRun}
                      step={selectedStep}
                      canLocate={Boolean(selectedRun.threadId) && selectedRun.scene !== "practice.generate"}
                      onLocate={() => locate(selectedRun)}
                      onClose={() => setSelected(null)}
                    />
                  ) : null}
                </div>
              )}
            </>
            )
          ) : null}
          {tab === "skills" ? <SkillsView surface={surface} error={error} loading={loading} /> : null}
          {tab === "tools" ? <ToolsView surface={surface} error={error} loading={loading} /> : null}
        </div>
        <div className="modal-foot">
          <span className="modal-note">{tab === "trace" ? "当前会话 + 出题记录" : ""}</span>
          <button type="button" className="btn" onClick={onClose}>关闭</button>
        </div>
      </div>
    </div>
  );
}

const TIMELINE_LABEL: Record<TraceStep["kind"], string> = { turn: "输入", model: "模型", tool: "工具", context: "上下文" };

/** turn 步显示为「用户」（一条输入）；其余同名。 */
function kindLabel(step: TraceStep): string {
  if (step.kind === "turn") return "用户";
  if (step.kind === "model") return "模型";
  if (step.kind === "tool") return "工具";
  return step.source === "system" ? "系统" : "上下文";
}

const TIMELINE_ORDER: TraceStep["kind"][] = ["turn", "model", "tool"];

/** 步级时间轴：三类行（输入/模型/工具）；并行的工具调用叠在同一「工具」行里的子泳道。点胶囊跳到那一步。 */
function Timeline({ steps, onBlock }: { steps: TraceStep[]; onBlock: (step: TraceStep) => void }): ReactElement | null {
  const layout = useMemo(() => layoutTraceTimeline(steps), [steps]);
  const contentPx = layout ? timelineContentPx(layout.displayMs) : 0;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [pan, setPan] = useState({ left: 0, view: 0, content: 0 });
  useEffect(() => {
    const element = scrollerRef.current;
    if (!element) return;
    const sync = (): void => {
      setPan({ left: element.scrollLeft, view: element.clientWidth, content: element.scrollWidth });
    };
    sync();
    element.addEventListener("scroll", sync, { passive: true });
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => {
      element.removeEventListener("scroll", sync);
      observer.disconnect();
    };
  }, [contentPx]);
  if (!layout) return null;
  // 原生滚动条在 macOS 上是悬浮隐藏的，另画一条常驻横条（可拖动）提示并有得抓
  const scrollable = pan.content > pan.view + 1;
  const maxLeft = Math.max(1, pan.content - pan.view);
  const thumbPct = scrollable ? Math.max(8, (pan.view / pan.content) * 100) : 100;
  const thumbLeftPct = scrollable ? (pan.left / maxLeft) * (100 - thumbPct) : 0;
  const startDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const element = scrollerRef.current;
    if (!element) return;
    event.preventDefault();
    const usable = Math.max(1, element.clientWidth * (1 - thumbPct / 100));
    const startX = event.clientX;
    const startLeft = element.scrollLeft;
    const move = (ev: PointerEvent): void => {
      const next = startLeft + ((ev.clientX - startX) / usable) * maxLeft;
      element.scrollLeft = Math.max(0, Math.min(maxLeft, next));
    };
    const up = (): void => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return (
    <div className="trace-timeline" aria-label="时间概览">
      <div className="trace-timeline-span">总时长 {formatTraceDuration(layout.displayMs)}</div>
      <div className="trace-timeline-scroll" ref={scrollerRef}>
        <div className="trace-timeline-inner" style={{ width: `${contentPx}px` }}>
          {TIMELINE_ORDER.map((kind) => {
            const lanes = layout.rows.filter((row) => row.kind === kind);
            if (!lanes.length) return null;
            return (
              <div key={kind} className={`trace-timeline-row ${kind}`}>
                <span className="trace-timeline-label">{TIMELINE_LABEL[kind]}</span>
                <span className="trace-timeline-track">
                  {lanes.map((row) => (
                    <span key={row.lane} className="trace-timeline-sublane">
                      {row.blocks.map((block) => {
                        const hint = `${TIMELINE_LABEL[kind]} · ${block.step.label}${block.step.ms === undefined ? "" : ` · ${formatTraceDuration(block.step.ms)}`}`;
                        const className = `trace-timeline-block ${kind}${block.widthPct === 0 ? " point" : ""}${block.long ? " long" : ""}${block.step.status === "error" ? " error" : ""}${block.step.status === "start" ? " running" : ""}`;
                        const style = { left: `${block.leftPct}%`, width: `${block.widthPct}%` };
                        return <button key={block.key} type="button" className={`${className} pickable`} style={style} title={hint} aria-label={hint} onClick={() => onBlock(block.step as TraceStep)} />;
                      })}
                    </span>
                  ))}
                </span>
              </div>
            );
          })}
        </div>
      </div>
      {scrollable ? (
        <div className="trace-timeline-pan" role="scrollbar" aria-label="时间轴横向位置" aria-orientation="horizontal" aria-valuemin={0} aria-valuemax={Math.round(maxLeft)} aria-valuenow={Math.round(pan.left)}>
          <span className="trace-timeline-pan-thumb" style={{ width: `${thumbPct}%`, left: `${thumbLeftPct}%` }} onPointerDown={startDrag} />
        </div>
      ) : null}
    </div>
  );
}

function RunView({ run, selectedKey, onSelect }: { run: TraceRun; selectedKey?: string | null; onSelect: (run: TraceRun, step: TraceStep) => void }): ReactElement {
  const beginMs = (step: TraceStep): number => {
    const end = Date.parse(step.at);
    return Number.isFinite(end) ? end - (step.ms ?? 0) : 0;
  };
  const steps = [...run.steps].sort((a, b) => beginMs(a) - beginMs(b) || a.at.localeCompare(b.at));
  return (
    <>
      <div className="trace-run-head">
        <span className={`trace-dot ${run.status}`} />
        <span className="trace-run-scene">{sceneLabel(run.scene)}</span>
        <span className="trace-run-status">{STATUS_LABEL[run.status]}</span>
      </div>
      <Timeline steps={steps} onBlock={(step) => onSelect(run, step)} />
      <div className="trace-steps">
        {steps.map((step) => {
          const key = traceStepKey(step);
          return <TraceRow key={key} runId={run.runId} step={step} selected={selectedKey === key} onSelect={() => onSelect(run, step)} />;
        })}
      </div>
    </>
  );
}

/** 模型行折叠时先露回复的第一行；出题的 JSON 回复取标题。 */
function replyPreview(reply: string): string {
  const text = reply.trim();
  const unfenced = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  try {
    const parsed = JSON.parse(unfenced) as { title?: unknown } | null;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
      // 没有 title 就是分段里的产物段（given/solution、hidden）：摘要空着，只留段名，
      // 不要用「（JSON 输出）」这种没有信息的字占位。
      return title ? `出题：${title.slice(0, 40)}` : "";
    }
  } catch {
    // 截断的 JSON 解析不了：标题通常在正文前段，单独抽出来当预览
    const title = /"title"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(unfenced)?.[1];
    if (title) {
      try {
        return `出题：${(JSON.parse(`"${title}"`) as string).slice(0, 40)}`;
      } catch {
        return `出题：${title.slice(0, 40)}`;
      }
    }
    // 截断的 JSON 同样不占位：再往下走会把 `{"given":[{"path":"…` 原样糊到轨迹上，更难看。
    if (/^[{[]/.test(unfenced)) return "";
  }
  const line = text.split("\n").map((item) => item.trim()).find(Boolean) ?? "";
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

function TraceRow({ step, runId, selected, onSelect }: { step: TraceStep; runId: string; selected?: boolean; onSelect: () => void }): ReactElement {
  const reply = step.reply?.trim() ? step.reply : undefined;
  const attempt = step.kind === "model" && step.status === "ok" && reply && (step.detail === "首轮出题" || step.detail === "修复重出") ? step.detail : "";
  // 分段产出的帧带段名前缀（prompt-m1 / code-1 / tests-1）：标出「正在拟题面 / 正在写实现 / 正在写测试」，
  // 出题过程不再是一段黑箱，失败时也看得出卡在哪一段。
  const segment = exerciseSegmentOf(step.stepId);
  const modelLabel = [segment ? EXERCISE_SEGMENT_ACTIVE[segment] : "", attempt, reply ? replyPreview(reply) : ""].filter(Boolean).join(" · ");
  const label = step.kind === "model" && step.status === "ok" && reply && modelLabel ? modelLabel : step.label;
  const content = (
    <>
      <StepStatus step={step} />
      <span className={`trace-step-kind ${step.kind}`}>{kindLabel(step)}</span>
      <span className="trace-step-label" title={step.label}>{label}</span>
      <span className="trace-step-meta">{stepMeta(step)}</span>
      <span className="trace-chevron"><Icon name="arrowRight" size={12} /></span>
    </>
  );
  return (
    <div className={`trace-step ${step.kind}${step.status === "error" ? " error" : ""}${selected ? " selected" : ""}`} data-step-key={traceStepKey(step)} data-run-id={runId}>
      <button type="button" className="trace-step-btn" aria-pressed={Boolean(selected)} onClick={onSelect}>{content}</button>
    </div>
  );
}

function stepMatches(step: TraceStep, needle: string, failedOnly: boolean): boolean {
  if (failedOnly && step.status !== "error") return false;
  if (!needle) return true;
  return [step.label, step.detail, step.tool, step.reply, step.args, step.result, step.text, step.stepId]
    .some((value) => Boolean(value) && value!.toLowerCase().includes(needle));
}

function InspectSection({ label, text }: { label: string; text: string }): ReactElement {
  const [status, setStatus] = useState<"idle" | "copied" | "failed">("idle");
  const flash = (next: "copied" | "failed"): void => {
    setStatus(next);
    window.setTimeout(() => setStatus("idle"), 1200);
  };
  return (
    <section className="trace-inspect-section">
      <div className="trace-inspect-head">
        <span className="trace-inspect-label">{label}</span>
        <button
          type="button"
          className="trace-copy"
          onClick={() => {
            const clipboard = navigator.clipboard;
            if (!clipboard) {
              flash("failed");
              return;
            }
            void clipboard.writeText(text).then(() => flash("copied"), () => flash("failed"));
          }}
        >{status === "copied" ? "已复制" : status === "failed" ? "复制失败" : "复制"}</button>
      </div>
      <pre className="trace-inspect-text">{text}</pre>
    </section>
  );
}

function TraceInspector({ run, step, canLocate, onLocate, onClose }: { run: TraceRun; step: TraceStep; canLocate: boolean; onLocate: () => void; onClose: () => void }): ReactElement {
  const speed = step.kind === "model" && step.status === "ok" && step.outputTokens && step.ms && step.ms > 200
    ? Math.round(step.outputTokens / (step.ms / 1000))
    : undefined;
  const meta: [string, string][] = [
    ["状态", step.status === "start" ? "进行中" : step.status === "ok" ? "完成" : step.status === "error" ? "失败" : step.status === "aborted" ? "中止" : "受限"],
    ...(step.ms === undefined ? [] : [["耗时", formatTraceDuration(step.ms)] as [string, string]]),
    ...(step.round === undefined ? [] : [["轮次", `第 ${step.round} ${step.kind === "model" ? "次" : "轮"}`] as [string, string]]),
    ...(step.inputTokens === undefined ? [] : [["输入", `${step.inputTokens} tok`] as [string, string]]),
    ...(step.outputTokens === undefined ? [] : [["输出", `${step.outputTokens} tok`] as [string, string]]),
    ...(speed === undefined ? [] : [["速度", `${speed} tok/s`] as [string, string]]),
    ...(step.finishReason ? [["结束", FINISH_LABEL[step.finishReason] ?? step.finishReason] as [string, string]] : []),
    ...(step.tool ? [["工具", step.tool] as [string, string]] : []),
    ...(step.stepId ? [["步号", step.stepId] as [string, string]] : [])
  ];
  const hasRaw = Boolean(step.args || step.result || step.reply || step.text);
  return (
    <aside className="trace-inspector" aria-label="步骤详情">
      <div className="trace-inspector-head">
        <span className={`trace-step-kind ${step.kind}`}>{kindLabel(step)}</span>
        <span className="trace-inspector-title" title={step.label}>{step.label}</span>
        <button type="button" className="icon-btn" aria-label="关闭详情" title="关闭" onClick={onClose}><Icon name="x" size={12} /></button>
      </div>
      <dl className="trace-inspect-meta">
        {meta.map(([key, value]) => (
          <div key={key}><dt>{key}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      {step.text ? <InspectSection label="正文" text={step.text} /> : null}
      {step.args ? <InspectSection label="参数" text={step.args} /> : null}
      {step.result ? <InspectSection label="返回" text={step.result} /> : null}
      {step.reply ? <InspectSection label="回复" text={step.reply} /> : null}
      {step.detail ? <InspectSection label="摘要" text={step.detail} /> : null}
      {!hasRaw && !step.detail ? <p className="field-note">这一步只有状态，没有可展开的正文。</p> : null}
      <div className="trace-inspector-foot">
        {canLocate ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={onLocate}>在对话中定位</button>
        ) : (
          <span className="field-note">{run.scene === "practice.generate" ? "出题运行没有对应的对话消息。" : "这条运行没有绑定会话，无法定位。"}</span>
        )}
      </div>
    </aside>
  );
}

function StepStatus({ step }: { step: TraceStep }): ReactElement {
  if (step.status === "start") return <span className="spin trace-step-status"><Icon name="rotate" size={11} /></span>;
  const tone = step.status === "ok" ? "ok" : step.status === "aborted" ? "aborted" : step.status === "limited" ? "limited" : "error";
  return <span className={`trace-dot ${tone} trace-step-status`} />;
}

function SkillsView({ surface, error, loading }: { surface: AgentSurface | null; error: string | null; loading: boolean }): ReactElement {
  if (loading && !surface) return <p className="field-note">正在读取技能清单…</p>;
  if (error) return <p className="field-note">{error}</p>;
  if (!surface) return <p className="field-note">无法读取技能清单。</p>;
  return (
    <>
      {surface.skills.length ? (
        <section className="surface-group">
          <div className="trace-group-head"><span>已装载</span><span className="trace-count">{surface.skills.length}</span></div>
          {surface.skills.map((skill) => (
            <SurfaceRow key={skill.name} title={skill.name} subtitle={skill.description} badge={{ label: "可用", tone: "ok" }} detail={[skill.description, `目录：${skill.directory}`].join("\n")} mono />
          ))}
        </section>
      ) : (
        <>
          <p className="field-note">没有装载技能。</p>
          {surface.directories.length ? <p className="field-note">目录：{surface.directories.join("、")}</p> : null}
        </>
      )}
      {surface.skillSkipped.length ? (
        <section className="surface-group">
          <div className="trace-group-head"><span>未装载</span><span className="trace-count">{surface.skillSkipped.length}</span></div>
          {surface.skillSkipped.map((entry, index) => <SurfaceRow key={`${entry.dir}-${index}`} title={entry.dir} subtitle={entry.reason} badge={{ label: "跳过", tone: "off" }} mono />)}
        </section>
      ) : null}
    </>
  );
}
function ToolsView({ surface, error, loading }: { surface: AgentSurface | null; error: string | null; loading: boolean }): ReactElement {
  if (loading && !surface) return <p className="field-note">正在读取工具清单…</p>;
  if (error) return <p className="field-note">{error}</p>;
  if (!surface) return <p className="field-note">无法读取工具清单。</p>;
  return (
    <section className="surface-group">
      <div className="trace-group-head"><span>清单</span><span className="trace-count">{surface.tools.filter((tool) => tool.available).length} 可用</span></div>
      {surface.tools.map((tool) => <ToolRow key={tool.name} tool={tool} />)}
    </section>
  );
}

function ToolRow({ tool }: { tool: AgentToolEntry }): ReactElement {
  const badge: SurfaceBadge = tool.available
    ? tool.conditional ? { label: "按条件", tone: "warn" } : { label: "可用", tone: "ok" }
    : { label: "不可用", tone: "off" };
  const detail = [tool.description, tool.reason ?? ""].filter(Boolean).join("\n");
  return <SurfaceRow title={tool.name} subtitle={tool.description} badge={badge} detail={detail} mono />;
}

function SurfaceRow({ title, subtitle, badge, detail, mono }: { title: string; subtitle?: string; badge?: SurfaceBadge; detail?: string; mono?: boolean }): ReactElement {
  const [open, setOpen] = useState(false);
  const content = (
    <>
      <span className="surface-row-main">
        <span className={`surface-row-title${mono ? " mono" : ""}`} title={title}>{title}</span>
        {subtitle ? <span className="surface-row-sub" title={subtitle}>{subtitle}</span> : null}
      </span>
      <span className="surface-row-side">
        {badge ? <span className={`surface-badge ${badge.tone}`}>{badge.label}</span> : null}
      </span>
      {detail ? <span className={`trace-chevron${open ? " open" : ""}`}><Icon name="chevronDown" size={12} /></span> : null}
    </>
  );
  return (
    <div className="surface-row">
      {detail ? (
        <button type="button" className="surface-row-btn" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{content}</button>
      ) : (
        <div className="surface-row-btn static">{content}</div>
      )}
      {detail && open ? <div className="surface-row-detail">{detail}</div> : null}
    </div>
  );
}
