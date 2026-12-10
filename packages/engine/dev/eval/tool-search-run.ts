import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { searchEntries } from "../../src/source/tools/catalog.js";
import type { ToolIndexEntry } from "../../src/source/tools/types.js";
import { scoreSearchArm, type SearchCase } from "./scorers.js";

/**
  工具检索评测：同一份工具目录与查询，比两臂的命中。
  现状 = tool_search 的 BM25；对照 = 改动前那版整串子串匹配。
  零 token、只读；用例在 `tool-cases/*.json`，`goldPaths` 存的是工具名。
  用法：`pnpm eval:tools`
*/

interface ToolCaseDoc {
  server?: string;
  tools: (ToolIndexEntry & { zhKeywords?: string })[];
  cases: (SearchCase & { note?: string; queryEn?: string })[];
}

const here = dirname(fileURLToPath(import.meta.url));
const caseDirectory = join(here, "tool-cases");
const documents = readdirSync(caseDirectory)
  .filter((name) => name.endsWith(".json"))
  .map((name) => ({ name, doc: JSON.parse(readFileSync(join(caseDirectory, name), "utf8")) as ToolCaseDoc }));
if (!documents.length) throw new Error(`没有用例文件：${caseDirectory}`);

/** 改动前的实现：整串小写子串包含。留在这里作对照，不参与产品路径。 */
const legacyTop = (entries: ToolIndexEntry[], query: string, limit = 5): string[] => {
  const lowered = query.toLowerCase();
  return entries
    .filter((entry) => !lowered || [entry.name, entry.summary, entry.group, ...(entry.tags ?? [])].some((value) => value.toLowerCase().includes(lowered)))
    .slice(0, limit)
    .map((entry) => entry.name);
};

const bm25Top = (entries: ToolIndexEntry[], query: string, limit = 5): string[] =>
  searchEntries(entries, query, limit).map((entry) => entry.name);

/** 第三臂：把中文关键词并进摘要，模拟「给外部工具补一层中文说法」。 */
const withZh = (entries: (ToolIndexEntry & { zhKeywords?: string })[]): ToolIndexEntry[] =>
  entries.map((entry) => ({ ...entry, summary: [entry.summary, entry.zhKeywords ?? ""].join(" ").trim() }));
const zhTop = (entries: (ToolIndexEntry & { zhKeywords?: string })[], query: string, limit = 5): string[] =>
  bm25Top(withZh(entries), query, limit);

/** 第四臂：把查询侧译成英文（语料不动）。译者看过工具目录，属乐观上界。 */
const translateTop = (entries: ToolIndexEntry[], item: SearchCase & { queryEn?: string }, limit = 5): string[] =>
  bm25Top(entries, item.queryEn ?? item.query, limit);

