import { currentTraceId } from "@codebase-tutor/platform";
import { threadTitleFromQuestion } from "@codebase-tutor/contract";
import type { FadedState, TutorMessage, TutorSettings, TutorSession } from "@codebase-tutor/domain";
import { defaultTutorSettings, policyFor, validateSettings } from "@codebase-tutor/domain";

import { searchCorpusFor, turnBudgetGuard } from "../orchestration/paid-turn.js";
import { externalAndSkills, recheckTurn } from "../orchestration/scoped-turn.js";
import { turnCheckpointChannel } from "../runtime/turn-checkpoint.js";
import { auditsFromResult, mcpCallPayload, modelCallPayload, recordUnfinishedTurn } from "../runtime/turn-audit.js";
import { locateThread } from "../orchestration/threads.js";
import { persistTeachingTurn, resolveTeachingState } from "../orchestration/teaching-turn.js";
import { appendPromptJournal } from "../../turn/prompt-snapshot.js";
import { threadJournalPayload } from "../orchestration/threads.js";
import { summarizeCost } from "../../cost/cost.js";
import { assembleContext } from "../../turn/context-teaching.js";
import { createSession } from "../../turn/session.js";
import { respondWithProvider } from "../../turn/run-turn.js";
import { deriveRepoLearningRecord } from "../../learner/model.js";
import { recommendSettings } from "../../learner/teaching-profile.js";
import { deriveFaded } from "../../learner/faded.js";
import { buildLearnerSnapshot } from "../../learner/snapshot.js";
import type { LlmProvider } from "../port/llm-provider.js";
import { LlmAbortedError } from "../port/llm-provider.js";
import { importer, learnerStore, lightLlm, profileMemory, profileStore } from "../../infrastructure/composition-root.js";
import { factsToolFor } from "../../infrastructure/canvas-tools.js";
import { withExercisePorts } from "../../infrastructure/exercise-ports.js";
import { dedupeFileReads, fileReadAuditPayload } from "../../source/read-file.js";
import { codeSearchAuditPayload } from "../../source/search-code.js";
import { skillReadAuditPayload } from "../../source/tools/types.js";
import { type ScopeRef, parseScopeRef, scopeAvailable, scopeTitle } from "../../source/scope-ref.js";
import { turnTextPayload } from "@codebase-tutor/domain";
import type { ImportedRepository } from "../../importer/importer.js";
import type { ScopedTurnStream } from "./chat.js";

/**
  教学会话的建立、读取与回合（SSE）。
  检查都在 `prepare*` 里跑完，切流之后只抛错。
  `sessionId` 即 `chat_session` 的线程 id；URL 不带 repositoryId，挂载由用例补做。
*/
export type TeachingFailure =
  | { kind: "repository-missing"; message: string; reason: string }
  | { kind: "session-missing" }
  | { kind: "session-invalid" }
  | { kind: "scope-format" }
  | { kind: "scope-empty" }
  | { kind: "scope-gone" };

export type TeachingResult<T> = { ok: true; value: T } | { ok: false; failure: TeachingFailure };

type TeachingRejection = Exclude<TeachingFailure, { kind: "repository-missing" }>["kind"];

const fail = (kind: TeachingRejection): TeachingResult<never> => ({ ok: false, failure: { kind } });

const mountFailed = (result: { ok: false; message: string; reason: string }): TeachingResult<never> => ({ ok: false, failure: { kind: "repository-missing", message: result.message, reason: result.reason } });

/** 创建教学会话线程，并返回首屏上下文。 */
export function createTeachingSession(input: {
  repositoryId?: string;
  scopeRef?: string;
  settings?: Partial<TutorSettings>;
}): TeachingResult<{
  session: TutorSession;
  recommendedSettings: ReturnType<typeof recommendSettings>;
  faded: FadedState;
  policy: ReturnType<typeof policyFor>;
  context: string;
}> {
  const mounted = importer.ensureMounted(input.repositoryId ?? "");
  if (!mounted.ok) return mountFailed(mounted);
  const repository = mounted.repository;
  const scope = parseScopeRef(input.scopeRef ?? "");
  if (!scope) return fail("scope-format");
  if (!scopeAvailable(scope, repository.index)) return fail("scope-empty");
  const explicit = Boolean(input.settings && Object.keys(input.settings).length);
  const events = repository.audit.read();
  const record = deriveRepoLearningRecord(repository.index.repositoryId, events);
  const recommended = recommendSettings(record.mastery);
  const settings = explicit
    ? validateSettings({ ...defaultTutorSettings, ...input.settings })
    : recommended.settings;
  const session = createSession(repository.index.repositoryId, scope.ref, settings);
  // 会话 id 原样作为线程 id 落库
  const thread = repository.chatStore.createThread({ repositoryId: repository.index.repositoryId, scope: "teach", id: session.id, scopeRef: scope.ref, title: scopeTitle(scope) });
  repository.chatStore.saveThreadState(session.id, { settings: session.settings });
  const journal = repository.audit;
  journal.append("session_created", threadJournalPayload(thread, "created"), session.id);
  return {
    ok: true,
    value: {
      session,
      recommendedSettings: recommended,
      faded: deriveFaded(events),
      policy: policyFor(session.settings),
      context: assembleContext({ scope, policy: policyFor(session.settings), history: [], repositoryPath: repository.path, index: repository.index, analysis: repository.analysis })
    }
  };
}

