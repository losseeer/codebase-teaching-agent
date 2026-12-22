import type { AgentScope, AgentTracePayload, TraceHistory, TraceHistoryRun } from "@codebase-tutor/contract";
import { EXERCISE_SEGMENT_ACTIVE, exerciseSegmentOf, type ExerciseSegment } from "@codebase-tutor/domain";
import { TURN_TEXT_LIMIT, type JournalEvent } from "@codebase-tutor/domain";

/** journal 回合历史：按 traceId 汇总出审计线能还原的步骤；不发模型、不改任何文件。 */

const SCENE_MAP: Record<string, string> = {
  teach: "teaching.turn",
  map_chat: "map.chat",
  practice_chat: "practice.chat",
  exercise_generate: "practice.generate",
  exercise_generate_code: "practice.generate",
  exercise_llm_generate: "practice.generate"
};

/** 历史接口的工作区过滤。 */
const SCOPE_SCENES: Record<AgentScope, readonly string[]> = {
  teaching: ["teaching.turn"],
  map: ["map.chat"],
  practice: ["practice.chat", "practice.generate"]
};

/** 出题没有回合文本，靠这些事件认成一次运行；开始事件也算，避免中断后整个流程消失。 */
const GENERATION_EVENTS = new Set(["exercise_started", "exercise_generated", "exercise_declined", "exercise_aborted"]);

type HistoryStep = Omit<AgentTracePayload, "repositoryId" | "runId" | "scene" | "at" | "seq">;

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** 审计行可能在整个流程结束后才落盘；有发生时刻就按它还原每一步。 */
function occurredAt(event: JournalEvent): string {
  const value = event.payload.occurred_at;
  return typeof value === "string" && value ? value : event.at;
}

function sceneOf(events: readonly JournalEvent[]): string | undefined {
  for (const event of events) {
    const scene = event.payload.scene;
    if (typeof scene === "string" && SCENE_MAP[scene]) return SCENE_MAP[scene];
  }
  return events.some((event) => GENERATION_EVENTS.has(event.type)) ? "practice.generate" : undefined;
}

function isTurnEvent(event: JournalEvent): boolean {
  if (GENERATION_EVENTS.has(event.type)) return true;
  if (event.type === "turn_text" || event.type === "turn_aborted") return true;
  if (event.type === "loop_round" || event.type === "turn_context" || event.type === "token_usage" || event.type === "model_call") {
    return typeof event.payload.scene === "string" && Boolean(SCENE_MAP[event.payload.scene]);
  }
  return false;
}

