/** 用户配置过的 LLM：连接 + 模型 + 单价。与运行时设置同目录落盘，权限 0600。 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { traceEngine, tutorDataDir } from "@codebase-tutor/platform";

import { maskSecret, normalizeRate, normalizeTokens } from "./format.js";

export interface LlmProfile {
  id: string;
  name: string;
  provider: string;
  model: string;
  baseUrl: string;
  /** 明文只落本文件，界面只看到掩码。 */
  apiKey: string;
  inputUsdPerMillion: string;
  outputUsdPerMillion: string;
  cacheHitUsdPerMillion: string;
  /** 该模型的上下文窗口（token）；空串 = 未填，回落环境变量与缺省。 */
  contextWindow: string;
  /** 该模型的单次输出上限（token，思考与正文合计）；空串 = 用缺省硬顶。 */
  maxOutputTokens: string;
}

export interface ProfileFile {
  activeId: string;
  profiles: LlmProfile[];
}

const TEXT_FIELDS = ["name", "provider", "model", "baseUrl", "apiKey"] as const;
const RATE_FIELDS = ["inputUsdPerMillion", "outputUsdPerMillion", "cacheHitUsdPerMillion"] as const;
const CAPACITY_FIELDS = ["contextWindow", "maxOutputTokens"] as const;

export function profilesPath(): string {
  // 与 learner.db / llm-settings 一致：vitest 下落到临时目录，否则单测会覆盖用户真实配置
  return process.env.TUTOR_LLM_PROFILES_FILE?.trim() || join(tutorDataDir(), "llm-profiles.json");
}

function blank(name = "新配置"): Omit<LlmProfile, "id"> {
  return {
    name, provider: "", model: "", baseUrl: "", apiKey: "",
    inputUsdPerMillion: "", outputUsdPerMillion: "", cacheHitUsdPerMillion: "",
    contextWindow: "", maxOutputTokens: ""
  };
}

function normalizeProfile(raw: unknown): LlmProfile | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  if (!id) return undefined;
  const profile: LlmProfile = { id, ...blank() };
  for (const key of TEXT_FIELDS) {
    if (typeof record[key] === "string") profile[key] = (record[key] as string).trim();
  }
  for (const key of RATE_FIELDS) {
    const rate = normalizeRate(record[key]);
    if (rate !== undefined) profile[key] = rate;
  }
  for (const key of CAPACITY_FIELDS) {
    const tokens = normalizeTokens(record[key]);
    if (tokens !== undefined) profile[key] = tokens;
  }
  return profile;
}

export function readProfileFile(): ProfileFile {
  const file = profilesPath();
  if (!existsSync(file)) return { activeId: "", profiles: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { activeId?: unknown; profiles?: unknown };
    const profiles = Array.isArray(parsed.profiles)
      ? parsed.profiles.flatMap((item) => { const next = normalizeProfile(item); return next ? [next] : []; })
      : [];
    const raw = parsed.activeId;
    // 旧文件没有这个字段：回落到第一套；显式空串是「没有激活项」，不能悄悄指向别的配置
    const activeId = typeof raw !== "string"
      ? (profiles[0]?.id ?? "")
      : raw === "" || profiles.some((item) => item.id === raw) ? raw : (profiles[0]?.id ?? "");
    return { activeId, profiles };
  } catch {
    return { activeId: "", profiles: [] };
  }
}

/** 写盘失败返回 `false`：调用方必须把失败暴露出去，不能提示保存成功。 */
export function writeProfileFile(next: ProfileFile): boolean {
  const file = profilesPath();
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(file, 0o600);
    return true;
  } catch (error) {
    console.warn(`[llm] 配置文件没能落盘：path=${file} error=${String(error)}`);
    return false;
  }
}

/** 界面视图：密钥只出掩码与是否已配置。 */
export function publicProfileView(): { activeId: string; profiles: Array<Omit<LlmProfile, "apiKey"> & { apiKeyMasked: string; hasApiKey: boolean }> } {
  const current = readProfileFile();
  return {
    activeId: current.activeId,
    profiles: current.profiles.map(({ apiKey, ...rest }) => ({ ...rest, apiKeyMasked: maskSecret(apiKey), hasApiKey: Boolean(apiKey) }))
  };
}

export function activeProfile(): LlmProfile | undefined {
  const current = readProfileFile();
  return current.profiles.find((item) => item.id === current.activeId);
}

export function upsertProfile(input: Partial<LlmProfile> & { id?: string }): LlmProfile | undefined {
  const current = readProfileFile();
  const existing = input.id ? current.profiles.find((item) => item.id === input.id) : undefined;
  const base: LlmProfile = existing ?? { id: `p_${randomUUID().slice(0, 8)}`, ...blank(`配置 ${String(current.profiles.length + 1)}`) };
  const next: LlmProfile = { ...base };
  for (const key of TEXT_FIELDS) {
    if (typeof input[key] === "string") next[key] = (input[key] as string).trim();
  }
  for (const key of RATE_FIELDS) {
    if (input[key] !== undefined) {
      const rate = normalizeRate(input[key]);
      if (rate !== undefined) next[key] = rate;
    }
  }
  for (const key of CAPACITY_FIELDS) {
    if (input[key] !== undefined) {
      const tokens = normalizeTokens(input[key]);
      if (tokens !== undefined) next[key] = tokens;
    }
  }
  const profiles = existing
    ? current.profiles.map((item) => (item.id === next.id ? next : item))
    : [...current.profiles, next];
  return writeProfileFile({ activeId: current.activeId || next.id, profiles }) ? next : undefined;
}

export type ProfileWrite = "ok" | "missing" | "write-failed";

/** 删掉当前激活项时把 `activeId` 置空，让调用方显式决定下一套；不静默指向别的配置。 */
export function removeProfile(id: string): ProfileWrite {
  const current = readProfileFile();
  const profiles = current.profiles.filter((item) => item.id !== id);
  if (profiles.length === current.profiles.length) return "missing";
  return writeProfileFile({ activeId: current.activeId === id ? "" : current.activeId, profiles }) ? "ok" : "write-failed";
}

export function setActiveProfile(id: string): ProfileWrite {
  const current = readProfileFile();
  if (!current.profiles.some((item) => item.id === id)) return "missing";
  return writeProfileFile({ ...current, activeId: id }) ? "ok" : "write-failed";
}

/** 运行时设置变更后回写当前配置，避免界面显示与配置不一致。 */
export function syncActiveProfile(input: { provider: string; model: string; baseUrl: string; apiKey: string; inputUsdPerMillion: string; outputUsdPerMillion: string; cacheHitUsdPerMillion: string }): void {
  const current = activeProfile();
  if (!current) return;
  // 配置只是运行时的快照：同步失败不阻断设置保存，但必须留痕
  if (!upsertProfile({ id: current.id, ...input })) traceEngine("degrade", { what: "llm_profile_sync" }, { traceId: null });
}