/** 按线程 id 读取会话。 */
export function readTeachingSession(sessionId: string): TeachingResult<{ session: TutorSession }> {
  const session = resolveTeachingState(sessionId);
  return session ? { ok: true, value: { session } } : fail("session-missing");
}

/** 单独更新教学档位：与发消息解耦，避免删除消息后重新读会话时被旧档位覆盖。 */
export function updateTeachingSettingsUseCase(sessionId: string, patch: Partial<TutorSettings>): TeachingResult<{ settings: TutorSettings }> {
  const session = resolveTeachingState(sessionId);
  const located = locateThread(sessionId);
  if (!session || !located) return fail("session-missing");
  const settings = validateSettings({ ...session.settings, ...patch });
  importer.chatStore(located.repositoryPath).saveThreadState(sessionId, { settings });
  return { ok: true, value: { settings } };
}

/** 回合发起前备好的输入。 */
export interface PreparedTeachingTurn {
  repository: ImportedRepository;
  session: TutorSession;
  scope: ScopeRef;
  question: string;
  /** 注入 system prompt 的紧凑学习快照；不含教学档位。 */
  learnerSnapshot: string;
  /** 跨仓库的用户画像；空画像为 undefined。 */
  profile?: string;
}

/** 回合发起前的校验与装配。 */
export async function prepareTeachingTurn(sessionId: string, input: { content?: string; settings?: Partial<TutorSettings> }): Promise<TeachingResult<PreparedTeachingTurn>> {
  const current = resolveTeachingState(sessionId);
  const question = input.content?.trim();
  if (!current || !question) return fail("session-invalid");
  const mounted = importer.ensureMounted(current.repositoryId);
  if (!mounted.ok) return mountFailed(mounted);
  const repository = mounted.repository;
  const scope = parseScopeRef(current.scopeRef);
  if (!scope || !scopeAvailable(scope, repository.index)) return fail("scope-gone");
  // 新会话的标题先取教学域；首问落下后改成用户原话的前 5 字
  if (!current.messages.length) {
    const thread = repository.chatStore.getThread(sessionId);
    const title = threadTitleFromQuestion(question);
    if (thread && title && thread.title === scopeTitle(scope)) repository.chatStore.renameThread(sessionId, title);
  }
  const settings = validateSettings({ ...current.settings, ...input.settings });
  const events = repository.audit.read();
  const reviews = await withExercisePorts(repository.handle, (ports) => ports.progress.list());
  const dueReviews = reviews.filter((schedule) => schedule.dueAt <= new Date().toISOString()).length;
  const record = deriveRepoLearningRecord(repository.index.repositoryId, events, dueReviews);
  const topicLabels = Object.fromEntries(learnerStore.listTopics().map((topic) => [topic.id, topic.label]));
  return {
    ok: true,
    value: {
      repository,
      session: { ...current, settings },
      scope,
      question,
      learnerSnapshot: buildLearnerSnapshot({ record, events, topicLabels }),
      profile: profileStore.profileForPrompt()
    }
  };
}

/** 回合收尾的载荷：done 帧除 `type` 之外的字段。 */
export type TeachingTurnOutcome = {
  session: TutorSession;
  message: TutorMessage;
  policy: ReturnType<typeof policyFor>;
  cost: ReturnType<typeof summarizeCost>;
  provider: string;
};

