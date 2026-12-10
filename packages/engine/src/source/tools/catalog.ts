import { segmentForLookup, themeTokens } from "@codebase-tutor/platform";

import type { ToolCatalog, ToolDefinition, ToolIndexEntry } from "./types.js";

/**
  按需目录的入口工具：搜索、查看参数、执行。schema 固定。
  搜索用 BM25 打分后取前 K：目录一多，整串子串匹配对「多词查询」几乎必然落空。
*/

const MAX_LIMIT = 20;

/** BM25：k1 控制词频饱和，b 控制长度归一。 */
const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** 名字与分组比摘要更说明「这个工具是干什么的」：靠重复计权，不引第二套打分。 */
const NAME_WEIGHT = 3;
const GROUP_WEIGHT = 2;
const TAG_WEIGHT = 2;

/** 索引侧与查询侧共用一套切词：整串 + 分隔符切分 + 中文二分词，统一小写。 */
function tokensOf(text: string): string[] {
  return [...themeTokens(text), ...segmentForLookup(text).split(/\s+/)]
    .map((token) => token.toLowerCase())
    .filter((token) => token.length >= 2);
}

function docTokens(entry: ToolIndexEntry): string[] {
  const fields = [
    ...Array<string>(NAME_WEIGHT).fill(entry.name),
    ...Array<string>(GROUP_WEIGHT).fill(entry.group),
    ...(entry.tags ?? []).flatMap((tag) => Array<string>(TAG_WEIGHT).fill(tag)),
    entry.summary
  ];
  return fields.flatMap(tokensOf);
}

/** 空查询按原顺序给前 limit 条；有查询时按 BM25 排序，零分的条目不算命中。
    导出给评测用：`dev/eval/tool-search-run.ts` 与产品共用这一份打分，避免两套实现漂移。 */
export function searchEntries(entries: ToolIndexEntry[], query: string, limit: number): ToolIndexEntry[] {
  const queryTokens = [...new Set(tokensOf(query))];
  if (!queryTokens.length) return entries.slice(0, limit);
  const docs = entries.map((entry) => {
    const tokens = docTokens(entry);
    return { entry, tokens, length: tokens.length };
  });
  const total = docs.length;
  const averageLength = docs.reduce((sum, doc) => sum + doc.length, 0) / (total || 1);
  const frequency = new Map<string, number>();
  for (const doc of docs) {
    for (const token of new Set(doc.tokens)) frequency.set(token, (frequency.get(token) ?? 0) + 1);
  }
  return docs
    .map((doc) => {
      let score = 0;
      for (const token of queryTokens) {
        const seen = frequency.get(token) ?? 0;
        if (!seen) continue;
        const tf = doc.tokens.filter((value) => value === token).length;
        if (!tf) continue;
        const idf = Math.log(1 + (total - seen + 0.5) / (seen + 0.5));
        const norm = 1 - BM25_B + (BM25_B * doc.length) / (averageLength || 1);
        score += idf * ((tf * (BM25_K1 + 1)) / (tf + BM25_K1 * norm));
      }
      return { entry: doc.entry, score };
    })
    .filter((row) => row.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, limit)
    .map((row) => row.entry);
}

export const TOOL_SEARCH_DEFINITION: ToolDefinition = {
  name: "tool_search",
  summary: "在当前轮按需工具里搜索；query 省略时列出全部。",
  schema: {
    type: "object",
    properties: {
      query: { type: "string", description: "按名字、摘要、标签或分组搜索" },
      limit: { type: "integer", description: `返回条数上限，默认 10，最多 ${MAX_LIMIT}` }
    },
    required: []
  },
  exposure: "always",
  effect: "read",
  origin: { kind: "internal" },
  scope: "all",
  describe: () => ({ label: "搜索工具" }),
  invoke: (args, ctx) => {
    const catalog = ctx.catalog;
    if (!catalog) return { text: "这一轮没有按需工具。", ok: false };
    const query = stringArg(args, "query");
    const limit = Math.min(MAX_LIMIT, Math.max(1, Number((args as { limit?: unknown } | null)?.limit) || 10));
    const hits = searchEntries(catalog.entries, query, limit);
    if (!hits.length) return { text: `没有匹配「${query}」的按需工具。`, ok: false };
    return { text: hits.map((entry) => `${entry.name}：${entry.summary}（${entry.group}）`).join("\n") };
  }
};

export const TOOL_INSPECT_DEFINITION: ToolDefinition = {
  name: "tool_inspect",
  summary: "查看一个按需工具的完整参数、示例与返回形状。",
  schema: {
    type: "object",
    properties: { name: { type: "string", description: "按需工具名" } },
    required: ["name"]
  },
  exposure: "always",
  effect: "read",
  origin: { kind: "internal" },
  scope: "all",
  describe: (args) => ({ label: `查看工具 ${stringArg(args, "name")}`.trim() }),
  invoke: (args, ctx) => {
    const name = stringArg(args, "name");
    const definition = ctx.catalog?.find(name);
    if (!definition || !ctx.catalog?.entries.some((entry) => entry.name === name)) return { text: `没有按需工具「${name}」。`, ok: false };
    const info = definition.inspect?.() ?? {
      name: definition.name,
      summary: definition.summary,
      schema: definition.schema,
      ...(definition.examples ? { examples: definition.examples } : {}),
      ...(definition.outputSchema ? { outputSchema: definition.outputSchema } : {}),
      ...(definition.version ? { version: definition.version } : {}),
      effect: definition.effect,
      origin: definition.origin
    };
    return { text: JSON.stringify(info, null, 2) };
  }
};

export const TOOL_CALL_DEFINITION: ToolDefinition = {
  name: "tool_call",
  summary: "执行一个按需工具；先用 tool_inspect 看参数。",
  schema: {
    type: "object",
    properties: {
      name: { type: "string", description: "按需工具名" },
      arguments: { type: "object", description: "该工具的参数对象" }
    },
    required: ["name", "arguments"]
  },
  exposure: "always",
  effect: "read",
  origin: { kind: "internal" },
  scope: "all",
  describe: (args) => ({ label: `按需调用 ${stringArg(args, "name")}`.trim() }),
  // 由 ToolInvoker 解包执行；直接调用只可能是装配错误。
  invoke: () => ({ text: "tool_call 只由调用器执行。", ok: false })
};

/** 本轮按需目录。 */
export function catalogOf(entries: ToolCatalog["entries"], find: ToolCatalog["find"]): ToolCatalog {
  return { entries, find };
}

function stringArg(args: unknown, key: string): string {
  const value = (args as Record<string, unknown> | null)?.[key];
  return typeof value === "string" ? value.trim() : "";
}
