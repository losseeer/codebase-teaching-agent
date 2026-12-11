import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { hash, traceEngine, tutorDataDir } from "@codebase-tutor/platform";

import type { LlmProvider } from "../../../application/port/llm-provider.js";

/**
  外部工具的中文说法缓存：按 server 与工具集签名落盘，命中零调用，未命中才现算。
  缓存只影响检索召回，拿不到就跳过这一层，工具照常可用。
*/

/** 一台 server 一份：签名变了整份作废。 */
export interface KeywordEntry {
  /** server 名 + 每个工具的 name 与 schema。 */
  signature: string;
  /** 生成时的模型标识，只作审计，不作失效键。 */
  model: string;
  at: string;
  /** 工具名 → 空格分隔的中文说法。 */
  keywords: Record<string, string>;
}

type KeywordCache = Record<string, KeywordEntry>;

/** 单次生成最多带多少工具进提示词：再多就分批，一次一份。 */
const MAX_TOOLS_PER_CALL = 40;
/** 每个工具最多几个字：检索用不到长句，长句还会把 BM25 的长度归一拉偏。 */
const MAX_WORDS_CHARS = 80;
const SYSTEM = [
  "为代码学习工具的「按需工具检索」生成中文说法。",
  "输入是外部工具清单（英文名与英文描述）；给每个工具 3–6 个中文说法，覆盖学习者可能用来描述这件事的讲法，不要逐字翻译工具名。",
  '只输出 JSON 对象：键是工具名，值是空格分隔的中文说法。不要输出 JSON 以外的文字。'
].join("\n");

export function keywordsFile(): string {
  return process.env.TUTOR_MCP_KEYWORDS_FILE?.trim() || join(tutorDataDir(), "mcp-keywords.json");
}

/** `TUTOR_MCP_KEYWORDS=off` 只关生成，已落盘的词照用：排障与测试用，不影响检索本身。 */
const generationOff = (): boolean => (process.env.TUTOR_MCP_KEYWORDS ?? "").trim().toLowerCase() === "off";

export function readKeywordCache(file = keywordsFile()): KeywordCache {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as KeywordCache) : {};
  } catch {
    // 坏文件等于没有缓存：重新生成一次，不要在读取处抛错。
    return {};
  }
}

/** 工具集签名：server 名与每个工具的 name、schema 一起算。 */
export function keywordSignature(server: string, tools: { origin: string; schema: unknown }[]): string {
  return hash(JSON.stringify({ server, tools: tools.map((tool) => [tool.origin, tool.schema]).sort() }));
}

function writeKeywordCache(file: string, cache: KeywordCache): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(cache, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    console.warn(`[mcp] 关键词缓存没能落盘（本次仍生效）：path=${file} error=${String(error)}`);
  }
}

/** 只留清单里存在的工具名，值必须是短字符串。 */
function pickKeywords(reply: string, tools: { origin: string }[]): Record<string, string> | undefined {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const known = new Set(tools.map((tool) => tool.origin));
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!known.has(name) || typeof value !== "string") continue;
    const words = value.replace(/\s+/g, " ").trim();
    if (words) out[name] = words.slice(0, MAX_WORDS_CHARS);
  }
  return Object.keys(out).length ? out : undefined;
}

async function generate(input: { server: string; tools: { origin: string; description?: string; schema: unknown }[] }, provider: LlmProvider): Promise<Record<string, string> | undefined> {
  const listed = input.tools.slice(0, MAX_TOOLS_PER_CALL).map((tool) => ({ name: tool.origin, description: tool.description ?? "" }));
  const completion = await provider.complete({
    system: SYSTEM,
    user: JSON.stringify(listed),
    maxTokens: 1_500,
    temperature: 0.2,
    scene: "mcp.keywords"
  });
  return pickKeywords(completion.text, input.tools);
}

/** 同一台 server 的生成只跑一次，多请求并发时共用同一个 promise。 */
const inflight = new Map<string, Promise<Record<string, string> | undefined>>();

/**
  取这台 server 的中文说法：签名命中直接返回缓存，否则调一次模型并写盘。
  没有 provider、模型报错、输出不合形状都返回 `undefined`，由调用方决定降级方式。
*/
export async function keywordsFor(input: {
  server: string;
  tools: { origin: string; description?: string; schema: unknown }[];
  provider?: LlmProvider;
}): Promise<Record<string, string> | undefined> {
  if (!input.tools.length) return undefined;
  const signature = keywordSignature(input.server, input.tools);
  const file = keywordsFile();
  const cached = readKeywordCache(file)[input.server];
  if (cached?.signature === signature) return cached.keywords;
  if (!input.provider || generationOff()) return undefined;
  const key = `${input.server}:${signature}`;
  const pending = inflight.get(key);
  if (pending) return pending;
  const task = (async () => {
    try {
      const keywords = await generate(input, input.provider!);
      if (!keywords) {
        traceEngine("degrade", { what: "mcp_keywords_shape", server: input.server });
        return undefined;
      }
      const cache = readKeywordCache(file);
      cache[input.server] = { signature, model: input.provider!.modelVersion, at: new Date().toISOString(), keywords };
      writeKeywordCache(file, cache);
      return keywords;
    } catch (error) {
      traceEngine("degrade", { what: "mcp_keywords_failed", server: input.server, reason: error instanceof Error ? error.message : "unknown" });
      return undefined;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, task);
  return task;
}