/** 跑一个教学回合，返回 done 帧的载荷。 */
export async function runTeachingTurn(turn: PreparedTeachingTurn, provider: LlmProvider, stream: ScopedTurnStream, monthlyBudgetUsd: number): Promise<TeachingTurnOutcome> {
  const { repository, session, scope, question } = turn;
  // 与架构全景同一条读取快照：静态产物查询（query_facts）走 pin 住的库，回合结束即释放
  const overlayDatabase = repository.handle.pin();
  const journal = repository.audit;
  const outcome = await respondWithProvider(session, scope, question, provider, undefined, repository.path, {
    learnerSnapshot: turn.learnerSnapshot,
    profile: turn.profile,
    index: repository.index,
    analysis: repository.analysis,
    search: searchCorpusFor(repository),
    facts: factsToolFor(repository, overlayDatabase),
    checkpoint: turnCheckpointChannel({ repositoryPath: repository.path, threadId: session.id, scene: "teaching.turn" }),
    budgetGuard: turnBudgetGuard(repository.handle),
    trace: {
      repositoryId: repository.index.repositoryId, threadId: session.id, prompt: question,
      onRequest: (header) => appendPromptJournal(journal, session.id, { scene: "teach", model: provider.modelVersion, header })
    },
    onModelCall: (call) => journal.append("model_call", modelCallPayload(call), session.id),
    onProgress: (progress) => stream.send({ type: "progress", payload: progress }),
    ...(await externalAndSkills(lightLlm())),
    ...(stream.signal ? { signal: stream.signal } : {})
  }).finally(() => repository.handle.unpin());
  // 末次返回之后才到达的中止不会抛错，这里按作废收尾
  if (stream.signal?.aborted) {
    recordUnfinishedTurn({ repositoryPath: repository.path, repositoryId: repository.index.repositoryId, scene: "teach", provider: provider.modelVersion, outcome: "aborted", threadId: outcome.session.id, audits: auditsFromResult(outcome) });
    throw new LlmAbortedError();
  }
  // 复检先于落库与回放，正文三处同源
  outcome.assistant.content = recheckTurn({
    repository,
    journal,
    sessionId: outcome.session.id,
    scene: "teach",
    question,
    answer: outcome.assistant.content,
  }).answer;
  const runId = currentTraceId() ?? undefined;
  persistTeachingTurn(repository.chatStore, repository.index.repositoryId, scope.ref, scopeTitle(scope), outcome.session.id, [
    { role: "user", content: question, ...(runId ? { runId } : {}) },
    { role: "assistant", content: outcome.assistant.content, ...(runId ? { runId } : {}) }
  ], { settings: outcome.session.settings });
  // 端点回报 usage 时才记 token_usage
  if (outcome.usage) journal.append("token_usage", { input_tokens: outcome.usage.inputTokens, output_tokens: outcome.usage.outputTokens, cache_hit_tokens: outcome.usage.promptCacheHitTokens ?? null, provider: outcome.provider, scene: "teach" }, session.id);
  journal.append("turn_text", turnTextPayload("teach", question, outcome.assistant.content, outcome.modelMs), session.id);
  // 画像主要由 agent 维护：回合落库后异步提炼一条长期记忆，失败不影响本轮回放
  void profileMemory.rememberProfileMemory({ question, answer: outcome.assistant.content, provider });
  for (const read of dedupeFileReads(outcome.fileReads ?? [])) {
    journal.append("file_read", fileReadAuditPayload(read), session.id);
  }
  for (const search of outcome.codeSearches ?? []) {
    journal.append("code_search", codeSearchAuditPayload(search), session.id);
  }
  for (const call of outcome.mcpCalls ?? []) journal.append("mcp_call", mcpCallPayload(call), session.id);
  for (const skill of outcome.skillReads ?? []) journal.append("skill_read", skillReadAuditPayload(skill), session.id);
  journal.append("loop_round", {
    scene: "teach",
    tool_rounds: outcome.toolRounds ?? 0,
    tool_reads: (outcome.fileReads ?? []).length,
    tool_searches: (outcome.codeSearches ?? []).length,
    tool_external: (outcome.mcpCalls ?? []).length,
    tool_skills: (outcome.skillReads ?? []).length,
    ...(outcome.resumedFromRound === undefined ? {} : { resumed_from_round: outcome.resumedFromRound }),
    ...(outcome.stoppedBy === undefined ? {} : { stopped_by: outcome.stoppedBy })
  }, session.id);
  journal.append("turn_context", { scene: "teach", conversation_folded: outcome.conversation.foldedMessages, conversation_recalled: outcome.conversation.recalledMessages }, session.id);
  return {
    session: outcome.session,
    message: outcome.assistant,
    policy: policyFor(session.settings),
    cost: summarizeCost(repository.path, monthlyBudgetUsd, session.id),
    provider: outcome.provider
  };
}
