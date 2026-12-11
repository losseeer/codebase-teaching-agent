import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LlmProvider } from "../../../application/port/llm-provider.js";
import { keywordSignature, keywordsFor, readKeywordCache } from "./mcp-keywords.js";

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
  delete process.env.TUTOR_MCP_KEYWORDS_FILE;
});

function setup(): string {
  root = mkdtempSync(join(tmpdir(), "tutor-mcp-words-"));
  const file = join(root, "mcp-keywords.json");
  process.env.TUTOR_MCP_KEYWORDS_FILE = file;
  return file;
}

const tools = [
  { origin: "pull_request_read", description: "Read a pull request", schema: { type: "object" } },
  { origin: "list_issues", description: "List issues", schema: { type: "object" } }
];

function providerOf(text: string, spy?: () => void): LlmProvider {
  return {
    name: "fake",
    modelVersion: "fake:light",
    complete: async () => {
      spy?.();
      return { text, finishReason: "stop" };
    }
  };
}

describe("外部工具的中文说法缓存", () => {
  it("签名命中就用缓存，不再调模型", async () => {
    const file = setup();
    const signature = keywordSignature("github", tools);
    writeFileSync(file, JSON.stringify({ github: { signature, model: "m", at: "t", keywords: { pull_request_read: "改动 差异" } } }), "utf8");
    const spy = vi.fn();
    const words = await keywordsFor({ server: "github", tools, provider: providerOf('{"pull_request_read":"别的"}', spy) });
    expect(words).toEqual({ pull_request_read: "改动 差异" });
    expect(spy, "命中缓存时不该有模型调用").not.toHaveBeenCalled();
  });

  it("未命中就生成一次并落盘", async () => {
    const file = setup();
    const words = await keywordsFor({
      server: "github",
      tools,
      provider: providerOf('{"pull_request_read":"改了什么 差异 谁审查","list_issues":"问题列表"}')
    });
    expect(words).toEqual({ pull_request_read: "改了什么 差异 谁审查", list_issues: "问题列表" });
    expect(readKeywordCache(file).github?.keywords).toEqual(words);
    expect(readKeywordCache(file).github?.signature).toBe(keywordSignature("github", tools));
  });

  it("工具集变了（schema 不同）就重新生成", async () => {
    const file = setup();
    const signature = keywordSignature("github", tools);
    writeFileSync(file, JSON.stringify({ github: { signature, model: "m", at: "t", keywords: { pull_request_read: "旧说法" } } }), "utf8");
    const changed = [{ ...tools[0]!, schema: { type: "object", properties: { n: { type: "string" } } } }, tools[1]!];
    const spy = vi.fn();
    const words = await keywordsFor({ server: "github", tools: changed, provider: providerOf('{"pull_request_read":"新说法"}', spy) });
    expect(spy).toHaveBeenCalledOnce();
    expect(words).toEqual({ pull_request_read: "新说法" });
  });

  it("清单外的工具名与空值被丢掉；一条都不剩时按拿不到处理", async () => {
    setup();
    const partial = await keywordsFor({ server: "github", tools, provider: providerOf('{"unknown_tool":"无关","pull_request_read":"改动","list_issues":"  "}') });
    expect(partial).toEqual({ pull_request_read: "改动" });

    const useless = await keywordsFor({ server: "other", tools, provider: providerOf('{"unknown_tool":"无关"}') });
    expect(useless).toBeUndefined();
  });

  it("模型报错或输出不是 JSON 时返回 undefined，且不写盘", async () => {
    const file = setup();
    const broken: LlmProvider = { name: "fake", modelVersion: "fake:light", complete: async () => { throw new Error("boom"); } };
    expect(await keywordsFor({ server: "github", tools, provider: broken })).toBeUndefined();
    expect(readKeywordCache(file).github).toBeUndefined();

    expect(await keywordsFor({ server: "github", tools, provider: providerOf("这不是 JSON") })).toBeUndefined();
    expect(readKeywordCache(file).github).toBeUndefined();
  });

  it("没给 provider 就不生成（降级为只用英文描述）", async () => {
    setup();
    expect(await keywordsFor({ server: "github", tools })).toBeUndefined();
  });
});
