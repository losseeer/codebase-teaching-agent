import type { Exercise } from "@codebase-tutor/domain";
import type { ScopedStreamFrame, TurnScene } from "@codebase-tutor/contract";

import type { AskFacet } from "../../source/ask-user.js";
import type { LlmProvider } from "../port/llm-provider.js";
import { LlmAbortedError } from "../port/llm-provider.js";
import { factsToolFor, setDiagramToolFor } from "../../infrastructure/canvas-tools.js";
import { searchCorpusFor, turnBudgetGuard } from "../orchestration/paid-turn.js";
import { turnCheckpointChannel } from "../runtime/turn-checkpoint.js";
import { auditsFromResult, modelCallPayload, recordUnfinishedTurn } from "../runtime/turn-audit.js";
import { dedupeFileReads, fileReadAuditPayload } from "../../source/read-file.js";
import { skillReadAuditPayload } from "../../source/tools/types.js";
import { abortTurn } from "../runtime/turn-registry.js";
import {
  ASK_STREAK_LIMIT,
  consecutiveAskedTurns,
  externalAndSkills,
  finishMapChatTurn,
  persistScopedTurn,
  recheckTurn,
  scopedThread,
  scopedThreadTurn,
  settleStaleAsks,
  skillsForTurn,
  threadScopedHistory
} from "../orchestration/scoped-turn.js";
import { type MapChatProgress, type ScopedChatResult, type ScopedChatTurn, mapChat, practiceChat } from "../../turn/run-turn.js";
import { PRACTICE_FACE_PLAN } from "../../exercises/turn-faces.js";
import { turnTextPayload } from "@codebase-tutor/domain";
import { appendPromptJournal } from "../../turn/prompt-snapshot.js";
import { REPOSITORY_NOT_MOUNTED, lightLlm, repositoryOr404 } from "../../infrastructure/composition-root.js";
import { traceEngine } from "@codebase-tutor/platform";
import { profileStore } from "../../infrastructure/composition-root.js";
import { isExerciseGraded } from "../../exercises/graded-registry.js";

/**
  架构全景与练习答疑两个对话用例，以及带外的「停止生成」。
  能回干净 JSON 的检查都在流开始之前跑完，之后的失败只能变成流里的一帧。
  用例只依赖写过程事件的函数与中止信号。
*/
export type ChatFailure =
  | "repository-missing"
  | "content-empty"
  | "thread-missing"
  | "exercise-context-missing"
  | "exercise-thread-mismatch"
  | "exercise-missing"
  | "turn-not-in-flight";

export type ChatResult<T> = { ok: true; value: T } | { ok: false; failure: ChatFailure };

const fail = (failure: ChatFailure): { ok: false; failure: ChatFailure } => ({ ok: false, failure });

/** 回合的结果：外层据此拼 done 帧。 */
export type ScopedTurnOutcome = Pick<ScopedChatResult, "reply" | "provider" | "interrupted" | "asked"> & {
  /** 这一回合真的画/改过的图；中断的回合也给。 */
  diagram?: { id: string; name: string };
};

/** 已经打开的那条流：写帧与中止信号由传输层给。 */
export interface ScopedTurnStream {
  send: (frame: ScopedStreamFrame) => void;
  signal?: AbortSignal;
}

/** 停止生成的带外入口，只由用户点击触发，断线不算停止。 */
export function stopTurn(turnId: unknown): ChatResult<{ scene: TurnScene }> {
  const stopped = abortTurn(turnId);
  if (!stopped.aborted) return fail("turn-not-in-flight");
  traceEngine("turn_stop", { scene: stopped.scene, turn_id: stopped.turnId, waited_ms: stopped.waitedMs });
  return { ok: true, value: { scene: stopped.scene } };
}

/** 一个回合带给模型的提问与历史，trim 在 prepare 里做一次。 */
export interface PreparedTurn {
  question: string;
  threadId?: string;
  history: ScopedChatTurn[];
}

/** map-chat 发起前检查：仓是否挂载、这一句有没有内容、线程是否还活着。 */
export function prepareMapChat(repositoryId: string, input: { content?: string; threadId?: string }): ChatResult<PreparedTurn> {
  // 只读已挂载对象，不在请求里再挂一次
  const repository = repositoryOr404(repositoryId);
  if (!repository) return fail("repository-missing");
  const question = input.content?.trim();
  if (!question) return fail("content-empty");
  const turn = scopedThreadTurn(repository, input.threadId, "map");
  if (!turn) return fail("thread-missing");
  return { ok: true, value: { question, ...turn } };
}

