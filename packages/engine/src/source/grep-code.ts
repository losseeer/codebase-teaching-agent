/**
 * grep_code：正则搜已分析文件的正文，只回「文件:行 + 片段」。
 * 正则走 RE2（线性时间）——原生 RegExp 遇到 `(a+)+$` 这类模式会指数回溯，把引擎卡死。
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { RE2 } from "@adguard/re2-wasm";
import { maskSecrets } from "@codebase-tutor/domain";

import type { LlmTool } from "../application/port/llm-provider.js";
import type { CodeSearchRecord, SearchCorpus } from "./search-code.js";
import type { ToolDefinition } from "./tools/types.js";

/** 单条命中行的最大字符数：够看清语义，又不至于把 minified 内容塞进上下文。 */
const MAX_LINE_CHARS = 120;
/** 结果总字符上限，与 search_code 同口径。 */
const MAX_RESULT_CHARS = 2_000;
/** 单个文件最多报几处；再多就只是噪声。 */
const PER_FILE_LIMIT = 5;
const DEFAULT_MAX_RESULTS = 30;
const MAX_RESULTS = 100;
/** 正则长度上限：异常长的 pattern 多半是模型失控。 */
const MAX_PATTERN_CHARS = 200;
/** 超过这个大小的文件不扫：日志、打包产物没有检索价值。 */
const MAX_FILE_BYTES = 512 * 1024;
/** RE2 内存上限：挡住病态 pattern 的分配，超出抛错而不是拖垮进程。 */
const RE2_MAX_MEM = 8 * 1024 * 1024;

export interface GrepCodeOutcome {
  content: string;
  audit: CodeSearchRecord;
}

const patternOf = (args: unknown): string => {
  const value = (args as { pattern?: unknown } | null)?.pattern;
  return typeof value === "string" ? value.trim() : "";
};

/** 扩展名过滤只认 `*.ext` / `**\/*.ext`：其余写法直接报不支持的形状，不猜。 */
function extensionOf(glob: unknown): string | undefined {
  if (typeof glob !== "string" || !glob.trim()) return undefined;
  const match = glob.trim().match(/^\*{0,2}\/\*(\.[\w.]+)$/) ?? glob.trim().match(/^\*(\.[\w.]+)$/);
  return match?.[1];
}

function collect(
  corpus: SearchCorpus,
  repoPath: string,
  prefix: string,
  extension: string | undefined,
  regex: RE2,
  limit: number
): { lines: string[]; hits: number; paths: string[] } {
  const lines: string[] = [];
  const paths: string[] = [];
  let hits = 0;
  let chars = 0;
  for (const entry of corpus.entries) {
    if (prefix && !entry.path.startsWith(prefix)) continue;
    if (extension && !entry.path.endsWith(extension)) continue;
    const absolute = join(repoPath, entry.path);
    let text: string;
    try {
      if (statSync(absolute).size > MAX_FILE_BYTES) continue;
      text = readFileSync(absolute, "utf8");
    } catch {
      continue;
    }
    let shown = 0;
    let fileHits = 0;
    const rows = text.split("\n");
    for (let index = 0; index < rows.length && hits < limit; index += 1) {
      if (!regex.test(rows[index])) continue;
      fileHits += 1;
      if (shown >= PER_FILE_LIMIT) continue;
      const trimmed = rows[index].trim();
      const body = trimmed.length > MAX_LINE_CHARS ? `${trimmed.slice(0, MAX_LINE_CHARS)}…` : trimmed;
      const line = `${entry.path}:${index + 1}: ${maskSecrets(body).text}`;
      if (chars + line.length > MAX_RESULT_CHARS) break;
      lines.push(line);
      chars += line.length;
      shown += 1;
      hits += 1;
    }
    hits += fileHits - shown;
    if (fileHits) paths.push(entry.path);
  }
  return { lines, hits, paths };
}

export const GREP_CODE_TOOL: LlmTool = {
  name: "grep_code",
  description: "按正则检索仓库内已分析文件的正文，返回命中的文件、行号与片段；只回片段，不返回整段源码。",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "RE2 正则；不支持 lookahead 与反向引用。如 'Ua[A-Z]\\w+'、'maxRetries\\s*='" },
      path: { type: "string", description: "限定目录或文件前缀，如 'sl-jump/'；省略时查全部已分析文件" },
      glob: { type: "string", description: "扩展名过滤，只认 '*.java' 或 '**/*.java' 两种写法" },
      ignoreCase: { type: "boolean", description: "忽略大小写" },
      maxResults: { type: "integer", description: `命中条数上限，默认 ${DEFAULT_MAX_RESULTS}，最多 ${MAX_RESULTS}` }
    },
    required: ["pattern"]
  }
};

