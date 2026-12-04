/** 每 24h 整理一次用户画像：从上次整理到现在（首次或画像为空则回填全部历史），整份重写。 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { traceEngine, tutorDataDir } from "@codebase-tutor/platform";

import { importer, lightLlm, profileStore } from "../../infrastructure/composition-root.js";

const DAY_MS = 86_400_000;
const META_PATH = process.env.TUTOR_PROFILE_META_FILE?.trim() || join(tutorDataDir(), "profile-meta.json");

function markRun(now: number): void {
  try { writeFileSync(META_PATH, JSON.stringify({ lastRunAt: now }), "utf8"); }
  catch (error) { traceEngine("degrade", { what: "profile_daemon_meta", reason: error instanceof Error ? error.message : String(error) }, { traceId: null }); }
}

function lastRunAt(): number {
  try {
    const parsed = JSON.parse(readFileSync(META_PATH, "utf8")) as { lastRunAt?: unknown };
    return typeof parsed.lastRunAt === "number" ? parsed.lastRunAt : 0;
  } catch {
    return 0;
  }
}

function recentTurns(since: string): string[] {
  const collected: Array<{ at: string; question: string }> = [];
  for (const entry of importer.catalog()) {
    const path = join(entry.repositoryPath, ".tutor", "journal.jsonl");
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      try {
        const event = JSON.parse(line) as { type?: string; at?: string; payload?: { question?: unknown; answer?: unknown } };
        if (event.type !== "turn_text" || !event.at || event.at < since) continue;
        // 只喂用户自己说的话：助手的表达风格不是用户偏好
        const question = String(event.payload?.question ?? "").slice(0, 300).trim();
        if (question) collected.push({ at: event.at, question });
      } catch {
      }
    }
  }
  // 跨仓库合并后按时间排序；不截断——超上下文就让调用显式失败，别静默丢历史
  collected.sort((left, right) => left.at.localeCompare(right.at));
  return collected.map((item) => item.question);
}

export async function runProfileDaemon(force = false): Promise<void> {
  const now = Date.now();
  if (!force && now - lastRunAt() < DAY_MS) return;
  // 画像为空 = 冷启动：没有可继承的历史，从最早记录回填
  const coldStart = !profileStore.profileForPrompt();
  // 起点取「上次整理」，不再写死 24 小时：隔了几天不跑也不会漏掉中间那段对话
  const since = coldStart ? new Date(0).toISOString() : new Date(lastRunAt() || now - DAY_MS).toISOString();
  const turns = recentTurns(since);
  if (!turns.length) {
    markRun(now);
    return;
  }
  const provider = lightLlm();
  if (!provider) {
    traceEngine("degrade", { what: "profile_daemon", reason: "llm_unavailable" }, { traceId: null });
    return;
  }
  try {
    const completion = await provider.complete({
      system: [
        "你在维护跨仓库的用户画像（markdown）。",
        "结合当前画像与下方用户自己说过的话，整份重写画像：保留用户明确说过的偏好与背景，合并重复、删去过时的；项目里查得到的事实不写。",
        "不要把助手的表达方式、教学风格或提问方式记成用户偏好——那是助手自己的输出，不是用户的意思。",
        "只输出 JSON：{\"profile\":\"画像全文\"}"
      ].join("\n"),
      user: `当前画像：\n${profileStore.readProfile() || "（空）"}\n\n用户说过的话（按时间顺序）：\n${turns.join("\n---\n")}`,
      temperature: 0,
      maxTokens: 1_200,
      thinking: "off",
      scene: "profile.daemon"
    });
    const match = completion.text.match(/\{[\s\S]*\}/);
    if (!match) throw new Error("模型没有返回画像");
    const parsed = JSON.parse(match[0]) as { profile?: unknown };
    if (typeof parsed.profile !== "string" || !parsed.profile.trim()) throw new Error("模型返回空画像");
    profileStore.writeProfile(parsed.profile);
    markRun(now);
    traceEngine("profile_daemon", { ok: true, cold_start: coldStart, turns: turns.length, chars: parsed.profile.length }, { traceId: null });
  } catch (error) {
    traceEngine("degrade", { what: "profile_daemon", reason: error instanceof Error ? error.message : String(error) }, { traceId: null });
  }
}