/** map-chat 流式这一次：SSE 已开好，这里负责发起调用、中止判定与收尾。 */
export async function runMapChat(
  repositoryId: string,
  turn: PreparedTurn,
  input: { scopePaths?: string[]; path?: string; diagramId?: string; resumeAsk?: string },
  provider: LlmProvider,
  stream: ScopedTurnStream
): Promise<ScopedTurnOutcome> {
  const repository = repositoryOr404(repositoryId);
  if (!repository) throw new Error(REPOSITORY_NOT_MOUNTED);
  const overlayDatabase = repository.handle.pin();
  const threadJournal = repository.audit;
  try {
    // 发起前结算这条线程上不会再被回答的提问
    settleStaleAsks(repository, threadJournal, turn.threadId, input.resumeAsk);
    const threadEvents = repository.audit.read().filter((event) => event.sessionId === turn.threadId);
    // 用户刚回答过就是澄清链的正常延续，不受「连续追问」上限约束；上限只防模型自问自答不交付。
    const askGiven = !(input.scopePaths?.length || input.path)
      && (Boolean(input.resumeAsk) || consecutiveAskedTurns(threadEvents) < ASK_STREAK_LIMIT);
    let writtenDiagram: { id: string; name: string } | undefined;
    const result = await mapChat({
      profile: profileStore.profileForPrompt(),
      repoPath: repository.path, analysis: repository.analysis, scopePaths: input.scopePaths, path: input.path, content: turn.question, history: turn.history, provider,
      search: searchCorpusFor(repository),
      // 认领的那一句必须带 resume 进循环
      ...(input.resumeAsk
        ? { ask: { facets: askGiven ? (["range", "goal"] as AskFacet[]) : [], resume: { toolCallId: input.resumeAsk, answer: turn.question } } }
        : askGiven ? { ask: { facets: ["range", "goal"] as AskFacet[] } } : {}),
      threadId: turn.threadId,
      trace: {
        repositoryId: repository.index.repositoryId, ...(turn.threadId ? { threadId: turn.threadId } : {}), prompt: turn.question,
        onRequest: (header) => appendPromptJournal(threadJournal, turn.threadId, { scene: "map_chat", model: provider.modelVersion, header })
      },
      onModelCall: (call) => threadJournal.append("model_call", modelCallPayload(call), turn.threadId),
      onProgress: (progress: MapChatProgress) => stream.send(progress),
      diagram: setDiagramToolFor(repository, overlayDatabase, turn.threadId, input.diagramId, (diagram) => { writtenDiagram = diagram; }),
      facts: factsToolFor(repository, overlayDatabase),
      // 同一线程同一问题从这里续跑
      checkpoint: turnCheckpointChannel({ repositoryPath: repository.path, threadId: turn.threadId ?? "", scene: "map.chat", ...(turn.threadId ? {} : { enabled: false }) }),
      budgetGuard: turnBudgetGuard(repository.handle),
      ...(await externalAndSkills(lightLlm())),
      ...(stream.signal ? { signal: stream.signal } : {})
    });
    // 中止晚于最后一次调用时，这一轮照样作废
    if (stream.signal?.aborted) {
      recordUnfinishedTurn({ repositoryPath: repository.path, repositoryId: repository.index.repositoryId, scene: "map_chat", provider: provider.modelVersion, outcome: "aborted", threadId: turn.threadId, audits: auditsFromResult(result) });
      throw new LlmAbortedError();
    }
    finishMapChatTurn(repository, provider, turn.threadId, turn.question, result);
    return {
      reply: result.reply,
      provider: result.provider,
      ...(result.interrupted ? { interrupted: result.interrupted } : {}),
      ...(result.asked ? { asked: result.asked } : {}),
      ...(writtenDiagram ? { diagram: writtenDiagram } : {})
    };
  } finally {
    repository.handle.unpin();
  }
}

/** 归属核对过、还没拿到题面与历史的那一段。 */
export interface CheckedPracticeChat {
  question: string;
  exerciseId: string;
  threadId?: string;
  /** 请求里带了「讲解模式」：装题时再按「这题交过没有」确认。 */
  explainMode?: boolean;
}

/** 题与历史都在了，可以发起调用。 */
export type PracticeTurn = PreparedTurn & { exercise: Exercise; explainMode: boolean };

