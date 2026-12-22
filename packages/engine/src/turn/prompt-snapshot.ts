import { hash } from "@codebase-tutor/platform";

import type { AuditSink } from "../application/port/audit-sink.js";

/** 一段模型可见输入：source 是稳定机器名，label 给人看。 */
export interface PromptSegment {
  source: string;
  label: string;
  text: string;
  /** 拼装阶段就截过（例如上下文超上限整体截断）。 */
  truncated?: boolean;
}

/** 一轮请求的输入快照：系统提示词 + 用户消息分段（按序以空行拼接即 user 文本）。 */
export interface PromptRequest {
  system: string;
  segments: PromptSegment[];
}

/** 请求定稿后回调给调用方：system 已含工具索引，tools 是发给模型的工具名。 */
export interface PromptHeader {
  system: string;
  tools: string[];
  segments: PromptSegment[];
}

const SEGMENT_LIMIT = 16_000;
const TURN_LIMIT = 48_000;

export function renderPromptUser(segments: readonly PromptSegment[]): string {
  return segments.filter((segment) => segment.text).map((segment) => segment.text).join("\n\n");
}

function clipText(text: string, budget: number): { text: string; truncated: boolean } {
  if (text.length <= budget) return { text, truncated: false };
  if (budget <= 0) return { text: "", truncated: true };
  return { text: `${text.slice(0, budget)}…`, truncated: true };
}

export function requestHeaderPayload(input: { scene: string; model: string; system: string; tools: readonly string[] }): Record<string, string | number | boolean> {
  const system = clipText(input.system, SEGMENT_LIMIT);
  return {
    scene: input.scene,
    model: input.model,
    system: system.text,
    system_chars: input.system.length,
    system_hash: hash(input.system),
    system_truncated: system.truncated,
    tools: input.tools.join(","),
    tools_hash: hash(input.tools.join("\n"))
  };
}

export function contextInjectedPayload(input: { scene: string; index: number; segment: PromptSegment; budget: number }): Record<string, string | number | boolean> {
  const text = clipText(input.segment.text, input.budget);
  return {
    scene: input.scene,
    index: input.index,
    source: input.segment.source,
    label: input.segment.label,
    text: text.text,
    chars: input.segment.text.length,
    hash: hash(input.segment.text),
    truncated: Boolean(input.segment.truncated) || text.truncated
  };
}

/** 把一轮请求的头部与各段输入写进 journal（先写头部，再按顺序写段）。 */
export function appendPromptJournal(audit: AuditSink, sessionId: string | undefined, input: { scene: string; model: string; header: PromptHeader }): void {
  audit.append("request_header", requestHeaderPayload({ scene: input.scene, model: input.model, system: input.header.system, tools: input.header.tools }), sessionId);
  let remaining = TURN_LIMIT;
  input.header.segments.forEach((segment, index) => {
    const budget = Math.min(SEGMENT_LIMIT, remaining);
    audit.append("context_injected", contextInjectedPayload({ scene: input.scene, index, segment, budget }), sessionId);
    remaining = Math.max(0, remaining - segment.text.length);
  });
}
