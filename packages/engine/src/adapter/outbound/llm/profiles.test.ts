import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = vi.hoisted(() => ({ path: "" }));

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => home.path };
});

import { publicProfileView, readProfileFile, removeProfile, setActiveProfile, upsertProfile } from "./profiles.js";

describe("LLM 配置文件", () => {
  // tutorDataDir() 在 vitest 下不经过 homedir，单靠 mock 隔离不住；显式指定本用例的文件
  const saved = process.env.TUTOR_LLM_PROFILES_FILE;
  beforeAll(() => {
    home.path = mkdtempSync(join(tmpdir(), "llm-profiles-"));
    process.env.TUTOR_LLM_PROFILES_FILE = join(home.path, "llm-profiles.json");
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.TUTOR_LLM_PROFILES_FILE;
    else process.env.TUTOR_LLM_PROFILES_FILE = saved;
    rmSync(home.path, { recursive: true, force: true });
  });

  it("新建即激活；第二套不抢激活；密钥只出掩码", () => {
    const first = upsertProfile({ name: "主力", provider: "openai-compatible", model: "deepseek-v4-pro", apiKey: "sk-abcdefghijkl" });
    const second = upsertProfile({ name: "备用", model: "gpt-5" });
    const file = readProfileFile();
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(file.activeId).toBe(first!.id);
    expect(file.profiles.map((item) => item.name)).toEqual(["主力", "备用"]);
    const view = publicProfileView();
    expect(view.profiles[0].apiKeyMasked).not.toContain("abcdefghijkl");
    expect(view.profiles[0].hasApiKey).toBe(true);
    expect(setActiveProfile(second!.id)).toBe("ok");
    expect(readProfileFile().activeId).toBe(second!.id);
  });

  it("删除当前配置后激活项显式置空", () => {
    const current = readProfileFile();
    const activeId = current.activeId;
    expect(removeProfile(activeId)).toBe("ok");
    const next = readProfileFile();
    expect(next.profiles.some((item) => item.id === activeId)).toBe(false);
    expect(next.activeId).toBe("");
  });

  it("容量字段只收正整数：空串表示未填，非法值丢弃", () => {
    const profile = upsertProfile({ name: "容量", contextWindow: "262144", maxOutputTokens: "8192" })!;
    expect(profile.contextWindow).toBe("262144");
    expect(profile.maxOutputTokens).toBe("8192");
    const bad = upsertProfile({ id: profile.id, contextWindow: "abc", maxOutputTokens: "0" })!;
    expect(bad.contextWindow, "非法值不能覆盖原值").toBe("262144");
    expect(bad.maxOutputTokens).toBe("8192");
    const cleared = upsertProfile({ id: profile.id, contextWindow: "" })!;
    expect(cleared.contextWindow, "空串是显式清空").toBe("");
  });
});
