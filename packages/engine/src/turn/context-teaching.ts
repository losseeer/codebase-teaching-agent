import type { RepositoryAnalysis, RepositoryIndex, TeachingPolicy, TutorMessage } from "@codebase-tutor/domain";

import { callNeighborhoodSection } from "@codebase-tutor/analysis";
import { CONTEXT_SHARE, contextShare, contextShareLines } from "../adapter/outbound/llm/context-window.js";
import { type ConversationTurn, renderConversation } from "../adapter/outbound/llm/conversation.js";
import { sliceExcerpt } from "../source/excerpt.js";
import { scopeFiles, type ScopeRef } from "../source/scope-ref.js";
import type { EgressCollector } from "../adapter/outbound/security/egress-log.js";
import type { PromptSegment } from "./prompt-snapshot.js";

const EXCERPT_BEFORE = 7;
const EXCERPT_AFTER = 10;
const MAX_EXCERPTS = 3;
const MAX_SCOPE_FILES = 60;
/** 预算分配留白（字符）。 */
const BUDGET_MARGIN = 200;
/* 下面几档都按上下文窗口份额派生；窗口是唯一手填的数。 */
const maximumCharactersCap = () => contextShare(CONTEXT_SHARE.teachingContext);
/** 单个符号摘录的行数上限：超出只取符号开头。 */
const symbolLineCap = () => contextShareLines(CONTEXT_SHARE.symbolLines);
const excerptBlockCap = () => contextShare(CONTEXT_SHARE.excerptBlock);
/** 对话预算里为源码摘录留出的字数。 */
const excerptReserve = () => contextShare(CONTEXT_SHARE.anchorExcerpts);

/** 有界教学上下文：教学域 + 调用邻接 + 锚点摘录 + 对话历史，总量受 `maximumCharacters` 约束。 */
export interface TeachingContextInput {
  scope: ScopeRef;
  policy: TeachingPolicy;
  history: TutorMessage[];
  /** 本轮提问：历史被折叠时按它从折叠段里找回被引用的那几条。 */
  query?: string;
  repositoryPath?: string;
  index?: RepositoryIndex;
  /** 依赖图：提供时注入调用关系，只给路径清单不给源码。 */
  analysis?: RepositoryAnalysis;
  maximumCharacters?: number;
  /** 源码摘录的出网登记收集器。 */
  egress?: EgressCollector;
  /** 折叠与找回的条数写回这里。 */
  conversationAudit?: { foldedMessages: number; recalledMessages: number };
}

/** 丢掉 `system` 位，只留学习者与导师两类。 */
function learnerTurns(history: TutorMessage[]): ConversationTurn[] {
  return history.flatMap((message) => (message.role === "system" ? [] : [{ role: message.role, content: message.content }]));
}

export interface TeachingContextParts {
  parts: PromptSegment[];
  text: string;
}

/** 同 assembleContext，但把拼进去的每一段按来源拆开返回（轨迹要逐段记）。 */
export function assembleContextParts(input: TeachingContextInput): TeachingContextParts {
  const maximumCharacters = input.maximumCharacters ?? maximumCharactersCap();
  const { scope, policy } = input;
  const files = input.index ? scopeFiles(scope, input.index) : [];
  const listed = files.slice(0, MAX_SCOPE_FILES).map((file) => file.path);
  const head: PromptSegment[] = [
    { source: "scope", label: "教学域", text: `当前教学域: ${scope.kind === "file" ? "文件" : "目录"} ${scope.path}` }
  ];
  if (scope.kind === "dir") {
    head.push({
      source: "files",
      label: "目录内文件",
      text: `目录内已分析文件（${files.length}）：\n${listed.join("\n") || "（空）"}${files.length > MAX_SCOPE_FILES ? `\n…其余 ${files.length - MAX_SCOPE_FILES} 个未列出` : ""}`
    });
  }
  head.push({ source: "rules", label: "约束", text: `风格约束: ${policy.constraints.join("；")}` });
  if (input.analysis && files[0]) {
    const neighborhood = callNeighborhoodSection(input.analysis, files[0].path);
    if (neighborhood) head.push({ source: "neighborhood", label: "调用邻接", text: neighborhood });
  }
  const headCharacters = head.map((segment) => segment.text).join("\n\n").length;
  const conversationBudget = Math.max(0, maximumCharacters - headCharacters - excerptReserve() - BUDGET_MARGIN);
  const block = renderConversation({
    turns: learnerTurns(input.history),
    query: input.query ?? "",
    usedCharacters: headCharacters,
    budgetCharacters: conversationBudget,
    labels: { user: "学习者", assistant: "导师" }
  });
  if (input.conversationAudit) {
    input.conversationAudit.foldedMessages = block.foldedMessages;
    input.conversationAudit.recalledMessages = block.recalledMessages;
  }
  const conversation = block.text.trimEnd();
  const excerptBudget = Math.max(0, maximumCharacters - headCharacters - conversation.length - BUDGET_MARGIN);
  const excerpts = input.repositoryPath ? sourceExcerpts(input.repositoryPath, files.map((file) => file.path), excerptBudget, input.egress) : "";
  const parts: PromptSegment[] = [...head];
  if (excerpts) parts.push({ source: "excerpt", label: "源码摘录", text: excerpts });
  if (conversation) parts.push({ source: "history", label: "对话历史", text: conversation });
  const joined = parts.map((segment) => segment.text).join("\n\n");
  if (joined.length > maximumCharacters) {
    const text = `${joined.slice(0, maximumCharacters)}\n…（上下文超出 ${maximumCharacters} 字符上限已截断）`;
    return { parts: [{ source: "context", label: "上下文", text, truncated: true }], text };
  }
  return { parts, text: joined };
}

export function assembleContext(input: TeachingContextInput): string {
  return assembleContextParts(input).text;
}

function sourceExcerpts(repositoryPath: string, paths: string[], budget: number, egress?: EgressCollector): string {
  const selected = paths.slice(0, MAX_EXCERPTS);
  if (!selected.length) return "";
  if (budget < BUDGET_MARGIN) {
    return `源码摘录：超出上下文预算已省略（${selected.join("、")}），需要时继续读。`;
  }
  const perBlock = Math.min(excerptBlockCap(), Math.floor(budget / selected.length));
  const blocks: string[] = [];
  for (const path of selected) {
    const slice = sliceExcerpt(repositoryPath, { path, line: 1 }, { before: EXCERPT_BEFORE, after: EXCERPT_AFTER, maxSymbolLines: symbolLineCap(), maxChars: perBlock });
    if (!slice) continue;
    const numbered = slice.lines.map((item) => `${item.line}: ${item.text}`).join("\n");
    const note = slice.truncated ? `\n…（摘录已截断，符号到第 ${slice.symbolEnd ?? slice.to} 行；需要其余部分继续读）` : "";
    egress?.push({ kind: "anchor-excerpt", path: slice.path, from: slice.from, to: slice.to, text: numbered, masked: slice.masked, truncated: slice.truncated || undefined });
    blocks.push(`--- ${slice.path}:${slice.from}-${slice.to} ---\n${numbered}${note}`);
  }
  return blocks.length ? `源码摘录（文件开头的真实代码）:\n${blocks.join("\n")}` : "";
}