function toolStep(event: JournalEvent): HistoryStep | undefined {
  const p = event.payload;
  switch (event.type) {
    case "file_read": {
      const path = clip(text(p.path, 200), 200);
      const denied = p.denied === true;
      const error = text(p.error, 120);
      const masked = num(p.masked) ?? 0;
      const parts = [denied ? "拒绝读取" : error || "已读取"];
      if (p.truncated === true) parts.push("截断");
      if (masked > 0) parts.push("已隐去敏感内容");
      const ms = num(p.ms);
      return { kind: "tool", status: denied || error ? "error" : "ok", stepId: event.id, tool: "read_file", label: `读取 ${text(path, 120)}`.trim(), detail: parts.join(" · "), ...(ms !== undefined ? { ms } : {}) };
    }
    case "code_search": {
      const query = clip(text(p.query, 200), 120);
      const top = text(p.top_paths, 160);
      const ms = num(p.ms);
      return { kind: "tool", status: "ok", stepId: event.id, tool: "search_code", label: `检索 ${query}`.trim(), detail: top || (num(p.hits) ? "有命中" : "无命中"), ...(ms !== undefined ? { ms } : {}) };
    }
    case "skill_read": {
      const skill = clip(text(p.skill, 120), 120);
      const found = p.found === true;
      const ms = num(p.ms);
      return { kind: "tool", status: found ? "ok" : "error", stepId: event.id, tool: "read_skill", label: `加载技能 ${skill}`.trim(), detail: found ? "已加载" : "未找到", ...(ms !== undefined ? { ms } : {}) };
    }
    case "mcp_call": {
      const server = text(p.server, 40);
      const tool = text(p.tool, 80);
      const name = server && tool ? `mcp__${server}__${tool}` : tool;
      const ok = p.ok === true;
      const masked = num(p.masked) ?? 0;
      const ms = num(p.ms);
      const parts = [ok ? "已返回" : "失败"];
      if (masked > 0) parts.push("已隐去敏感内容");
      return {
        kind: "tool", status: ok ? "ok" : "error", stepId: event.id, tool: name || "mcp__unknown", label: `调用 ${name || "外部工具"}`.trim(),
        detail: parts.join(" · "),
        ...(ms !== undefined ? { ms } : {})
      };
    }
    case "turn_asked": {
      const outcome = text(p.outcome, 20);
      if (outcome !== "asked" && outcome !== "refused") return undefined;
      const options = text(p.options, 160);
      const reason = text(p.reason, 160);
      return { kind: "tool", status: outcome === "asked" ? "ok" : "error", stepId: event.id, tool: "ask_user", label: outcome === "asked" ? "向你提问" : "提问被挡", detail: outcome === "asked" ? (options || "已提问") : (reason || "被挡") };
    }
    case "diagram_created": {
      if (p.source !== "agent") return undefined;
      return { kind: "tool", status: "ok", stepId: event.id, tool: "set_diagram", label: "修改架构图", detail: "新建" };
    }
    case "diagram_edited": {
      if (p.via !== "agent") return undefined;
      return { kind: "tool", status: "ok", stepId: event.id, tool: "set_diagram", label: "修改架构图", detail: text(p.action, 40) || "修改" };
    }
    default:
      return undefined;
  }
}

/** 请求输入快照投影成 context 步：系统提示词一段，上下文各段按 journal 记录的顺序各一步。 */
function contextStep(event: JournalEvent): HistoryStep | undefined {
  const p = event.payload;
  if (event.type === "request_header") {
    const system = text(p.system, 20_000);
    if (!system) return undefined;
    const chars = num(p.system_chars);
    return {
      kind: "context", status: "ok", stepId: event.id, source: "system", label: "系统提示词", text: system,
      ...(chars === undefined ? {} : { chars }), ...(p.system_truncated === true ? { truncated: true } : {})
    };
  }
  if (event.type === "context_injected") {
    const chars = num(p.chars);
    return {
      kind: "context", status: "ok", stepId: event.id,
      source: text(p.source, 40) || "context", label: text(p.label, 80) || "上下文", text: text(p.text, 20_000),
      ...(chars === undefined ? {} : { chars }), ...(p.truncated === true ? { truncated: true } : {})
    };
  }
  return undefined;
}