export const GREP_CODE_DEFINITION: ToolDefinition = {
  name: GREP_CODE_TOOL.name,
  summary: GREP_CODE_TOOL.description,
  schema: GREP_CODE_TOOL.parameters,
  exposure: "always",
  effect: "read",
  origin: { kind: "internal" },
  scope: "all",
  available: (ctx) => Boolean(ctx.search && ctx.repoPath),
  unavailable: "当前操作没有开放正文检索。",
  describe: (args) => ({ label: `正则检索 ${patternOf(args)}`.trim() }),
  invoke: (args, ctx) => {
    if (!ctx.search || !ctx.repoPath) return { text: "当前操作没有开放正文检索。", ok: false };
    const outcome = executeGrepCode(ctx.search, ctx.repoPath, JSON.stringify(args));
    return {
      text: outcome.content,
      detail: outcome.audit.topPaths.join("、") || (outcome.audit.hits ? "有命中" : "无命中"),
      audits: { codeSearches: [outcome.audit] }
    };
  }
};

export function executeGrepCode(corpus: SearchCorpus, repoPath: string, rawArgs: string): GrepCodeOutcome {
  const occurredAt = new Date().toISOString();
  let args: { pattern?: unknown; path?: unknown; glob?: unknown; ignoreCase?: unknown; maxResults?: unknown };
  try {
    args = JSON.parse(rawArgs) as typeof args;
  } catch {
    return { content: "grep_code 参数不是合法 JSON，请重新调用。", audit: { query: "", hits: 0, topPaths: [], occurredAt } };
  }
  const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
  if (!pattern) return { content: "grep_code 缺少 pattern（要搜的正则）。", audit: { query: "", hits: 0, topPaths: [], occurredAt } };
  if (pattern.length > MAX_PATTERN_CHARS) {
    return { content: `pattern 太长（${pattern.length} 字符），请压到 ${MAX_PATTERN_CHARS} 以内。`, audit: { query: "", hits: 0, topPaths: [], occurredAt } };
  }
  const extension = extensionOf(args.glob);
  if (args.glob !== undefined && !extension) {
    return { content: "glob 只支持 '*.java' 或 '**/*.java' 这种扩展名写法；要限定目录请用 path。", audit: { query: pattern, hits: 0, topPaths: [], occurredAt } };
  }
  let regex: RE2;
  try {
    regex = new RE2(pattern, args.ignoreCase === true ? "iu" : "u", RE2_MAX_MEM);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      content: `正则不被支持：${reason}。RE2 不支持 lookahead（?= / ?!）与反向引用（\\1），请改成等价的普通模式。`,
      audit: { query: pattern, hits: 0, topPaths: [], occurredAt }
    };
  }
  const asked = Math.floor(Number(args.maxResults));
  const limit = Number.isFinite(asked) && asked > 0 ? Math.min(MAX_RESULTS, asked) : DEFAULT_MAX_RESULTS;
  const prefix = typeof args.path === "string" ? args.path.trim().replace(/^\/+/, "") : "";
  const { lines, hits, paths } = collect(corpus, repoPath, prefix, extension, regex, limit);
  const scopeNote = prefix ? `（范围 ${prefix}）` : "";
  if (!hits) {
    return {
      content: `grep_code "${pattern}"${scopeNote} 没有命中。可去掉 path / glob 放宽范围，或换更短的模式。`,
      audit: { query: pattern, hits: 0, topPaths: [], occurredAt }
    };
  }
  const head = `grep_code "${pattern}"${scopeNote}：共 ${hits} 处命中（${paths.length} 个文件），列出 ${lines.length} 条（只给片段，正文用 read_file 读）：`;
  const tail = hits > lines.length ? `\n还有 ${hits - lines.length} 处未列出：收窄 path 或 pattern 再试。` : "";
  return {
    content: `${head}\n${lines.join("\n")}${tail}`,
    audit: { query: pattern, hits, topPaths: paths.slice(0, 5), occurredAt }
  };
}
