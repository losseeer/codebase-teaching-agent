import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { executeGrepCode } from "./grep-code.js";
import type { SearchCorpus } from "./search-code.js";

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

const corpusOf = (paths: string[]): SearchCorpus => ({
  entries: paths.map((path) => ({ path, pathWords: path.toLowerCase(), symbols: [], symbolText: "", units: [], summary: "" }))
});

function setup(files: Record<string, string>): { dir: string; corpus: SearchCorpus } {
  root = mkdtempSync(join(tmpdir(), "grep-code-"));
  for (const [name, body] of Object.entries(files)) {
    const target = join(root, name);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, body);
  }
  return { dir: root, corpus: corpusOf(Object.keys(files)) };
}

const run = (corpus: SearchCorpus, args: Record<string, unknown>): ReturnType<typeof executeGrepCode> =>
  executeGrepCode(corpus, root, JSON.stringify(args));

describe("grep_code 的检索与边界", () => {
  it("按行返回 file:line 与片段，计数对得上", () => {
    const { corpus } = setup({ "A.java": "class A {\n  int maxRetries = 3;\n}\n" });
    const out = run(corpus, { pattern: "maxRetries\\s*=" });
    expect(out.content).toContain("A.java:2:");
    expect(out.content).toContain("共 1 处命中");
    expect(out.audit).toMatchObject({ query: "maxRetries\\s*=", hits: 1 });
  });

  it("path 前缀限定范围，范围外的文件不参与", () => {
    const { corpus } = setup({ "a/Hit.java": "target\n", "b/Miss.java": "target\n" });
    const out = run(corpus, { pattern: "target", path: "a/" });
    expect(out.content).toContain("a/Hit.java:1:");
    expect(out.content).not.toContain("b/Miss.java");
    expect(out.audit.hits).toBe(1);
  });

  it("glob 只认扩展名写法；别的形状直接报错，不猜", () => {
    const { corpus } = setup({ "A.java": "target\n", "B.ts": "target\n" });
    expect(run(corpus, { pattern: "target", glob: "**/*.ts" }).content).toContain("B.ts:1:");
    expect(run(corpus, { pattern: "target", glob: "src/**" }).content).toContain("只支持");
  });

  it("RE2 不支持的语法显式报错，并指出原因", () => {
    const { corpus } = setup({ "A.java": "target\n" });
    const out = run(corpus, { pattern: "(?=target)" });
    expect(out.content).toContain("正则不被支持");
    expect(out.content).toContain("lookahead");
    expect(out.audit.hits).toBe(0);
  });

  it("无命中时给放宽建议", () => {
    const { corpus } = setup({ "A.java": "target\n" });
    const out = run(corpus, { pattern: "not-there" });
    expect(out.content).toContain("没有命中");
    expect(out.audit.hits).toBe(0);
  });

  it("命中行里的密钥形态被隐去，不把凭据带进上下文", () => {
    const { corpus } = setup({ "A.java": "String key = \"sk-abcdefghijklmnop1234\";\n" });
    const out = run(corpus, { pattern: "sk-" });
    expect(out.content).toContain("[疑似密钥，已隐去]");
    expect(out.content).not.toContain("sk-abcdefghijklmnop");
  });

  it("指数回溯的模式不退化成卡死：RE2 是线性时间", () => {
    const { corpus } = setup({ "A.java": `${"a".repeat(200)}!\n` });
    const started = performance.now();
    const out = run(corpus, { pattern: "(a+)+$" });
    expect(performance.now() - started).toBeLessThan(500);
    expect(out.content).toContain("没有命中");
  });

  it("单文件超过 5 处时只列前 5 条，并说明还有多少未列出", () => {
    const body = Array.from({ length: 9 }, () => "target").join("\n");
    const { corpus } = setup({ "A.java": `${body}\n` });
    const out = run(corpus, { pattern: "target" });
    expect(out.content).toContain("还有 4 处未列出");
    expect(out.audit.hits).toBe(9);
  });
});