function buildRun(runId: string, events: JournalEvent[], repositoryId: string): TraceHistoryRun | undefined {
  const ordered = [...events].sort((a, b) => a.at.localeCompare(b.at));
  const scene = sceneOf(ordered);
  if (!scene || !ordered.some(isTurnEvent)) return undefined;
  const generation = scene === "practice.generate";
  const generated = ordered.find((event) => event.type === "exercise_generated");
  const declined = ordered.find((event) => event.type === "exercise_declined");
  const canceled = ordered.find((event) => event.type === "exercise_aborted");
  const turnText = ordered.find((event) => event.type === "turn_text");
  const loop = [...ordered].reverse().find((event) => event.type === "loop_round");
  const usage = [...ordered].reverse().find((event) => event.type === "token_usage");
  const invariant = ordered.find((event) => event.type === "turn_invariant" && Boolean(event.payload.failed));
  const stopped = loop?.payload.stopped_by;
  const limited = stopped === "budget" || stopped === "rounds";
  const aborted = Boolean(canceled) || ordered.some((event) => event.type === "turn_aborted") || loop?.payload.aborted === true || loop?.payload.outcome === "aborted";
  const status: TraceHistoryRun["status"] = aborted ? "aborted" : declined || loop?.payload.outcome === "failed" ? "error" : limited ? "limited" : "ok";
  const threadId = ordered.find((event) => event.sessionId)?.sessionId;
  const inputTokens = num(usage?.payload.input_tokens);
  const outputTokens = num(usage?.payload.output_tokens);
  const provider = typeof usage?.payload.provider === "string" ? usage.payload.provider : undefined;
  const reads = num(loop?.payload.tool_reads) ?? ordered.filter((event) => event.type === "file_read").length;
  const searches = num(loop?.payload.tool_searches) ?? ordered.filter((event) => event.type === "code_search").length;
  const skills = num(loop?.payload.tool_skills) ?? ordered.filter((event) => event.type === "skill_read").length;
  const external = num(loop?.payload.tool_external) ?? ordered.filter((event) => event.type === "mcp_call").length;
  const rounds = num(loop?.payload.tool_rounds);
  const question = clip(text(turnText?.payload.question, 2_000), 400);
  const answer = text(turnText?.payload.answer, TURN_TEXT_LIMIT);
  // 对话回合只有最终答复；出题按每次模型调用各回放一条，中间回合也看得到
  const turnMs = num(turnText?.payload.ms);
  const replayed: { reply?: string; detail?: string; finishReason?: string; ms?: number; at: string; stepId?: string; stage?: ExerciseSegment }[] = answer
    ? [{ reply: `${answer}${turnText?.payload.answer_truncated === true ? "…" : ""}`, at: turnText?.at ?? ordered[0].at, ...(turnMs !== undefined ? { ms: turnMs } : {}) }]
    : ordered
        .filter((event) => event.type === "exercise_model_reply")
        .map((event) => {
          const reply = text(event.payload.reply, TURN_TEXT_LIMIT);
          const detail = text(event.payload.detail, 600);
          const finishReason = typeof event.payload.finish_reason === "string" ? event.payload.finish_reason : undefined;
          const attempt = num(event.payload.attempt);
          const ms = num(event.payload.ms);
          // 自证失败会重出一版；两条最终回复都留在轨迹里，标清首轮/修复
          const note = finishReason === "stop" && attempt !== undefined ? (attempt > 1 ? "修复重出" : "首轮出题") : "";
          const shownDetail = detail ? `${detail}${event.payload.detail_truncated === true ? "…" : ""}` : note;
          // 分段产出时 step_id 带着段名（prompt-m1 / code-1 / tests-1），据此把一次出题还原成三段。
          const stepId = text(event.payload.step_id, 80) || undefined;
          const stage = exerciseSegmentOf(stepId);
          return {
            ...(reply ? { reply: `${reply}${event.payload.reply_truncated === true ? "…" : ""}` } : {}),
            ...(shownDetail ? { detail: shownDetail } : {}),
            ...(finishReason ? { finishReason } : {}),
            ...(ms !== undefined ? { ms } : {}),
            ...(stepId ? { stepId } : {}),
            ...(stage ? { stage } : {}),
            at: event.at
          };
        })
        .filter((item) => item.reply || item.detail);
  // token 是整个流程的合计；只有一条模型回合时才挂在它上面，多条时不冒充单次读数
  const showTokens = replayed.length <= 1;

  const parts: string[] = [];
  if (generation) parts.push(canceled ? "已取消出题" : generated ? "已出题" : declined ? "未出题" : "出题");
  if (rounds) parts.push(`${rounds} 轮工具`);
  if (reads) parts.push(`读 ${reads} 个文件`);
  if (searches) parts.push(`检索 ${searches} 次`);
  if (skills) parts.push(`技能 ${skills} 份`);
  if (external) parts.push(`外部 ${external} 次`);
  if (inputTokens !== undefined || outputTokens !== undefined) parts.push(`输入 ${inputTokens ?? 0} / 输出 ${outputTokens ?? 0}`);
  if (stopped === "budget") parts.push("预算到线");
  else if (stopped === "rounds") parts.push("轮次用完");
  if (invariant) parts.push("复检失守");

  const steps: AgentTracePayload[] = [];
  let seq = 0;
  const push = (step: HistoryStep & { at: string }): void => {
    steps.push({ repositoryId, runId, scene, seq: seq++, ...step });
  };
  const declineReason = declined ? text(declined.payload.reason, 400) : "";
  // model 帧与 tool 帧按发生时刻统一交错——journal 的 tool 事件本来就带 occurred_at，
  // 分两组装配会把「模型 → 工具 → 模型 → …」还原成「所有模型 + 一整坨工具」，中间态全丢。
  const timed: { at: string; step: HistoryStep }[] = [];
  const modelCalls = ordered.filter((event) => event.type === "model_call");
  if (modelCalls.length) {
    // 每次模型调用一行，逐条还原；只有最后一条成功回复挂上最终答复正文
    modelCalls.forEach((event, index) => {
      const p = event.payload;
      const outcome = text(p.outcome, 10);
      const status: "ok" | "error" | "aborted" = outcome === "error" ? "error" : outcome === "aborted" ? "aborted" : "ok";
      const toolCalls = num(p.tool_calls) ?? 0;
      const ms = num(p.ms);
      const round = num(p.round);
      const callInput = num(p.input_tokens);
      const callOutput = num(p.output_tokens);
      const finishReason = typeof p.finish_reason === "string" ? p.finish_reason : undefined;
      const last = index === modelCalls.length - 1;
      const reply = last && status === "ok" && answer ? `${answer}${turnText?.payload.answer_truncated === true ? "…" : ""}` : undefined;
      const detail = status === "error" ? "模型调用失败" : status === "aborted" ? "已停止" : toolCalls > 0 ? `本轮调用 ${toolCalls} 个工具` : undefined;
      timed.push({
        at: event.at,
        step: {
          kind: "model",
          status,
          stepId: text(p.step_id, 80) || `journal-model-${index + 1}`,
          label: status === "error" ? "模型调用失败" : status === "aborted" ? "已停止" : toolCalls > 0 ? "调用工具" : "模型回复",
          ...(reply ? { reply } : {}),
          ...(detail ? { detail } : {}),
          ...(finishReason ? { finishReason } : {}),
          ...(ms !== undefined ? { ms } : {}),
          ...(round !== undefined ? { round } : {}),
          ...(provider ? { model: provider } : {}),
          ...(callInput !== undefined ? { inputTokens: callInput } : {}),
          ...(callOutput !== undefined ? { outputTokens: callOutput } : {})
        }
      });
    });
  } else {
    const modelSteps = replayed.length ? replayed : usage ? [{ at: usage.at }] : [];
    modelSteps.forEach((item, index) => {
      timed.push({
        at: item.at,
        step: {
          kind: "model",
          status: "ok",
          stepId: item.stepId ?? (replayed.length ? `journal-model-${index + 1}` : "journal-model"),
          // 分段产出的帧用段名做标签（出题面 / 写代码 / 写测试），跟实时轨迹一致。
          label: item.stage ? EXERCISE_SEGMENT_ACTIVE[item.stage] : item.reply ? "模型回复" : item.detail ? "调用工具" : "模型回复",
          ...(item.reply ? { reply: item.reply } : {}),
          ...(item.detail ? { detail: item.detail } : {}),
          ...(item.finishReason ? { finishReason: item.finishReason } : {}),
          ...(item.ms !== undefined ? { ms: item.ms } : {}),
          ...(provider ? { model: provider } : {}),
          ...(showTokens && inputTokens !== undefined ? { inputTokens } : {}),
          ...(showTokens && outputTokens !== undefined ? { outputTokens } : {})
        }
      });
    });
  }
  for (const event of ordered) {
    if (event.type === "request_header" || event.type === "context_injected") {
      const step = contextStep(event);
      if (step) timed.push({ at: event.at, step });
      continue;
    }
    const step = toolStep(event);
    if (step) timed.push({ at: occurredAt(event), step });
  }
  timed.sort((left, right) => left.at.localeCompare(right.at));
  // 回合跨度取事件与各步起止的并集：输入轨用整轮耗时铺满，旧数据即使缺模型/工具耗时也不会塌成一个点
  const times = ordered.map((event) => Date.parse(event.at)).filter(Number.isFinite);
  let turnStart = times.length ? Math.min(...times) : 0;
  let turnEnd = times.length ? Math.max(...times) : 0;
  for (const item of timed) {
    const end = Date.parse(item.at);
    if (!Number.isFinite(end)) continue;
    const begin = end - (item.step.ms ?? 0);
    if (begin < turnStart) turnStart = begin;
    if (end > turnEnd) turnEnd = end;
  }
  const turnSpanMs = times.length ? Math.max(0, turnEnd - turnStart) : 0;
  const startedAt = times.length ? new Date(turnStart).toISOString() : ordered[0].at;
  const endedAt = times.length ? new Date(turnEnd).toISOString() : ordered[ordered.length - 1].at;
  push({
    kind: "turn",
    status,
    stepId: "journal-input",
    label: question ? text(question, 80) : generation ? "出题" : "开始处理",
    ...(question || declineReason ? { detail: question || declineReason } : {}),
    ...(provider ? { model: provider } : {}),
    at: endedAt,
    ...(turnSpanMs > 0 ? { ms: turnSpanMs } : {})
  });
  for (const item of timed) push({ ...item.step, at: item.at });

  return {
    runId,
    scene,
    ...(threadId ? { threadId } : {}),
    ...(generated && typeof generated.payload.title === "string" && generated.payload.title.trim() ? { title: generated.payload.title.trim() } : {}),
    status,
    startedAt,
    endedAt,
    ...(parts.length ? { summary: parts.join(" · ") } : {}),
    steps
  };
}