/** 首个命中位置的倒数均值；零命中记 0。 */
function meanReciprocalRank(cases: SearchCase[], search: (query: string) => string[]): number {
  const ranks = cases
    .filter((item) => item.goldPaths.length)
    .map((item) => {
      const gold = new Set(item.goldPaths);
      const at = search(item.query).findIndex((name) => gold.has(name));
      return at < 0 ? 0 : 1 / (at + 1);
    });
  return ranks.length ? ranks.reduce((sum, value) => sum + value, 0) / ranks.length : 0;
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;
const shortName = (name: string): string => name.replace(/^mcp__[^_]+__/, "");
const topOf = (names: string[], count = 3): string => (names.length ? names.slice(0, count).map(shortName).join("、") : "（零命中）");

const out: string[] = [];
const emit = (line = ""): void => {
  out.push(line);
};

emit("# 工具检索评测（零 token 确定性判分）");
emit(`生成时间：${new Date().toISOString()}`);
emit();
emit("四臂：**现状** = `tool_search` 的 BM25（名字×3、分组×2、标签×2、摘要×1）；**对照** = 改动前的整串小写子串匹配；**加中文词** = 同一套 BM25，只在语料里给每条工具并上一串中文说法；**译成英文** = 同一套 BM25，只把查询侧换成人工英译，语料不动。两臂都看过查询与目录，属乐观上界，只用于臂与臂比较。");
emit();
emit("读法：现状与对照的差是这次改动的收益；加中文词与译成英文的差，是「语料侧放关键词」与「查询侧做翻译」两种放法的差——后者解决语言，但不解决用词不一致与词形变化。");
emit("未覆盖：本数据集没有带代码标识符的查询（如「sl-jump 的 RouteEvictSubscription 怎么注册」）。真实场景里标识符是 idf 最高的 token，而翻译可能把它意译掉，这一项没有测。");
emit();

for (const { name, doc } of documents) {
  const positive = doc.cases.filter((item) => item.goldPaths.length);
  const negatives = doc.cases.filter((item) => !item.goldPaths.length);
  const nowArm = scoreSearchArm(positive, (query) => bm25Top(doc.tools, query));
  const oldArm = scoreSearchArm(positive, (query) => legacyTop(doc.tools, query));
  const zhArm = scoreSearchArm(positive, (query) => zhTop(doc.tools, query));
  const translated = positive.map((item) => ({ ...item, query: item.queryEn ?? item.query }));
  const trArm = scoreSearchArm(translated, (query) => bm25Top(doc.tools, query));
  const nowMrr = meanReciprocalRank(positive, (query) => bm25Top(doc.tools, query));
  const oldMrr = meanReciprocalRank(positive, (query) => legacyTop(doc.tools, query));
  const zhMrr = meanReciprocalRank(positive, (query) => zhTop(doc.tools, query));
  const trMrr = meanReciprocalRank(translated, (query) => bm25Top(doc.tools, query));
  const nowMiss = nowArm.perCase.filter((item) => !item.hit).length;
  const oldMiss = oldArm.perCase.filter((item) => !item.hit).length;
  const zhMiss = zhArm.perCase.filter((item) => !item.hit).length;
  const trMiss = trArm.perCase.filter((item) => !item.hit).length;

  emit(`## ${name}（server=${doc.server ?? "-"}，工具 ${doc.tools.length} 条，正例 ${positive.length} 条，负例 ${negatives.length} 条）`);
  emit();
  emit("| 臂 | hit@5 | 首位命中率 MRR | 零命中例数 |");
  emit("|---|---|---|---|");
  emit(`| 现状（BM25） | ${percent(nowArm.hitRate.numerator / (nowArm.hitRate.denominator || 1))}（${nowArm.hitRate.numerator}/${nowArm.hitRate.denominator}） | ${nowMrr.toFixed(3)} | ${nowMiss} |`);
  emit(`| 对照（整串匹配） | ${percent(oldArm.hitRate.numerator / (oldArm.hitRate.denominator || 1))}（${oldArm.hitRate.numerator}/${oldArm.hitRate.denominator}） | ${oldMrr.toFixed(3)} | ${oldMiss} |`);
  emit(`| 现状 + 中文关键词 | ${percent(zhArm.hitRate.numerator / (zhArm.hitRate.denominator || 1))}（${zhArm.hitRate.numerator}/${zhArm.hitRate.denominator}） | ${zhMrr.toFixed(3)} | ${zhMiss} |`);
  emit(`| 查询译成英文（语料不动） | ${percent(trArm.hitRate.numerator / (trArm.hitRate.denominator || 1))}（${trArm.hitRate.numerator}/${trArm.hitRate.denominator}） | ${trMrr.toFixed(3)} | ${trMiss} |`);
  emit();
  emit("| 用例 | 查询 | 期望 | 现状前 3 | 对照前 3 | 加中文词前 3 | 译成英文前 3 |");
  emit("|---|---|---|---|---|---|---|");
  for (let index = 0; index < nowArm.perCase.length; index += 1) {
    const now = nowArm.perCase[index]!;
    const old = oldArm.perCase[index]!;
    const zh = zhArm.perCase[index]!;
    const tr = trArm.perCase[index]!;
    const expected = positive[index]!.goldPaths.map(shortName).join("、");
    emit(`| ${now.id} | ${positive[index]!.query} | ${expected} | ${now.hit ? "✅" : "❌"} ${topOf(now.top)} | ${old.hit ? "✅" : "❌"} ${topOf(old.top)} | ${zh.hit ? "✅" : "❌"} ${topOf(zh.top)} | ${tr.hit ? "✅" : "❌"} ${topOf(tr.top)} |`);
  }
  if (negatives.length) {
    emit();
    emit("负例（期望零命中；`—` 表示如实说没有，列出名字表示硬凑）：");
    emit();
    for (const item of negatives) {
      const now = bm25Top(doc.tools, item.query);
      const old = legacyTop(doc.tools, item.query);
      const zh = zhTop(doc.tools, item.query);
      const tr = bm25Top(doc.tools, item.queryEn ?? item.query);
      emit(`- \`${item.id}\`「${item.query}」→ 现状 ${topOf(now)}｜对照 ${topOf(old)}｜加中文词 ${topOf(zh)}｜译成英文 ${topOf(tr)}`);
    }
  }
  emit();
}

const report = `${out.join("\n")}\n`;
writeFileSync(join(here, "tool-search-report.md"), report, "utf8");
process.stdout.write(report);