/** 练习答疑发起前的归属核对：仓、内容、练习上下文、线程归属与线程绑的题。 */
export function preparePracticeChat(repositoryId: string, input: { content?: string; threadId?: string; exerciseId?: string; explainMode?: boolean }): ChatResult<CheckedPracticeChat> {
  const repository = repositoryOr404(repositoryId);
  if (!repository) return fail("repository-missing");
  const question = input.content?.trim();
  if (!question) return fail("content-empty");
  if (!input.exerciseId) return fail("exercise-context-missing");
  const thread = input.threadId ? scopedThread(repository, input.threadId, "practice") : undefined;
  if (input.threadId && !thread) return fail("thread-missing");
  if (thread?.exerciseId && thread.exerciseId !== input.exerciseId) return fail("exercise-thread-mismatch");
  return { ok: true, value: { question, exerciseId: input.exerciseId, ...(thread ? { threadId: thread.id } : {}), ...(input.explainMode ? { explainMode: true } : {}) } };
}

/** 取题面与历史；排在发起闸门之后。 */
export function loadPracticeExercise(repositoryId: string, prepared: CheckedPracticeChat): ChatResult<PracticeTurn> {
  const repository = repositoryOr404(repositoryId);
  if (!repository) return fail("repository-missing");
  const database = repository.handle.pin();
  let stored: { exercise: Exercise } | undefined;
  try {
    stored = database.exercises.byId<{ exercise: Exercise }>(repository.index.repositoryId, prepared.exerciseId);
  } finally {
    repository.handle.unpin();
  }
  if (!stored) return fail("exercise-missing");
  // 讲解模式只在这题刚判过分时成立：请求里的开关不作凭据。
  const explainMode = prepared.explainMode === true && isExerciseGraded(repository.index.repositoryId, prepared.exerciseId);
  return { ok: true, value: { ...prepared, explainMode, ...threadScopedHistory(repository.chatStore, prepared.threadId), exercise: stored.exercise } };
}

/** 练习答疑这一次：与 map-chat 同一条 SSE 协议。 */
export async function runPracticeChat(repositoryId: string, turn: PracticeTurn, provider: LlmProvider, stream: ScopedTurnStream): Promise<ScopedTurnOutcome> {
  const repository = repositoryOr404(repositoryId);
  if (!repository) throw new Error(REPOSITORY_NOT_MOUNTED);
  // 答疑除文件读取外只开技能；与能力清单共用同一份计划。
  const skills = PRACTICE_FACE_PLAN.chat.skills ? skillsForTurn() : undefined;
  const journal = repository.audit;
  const result = await practiceChat({
    profile: profileStore.profileForPrompt(),
    repoPath: repository.path, exercise: turn.exercise, content: turn.question, history: turn.history, provider, explainMode: turn.explainMode,
    ...(turn.threadId ? { threadId: turn.threadId } : {}),
    trace: {
      repositoryId: repository.index.repositoryId, ...(turn.threadId ? { threadId: turn.threadId } : {}), prompt: turn.question,
      onRequest: (header) => appendPromptJournal(journal, turn.threadId, { scene: "practice_chat", model: provider.modelVersion, header })
    },
    onModelCall: (call) => journal.append("model_call", modelCallPayload(call), turn.threadId),
    ...(skills ? { skills } : {}),
    onProgress: (progress: MapChatProgress) => stream.send(progress),
    ...(stream.signal ? { signal: stream.signal } : {})
  });
  if (stream.signal?.aborted) {
    recordUnfinishedTurn({ repositoryPath: repository.path, repositoryId: repository.index.repositoryId, scene: "practice_chat", provider: provider.modelVersion, outcome: "aborted", ...(turn.threadId ? { threadId: turn.threadId } : {}), audits: auditsFromResult(result) });
    throw new LlmAbortedError();
  }
  // 运行期复检先于落库与回放
  result.reply = recheckTurn({ repository, journal, ...(turn.threadId ? { sessionId: turn.threadId } : {}), scene: "practice_chat", question: turn.question, answer: result.reply }).answer;
  persistScopedTurn(repository.chatStore, "practice_chat", turn.threadId, turn.question, result.reply);
  if (result.usage) journal.append("token_usage", {
    input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens,
    cache_hit_tokens: result.usage.promptCacheHitTokens ?? null, provider: provider.modelVersion, scene: "practice_chat"
  }, turn.threadId);
  // found 为 false 的技能读取也入账
  for (const skill of result.skillReads ?? []) journal.append("skill_read", skillReadAuditPayload(skill), turn.threadId);
  for (const read of dedupeFileReads(result.fileReads ?? [])) journal.append("file_read", fileReadAuditPayload(read), turn.threadId);
  // 练习答疑不写 loop_round；技能与文件读取分别记在 skill_read / file_read
  journal.append("turn_context", { scene: "practice_chat", conversation_folded: result.conversation.foldedMessages, conversation_recalled: result.conversation.recalledMessages }, turn.threadId);
  journal.append("turn_text", turnTextPayload("practice_chat", turn.question, result.reply, result.modelMs), turn.threadId);
  return { reply: result.reply, provider: result.provider };
}