export function buildTraceHistory(events: readonly JournalEvent[], repositoryId: string, limit: number, threadId?: string, scope?: AgentScope, deletedQuestions: readonly { sessionId: string; content: string }[] = []): TraceHistory {
  const hasDeletion = events.some((event) => event.type === "message_deleted");
  const groups = new Map<string, JournalEvent[]>();
  for (const event of events) {
    if (!event.traceId) continue;
    // 缺 sessionId 的历史行不是「属于别的会话」，不能连坐丢掉：
    // 早期 journal 行没有这个字段，按会话查时它们会整批消失（实测某仓 71 个轨迹组里 60 个如此）。
    if (threadId && event.sessionId && event.sessionId !== threadId) continue;
    const list = groups.get(event.traceId);
    if (list) list.push(event);
    else groups.set(event.traceId, [event]);
  }
  const allowed = scope ? SCOPE_SCENES[scope] : undefined;
  const runs: TraceHistoryRun[] = [];
  const removedByQuestion = (event: JournalEvent): boolean => deletedQuestions.some((item) =>
    item.sessionId === event.sessionId && item.content === event.payload.question);
  for (const [runId, list] of groups) {
    if (list.some((event) => event.type === "turn_text" && removedByQuestion(event))) continue;
    const run = buildRun(runId, list, repositoryId);
    // 中断轮没落库、没有 turn_text，无法一一对应：发生过删除就清掉这些「提前结束」
    if (run?.status === "aborted" && hasDeletion) continue;
    if (run && (!allowed || allowed.includes(run.scene))) runs.push(run);
  }
  return { runs: runs.sort((a, b) => (b.endedAt ?? b.startedAt).localeCompare(a.endedAt ?? a.startedAt)).slice(0, Math.max(0, limit)) };
}
