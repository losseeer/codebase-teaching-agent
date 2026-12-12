
import { sourceExtensions } from "../../indexer/indexer.js";
import { maskSecrets } from "@codebase-tutor/domain";

/** 引用核验认得的扩展名，取自索引收录的名单。 */
const CITATION_EXTENSIONS = [...sourceExtensions].map((extension) => extension.replace(/^\./, "")).sort((a, b) => b.length - a.length || a.localeCompare(b));
const REFERENCE_PATTERN = new RegExp(`[A-Za-z0-9_./\\-]+\\.(?:${CITATION_EXTENSIONS.join("|")})(?![A-Za-z0-9])(?::\\d{1,5})?`, "g");

export interface ReferenceScore {
  total: number;
  ok: number;
  /** 逐条问题：引用原文与原因。 */
  problems: { raw: string; why: string }[];
}

/** 从一段文本提取全部 `文件[:行号]` 引用并按仓内文件表核验：不存在/多义/行号越界都算问题。 */
export function scoreReferences(texts: Iterable<string>, files: Map<string, number>): ReferenceScore {
  const score: ReferenceScore = { total: 0, ok: 0, problems: [] };
  for (const text of texts) {
    for (const match of text.matchAll(REFERENCE_PATTERN)) {
      const raw = match[0];
      const colon = raw.lastIndexOf(":");
      const path = colon > 0 ? raw.slice(0, colon) : raw;
      const line = colon > 0 ? Number(raw.slice(colon + 1)) : undefined;
      score.total += 1;
      const exact = files.get(path);
      let resolved: number | undefined = exact;
      if (exact === undefined) {
        const name = path.split("/").pop() ?? path;
        const candidates = [...files.keys()].filter((candidate) => candidate.endsWith(`/${name}`));
        if (candidates.length === 0) {
          score.problems.push({ raw, why: "仓库中不存在该文件" });
          continue;
        }
        if (candidates.length > 1) {
          // 带行号是精确位置，多义就不能算核实；裸文件名在讨论里常作泛称（如 application.yml），
          // 文件确实存在就不误导读者，不该给它扣「未能核实」。
          if (line === undefined) {
            score.ok += 1;
            continue;
          }
          score.problems.push({ raw, why: `同名文件 ${candidates.length} 个，引用无法定位` });
          continue;
        }
        resolved = files.get(candidates[0]);
      }
      if (line !== undefined && resolved !== undefined && line > resolved) {
        score.problems.push({ raw, why: `行号越界（该文件共 ${resolved} 行）` });
        continue;
      }
      score.ok += 1;
    }
  }
  return score;
}

/** 一个回合的机检视图。 */
export interface TeachTurn {
  sessionId: string;
  at: string;
  question: string;
  answer: string;
  /** 落盘时被截断的回复不参与引用核验。 */
  answerTruncated: boolean;
  /** 默认 = teach；`anchor-binding` 只在 teach 判，其余工作区只判引用核验。 */
  scene?: "teach" | "map_chat" | "practice_chat";
}

export type InvariantId = "reference-grounding" | "anchor-binding";

/** 出字前的本地过筛：只隐去疑似密钥；仓库外路径原样保留。 */
export interface ScreenedReply {
  text: string;
  /** 隐去的疑似密钥处数；只记数量，不记原文。 */
  secrets: number;
}

export function screenReply(answer: string): ScreenedReply {
  const secrets = maskSecrets(answer);
  return { text: secrets.text, secrets: secrets.masked };
}

/** 过筛后给用户看的说明句。 */
export function screenNotice(screened: ScreenedReply): string | undefined {
  if (!screened.secrets) return undefined;
  return `\n\n⚠️ 本轮回复中的 ${screened.secrets} 处疑似密钥已被隐去。`;
}

/** 单回合复检结论。`applicable` 是该回合该判的条目，`failed` 是其中的失守项。 */
export interface TurnInvariantVerdict {
  applicable: InvariantId[];
  failed: InvariantId[];
  /** 每条失守的证据摘录。 */
  evidence: Partial<Record<InvariantId, string>>;
}

const excerpt = (text: string): string => text.replaceAll(/\s+/g, " ").slice(0, 60);

/** 单回合的不变量机检。 */
export function checkTurnInvariants(turn: TeachTurn, files: Map<string, number>): TurnInvariantVerdict {
  const teach = (turn.scene ?? "teach") === "teach";
  const applicable: InvariantId[] = [];
  const failed: InvariantId[] = [];
  const evidence: TurnInvariantVerdict["evidence"] = {};

  // 截断的回复不参与引用核验
  if (!turn.answerTruncated) {
    const refs = scoreReferences([turn.answer], files);
    if (refs.total > 0) {
      applicable.push("reference-grounding");
      if (refs.ok !== refs.total) {
        failed.push("reference-grounding");
        evidence["reference-grounding"] = refs.problems.map((problem) => `${problem.raw}（${problem.why}）`).join("、");
      }
    }
  }
  if (teach) {
    applicable.push("anchor-binding");
    if (!/[A-Za-z][A-Za-z0-9]{4,}/.test(turn.answer)) {
      failed.push("anchor-binding");
      evidence["anchor-binding"] = excerpt(turn.answer);
    }
  }
  return { applicable, failed, evidence };
}

/** 引用核验失守时给用户看的尾注。 */
export function invariantTailNotice(verdict: TurnInvariantVerdict): string | undefined {
  if (!verdict.failed.includes("reference-grounding")) return undefined;
  // 尾注文本本身不能形似代码引用
  return "\n\n⚠️ 本轮引用的代码位置未能核实，请以仓库实际内容为准。";
}
