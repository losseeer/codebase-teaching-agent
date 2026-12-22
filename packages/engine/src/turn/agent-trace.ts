import type { AgentTracePayload } from "@codebase-tutor/contract";
import { maskSecrets } from "@codebase-tutor/domain";

import { broadcast } from "../events.js";

/** 运行轨迹：补序号与时间后广播到全局事件流；不落盘。 */
let seq = 0;

/** 轨迹里各段正文的上限：够详情面板阅读，又不把 SSE 帧撑爆。 */
const REPLY_CHARS = 5_000;
const ARGS_CHARS = 2_000;
const RESULT_CHARS = 5_000;
const TEXT_CHARS = 16_000;

function clipMasked(text: string | undefined, max: number): string | undefined {
  if (!text) return undefined;
  const masked = maskSecrets(text).text;
  const clipped = masked.length > max ? `${masked.slice(0, max)}…` : masked;
  return clipped || undefined;
}

export function emitAgentTrace(step: Omit<AgentTracePayload, "seq" | "at">): void {
  const { label, detail, reply, args, result, text, ...rest } = step;
  const replyText = clipMasked(reply, REPLY_CHARS);
  const argsText = clipMasked(args, ARGS_CHARS);
  const resultText = clipMasked(result, RESULT_CHARS);
  const textText = clipMasked(text, TEXT_CHARS);
  broadcast({
    type: "agent.trace",
    payload: {
      ...rest,
      label: label.slice(0, 120),
      ...(detail ? { detail: detail.slice(0, 400) } : {}),
      ...(replyText ? { reply: replyText } : {}),
      ...(argsText ? { args: argsText } : {}),
      ...(resultText ? { result: resultText } : {}),
      ...(textText ? { text: textText } : {}),
      ...(step.truncated || (text && textText !== text) ? { truncated: true } : {}),
      seq: ++seq,
      at: new Date().toISOString()
    }
  });
}
