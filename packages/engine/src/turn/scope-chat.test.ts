import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Exercise, RepositoryAnalysis, RepositoryIndex } from "@codebase-tutor/domain";

import type { LlmCompletion, LlmCompletionInput, LlmProvider } from "../application/port/llm-provider.js";
import { buildSearchCorpus } from "../source/search-code.js";
import { mapChat, practiceChat, type MapChatProgress, type ScopedChatTurn } from "./run-turn.js";

function fakeProvider(): { provider: LlmProvider; calls: LlmCompletionInput[] } {
  const calls: LlmCompletionInput[] = [];
  const provider: LlmProvider = {
    name: "fake-provider",
    modelVersion: "fake:model",
    async complete(input: LlmCompletionInput): Promise<LlmCompletion> {
      calls.push(input);
      return { text: "好的，基于上下文回答。", usage: { inputTokens: 10, outputTokens: 5 }, finishReason: "stop" };
    }
  };
  return { provider, calls };
}

const analysis = {
  repositoryId: "repo_test",
  generatedAt: new Date().toISOString(),
  graph: {
    imports: {
      "src/app.ts": ["src/config.ts"],
      "src/config.ts": ["src/paths.ts"],
      "src/boot.ts": ["src/app.ts"],
      "src/ui/theme.ts": ["src/boot.ts"],
      "src/utils/normalize.ts": ["src/config.ts"]
    },
    calls: [], symbols: [], entrypoints: [],
    semanticBackend: "static", lspStatus: []
  },
  implementations: [],
  versionStamp: "v1"
} as unknown as RepositoryAnalysis;

const exercise = {
  id: "ex1",
  kind: "change_localization",
  title: "修改定位",
  prompt: "需要修改 bootstrap 的局部行为，选择必须首先修改的源码文件。",
  inputMode: "multi_select",
  gradingMode: "set_match",
  options: [
    { id: "a", label: "src/app.ts" },
    { id: "b", label: "src/config.ts" }
  ],
  anchors: [{ path: "src/app.ts", line: 4 }],
  contentVersion: "v1",
  targetUnitId: "u1",
  createdAt: new Date().toISOString()
} as unknown as Exercise;

describe("mapChat", () => {
  it("上下文包含教学域文件与依赖关系，回复与 usage 透传", async () => {
    const { provider, calls } = fakeProvider();
    const result = await mapChat({
      repoPath: import.meta.dirname,
      analysis,
      scopePaths: ["src/app.ts"],
      path: "src/app.ts",
      content: "为什么要分层？",
      provider,
    });
    expect(result.reply).toContain("基于上下文");
    expect(result.provider).toBe("fake:model");
    expect(result.usage?.inputTokens).toBe(10);
    const user = calls[0].user;
    expect(user).toContain("项目结构全景");
    expect(user).toContain("src/utils/ 共 1 个文件：normalize.ts");
    expect(user).toContain("当前选中范围：学习者在架构图选中的模块，含 1 个已分析文件");
    expect(user).toContain("src/app.ts");
    expect(user).toContain("src/config.ts");
    expect(user).toContain("src/paths.ts");
    expect(user).toContain("src/boot.ts");
    expect(user).toContain("src/ui/theme.ts");
    expect(user).toContain("为什么要分层？");
  });

  it("工具循环：模型请求 read_file → 引擎执行并回喂 → 汇总 usage 与 fileReads", async () => {
    const script: LlmCompletion[] = [
      { text: "", toolCalls: [{ id: "call_a", name: "read_file", argumentsJson: JSON.stringify({ path: "run-turn.ts" }) }], usage: { inputTokens: 100, outputTokens: 20 }, finishReason: "tool_calls" },
      { text: "读完文件后的回答。", usage: { inputTokens: 200, outputTokens: 30 }, finishReason: "stop" }
    ];
    const calls: LlmCompletionInput[] = [];
    const progressEvents: MapChatProgress[] = [];
    let index = 0;
    const provider: LlmProvider = {
      name: "scripted",
      modelVersion: "scripted:model",
      async complete(input) {
        calls.push(input);
        return script[index++] ?? script[script.length - 1];
      }
    };
    const result = await mapChat({
      repoPath: import.meta.dirname,
      analysis,
      path: "src/app.ts",
      content: "run-turn.ts 里定义了什么？",
      provider,
      onProgress: (progress) => progressEvents.push(progress)
    });
    expect(result.reply).toContain("读完文件后的回答");
    expect(progressEvents).toEqual([
      { type: "thinking" },
      { type: "reading", path: "run-turn.ts" },
      { type: "thinking" }
    ]);
    expect(result.usage).toEqual({ inputTokens: 300, outputTokens: 50 });
    // 不给 limit 时按默认窗口预算读到文件末尾
    const wholeFileLines = readFileSync(join(import.meta.dirname, "run-turn.ts"), "utf8").split(/\r?\n/).length;
    const reads = result.fileReads ?? [];
    expect(reads).toHaveLength(1);
    expect(reads[0]).toMatchObject({ path: "run-turn.ts", lines: wholeFileLines, truncated: false, denied: false });
    const second = calls[1];
    expect(second.messages?.[0]).toMatchObject({ role: "user" });
    expect(second.messages?.[0].content).toContain("项目结构全景");
    expect(second.messages?.[0].content).toContain("run-turn.ts 里定义了什么？");
    expect(second.messages?.some((m) => m.role === "assistant" && m.toolCalls?.[0]?.name === "read_file")).toBe(true);
    const toolResult = second.messages?.find((m) => m.role === "tool");
    expect(toolResult?.content).toContain("1| ");
    expect(toolResult?.content).toContain("export");
    expect(calls[0].tools?.[0]?.name).toBe("read_file");
  });

  it("query_facts 这一门：清单里有它、闭包的回话原样喂给模型、且不占读文件额度", async () => {
    const script: LlmCompletion[] = [
      { text: "", toolCalls: [{ id: "call_f", name: "query_facts", argumentsJson: JSON.stringify({ kind: "cfg", path: "src/app.ts" }) }], usage: { inputTokens: 100, outputTokens: 10 }, finishReason: "tool_calls" },
      { text: "按产物说的回答。", usage: { inputTokens: 120, outputTokens: 20 }, finishReason: "stop" }
    ];
    const calls: LlmCompletionInput[] = [];
    let index = 0;
    const provider: LlmProvider = {
      name: "scripted",
      modelVersion: "scripted:model",
      async complete(input) {
        calls.push(input);
        return script[index++] ?? script[script.length - 1];
      }
    };
    const result = await mapChat({
      repoPath: import.meta.dirname,
      analysis,
      path: "src/app.ts",
      content: "这个函数的分支长什么样？",
      provider,
      facts: { inventory: "静态产物在册：cfg 3 文件。", apply: () => "语言 typescript，backend ast\npick@3-5 复杂度 2，块 6、边 6" }
    });
    expect(result.reply).toContain("按产物说的回答");
    expect(calls[0].tools?.map((tool) => tool.name)).toContain("query_facts");
    expect(calls[0].user ?? calls[0].messages?.[0]?.content ?? "").toContain("静态产物在册");
    const second = calls[1];
    expect(second.messages?.find((m) => m.role === "tool")?.content).toContain("复杂度 2");
    expect(result.fileReads ?? [], "查产物不是读源码，一行文件额度都不该占").toEqual([]);
  });

  it("回合内压缩：早期 reasoning 丢弃、最近一轮原样回传；正文折叠按窗口占用，见 tool-loop 单测", async () => {
    const script: LlmCompletion[] = [
      { text: "", toolCalls: [{ id: "call_a", name: "read_file", argumentsJson: JSON.stringify({ path: "run-turn.ts" }) }], reasoningContent: "思考A1", usage: { inputTokens: 100, outputTokens: 20 }, finishReason: "tool_calls" },
      { text: "", toolCalls: [{ id: "call_b", name: "read_file", argumentsJson: JSON.stringify({ path: "scope-chat.test.ts" }) }], reasoningContent: "思考A2", usage: { inputTokens: 150, outputTokens: 25 }, finishReason: "tool_calls" },
      { text: "", toolCalls: [{ id: "call_c", name: "read_file", argumentsJson: JSON.stringify({ path: "prompts.ts" }) }], reasoningContent: "思考A3", usage: { inputTokens: 150, outputTokens: 25 }, finishReason: "tool_calls" },
      { text: "三轮后的回答。", usage: { inputTokens: 200, outputTokens: 30 }, finishReason: "stop" }
    ];
    const calls: LlmCompletionInput[] = [];
    let index = 0;
    const provider: LlmProvider = {
      name: "scripted",
      modelVersion: "scripted:model",
      async complete(input) {
        calls.push(input);
        return script[index++] ?? script[script.length - 1];
      }
    };
    const result = await mapChat({ repoPath: import.meta.dirname, analysis, path: "src/app.ts", content: "两个文件的实现差异？", provider, });
    expect(result.reply).toContain("三轮后的回答");
    /*
      保留窗口 2 轮（`TOOL_CONTEXT_KEEP_ROUNDS`）：第 4 次请求带 3 轮历史，最早一轮已折叠。
      各次请求引用同一个 messages 数组，折叠就地生效。
    */
    const fourth = calls[3];
    const toolResults = fourth.messages?.filter((m) => m.role === "tool") ?? [];
    expect(toolResults, "三轮读取都在").toHaveLength(3);
    const assistants = fourth.messages?.filter((m) => m.role === "assistant") ?? [];
    // 下一轮用不上推理内容，旧的一律丢；最近一轮原样回传（协议要求）
    expect(assistants.slice(0, 2).every((m) => m.reasoningContent === undefined)).toBe(true);
    expect(assistants[2].reasoningContent).toBe("思考A3");
  });


  it("回复达到预算上限：finishReason=length 时尾附截断声明，半截句子不裸奔", async () => {
    const provider: LlmProvider = {
      name: "capped",
      modelVersion: "capped:model",
      async complete(): Promise<LlmCompletion> {
        return { text: "这句话说到一半就被", usage: { inputTokens: 10, outputTokens: 1_000 }, finishReason: "length" };
      }
    };
    const result = await mapChat({ repoPath: import.meta.dirname, analysis, content: "讲详细点", provider, });
    expect(result.reply).toBe("这句话说到一半就被\n\n（回复因达到输出长度上限被截断，说「继续」可以接着讲。）");
  });

  it("画布上送选中范围：只注入已分析路径的「当前选中范围」清单（含 L1 职责），未分析路径被丢弃", async () => {
    const { provider, calls } = fakeProvider();
    const index = { repositoryId: "repo_test", files: [{ path: "src/app.ts", lines: 120 }, { path: "src/config.ts", lines: 30 }] } as unknown as RepositoryIndex;
    const search = buildSearchCorpus(index, analysis, new Map([["src/app.ts", "装配应用入口"], ["src/config.ts", "读取并校验配置"]]));
    await mapChat({ repoPath: import.meta.dirname, analysis, scopePaths: ["src/app.ts", "src/config.ts", "README.md"], content: "这个模块依赖谁？", provider, search });
    const user = calls[0].user;
    expect(user).toContain("当前选中范围：学习者在架构图选中的模块，含 2 个已分析文件");
    expect(user).toContain("src/app.ts（120 行）：装配应用入口");
    expect(user).not.toContain("README.md");
  });

  it("绑定目录：给该目录下的已分析文件清单，不把目录当文件读", async () => {
    const { provider, calls } = fakeProvider();
    const withDir = { ...analysis, graph: { ...analysis.graph, imports: { "src/a.ts": [], "src/b.ts": [], "src/deep/c.ts": [], "other/d.ts": [] } } } as unknown as RepositoryAnalysis;
    await mapChat({ repoPath: import.meta.dirname, analysis: withDir, path: "src", content: "这个目录干什么", provider });
    const user = calls[0].user;
    expect(user).toContain("绑定目录 src（该目录下 3 个已分析文件）");
    expect(user).toContain("src/a.ts");
    expect(user).toContain("src/deep/c.ts");
    expect(user).not.toContain("other/d.ts");
    expect(user, "目录不该走绑定文件摘录").not.toContain("绑定文件");
  });

  it("选中范围清单全部未分析 → 不注入选中范围段，按全局视野作答", async () => {
    const { provider, calls } = fakeProvider();
    await mapChat({ repoPath: import.meta.dirname, analysis, scopePaths: ["nowhere/x.ts", "nowhere/y.ts", "nowhere/x.ts"], content: "问", provider, });
    expect(calls[0].user).toContain("项目结构全景");
    expect(calls[0].user).not.toContain("当前选中范围");
  });

  it("选中范围内的文件数超上限 → 逐个列前 60 并明示余量与 search_code 出口", async () => {
    const { provider, calls } = fakeProvider();
    const files = Array.from({ length: 65 }, (_, i) => `src/mod/f${i}.ts`);
    const wide = { ...analysis, graph: { ...analysis.graph, imports: Object.fromEntries(files.map((file) => [file, []])) } } as unknown as RepositoryAnalysis;
    await mapChat({ repoPath: import.meta.dirname, analysis: wide, scopePaths: files, content: "问", provider, });
    const user = calls[0].user;
    expect(user).toContain("含 65 个已分析文件");
    expect(user).toContain("其余 5 个文件未列出");
  });

  it("最近对话窗口：按时间序注入在代码上下文与问题之间，历史原文不逐轮截断，空内容不生成行", async () => {
    const { provider, calls } = fakeProvider();
    await mapChat({
      repoPath: import.meta.dirname, analysis, content: "第二点再展开讲", provider,
      history: [
        { role: "user", content: "这个模块的分层有哪些？" },
        { role: "assistant", content: "长".repeat(500) },
        { role: "user", content: "   \n  " }
      ]
    });
    const user = calls[0].user ?? "";
    expect(user).toContain("最近对话（此前轮次，按时间序");
    expect(user).toContain("学习者: 这个模块的分层有哪些？");
    expect(user).toContain("长".repeat(500));
    expect(user.indexOf("最近对话")).toBeLessThan(user.indexOf("学习者的问题：第二点再展开讲"));
    expect(user.indexOf("最近对话")).toBeGreaterThan(user.indexOf("项目结构全景"));
    expect(user.match(/(学习者|助手): /g)?.filter((line) => line === "助手: ").length).toBe(1);
  });

  it("窗口还宽时历史整段留着（不再只取最后 6 条）；无历史不注入空段", async () => {
    const { provider, calls } = fakeProvider();
    const turns = Array.from({ length: 8 }, (_, i): ScopedChatTurn => ({ role: i % 2 ? "assistant" : "user", content: `轮次${i}` }));
    await mapChat({ repoPath: import.meta.dirname, analysis, content: "问", history: turns, provider, });
    for (const turn of turns) expect(calls[0].user).toContain(turn.content);
    const fresh = fakeProvider();
    await mapChat({ repoPath: import.meta.dirname, analysis, content: "首问", provider: fresh.provider, });
    expect(fresh.calls[0].user).not.toContain("最近对话");
  });

  it("历史装不下本轮空间时才折：留最早与最近、中间换占位，本轮引用到的那条按词法找回", async () => {
    const previous = process.env.TUTOR_CONTEXT_WINDOW_TOKENS;
    // 窗口 10000 token 时对话份额约 2000 字符，下面的历史约 2200 字符
    process.env.TUTOR_CONTEXT_WINDOW_TOKENS = "10000";
    try {
      const { provider, calls } = fakeProvider();
      const history: ScopedChatTurn[] = [
        { role: "user", content: "开场：这个仓怎么分层" },
        { role: "assistant", content: "开场答：按主干、设施、外部三档。" },
        { role: "user", content: `中段一问${"聊".repeat(300)}` },
        { role: "assistant", content: `中段一答${"聊".repeat(300)}` },
        { role: "assistant", content: "装配清单里有一处 蓝绿发布锚点：它落在 registry.ts。" },
        { role: "user", content: `中段二问${"聊".repeat(300)}` },
        { role: "assistant", content: `中段二答${"聊".repeat(300)}` },
        { role: "user", content: `中段三问${"聊".repeat(300)}` },
        { role: "assistant", content: `中段三答${"聊".repeat(300)}` },
        { role: "user", content: `中段四问${"聊".repeat(300)}` },
        { role: "user", content: "最近的问题" },
        { role: "assistant", content: "最近的回答" }
      ];
      const result = await mapChat({ repoPath: import.meta.dirname, analysis, content: "蓝绿发布锚点在哪一行？", history, provider, });
      const user = calls[0].user ?? "";
      expect(user).toContain("开场：这个仓怎么分层");
      expect(user).toContain("最近的回答");
      expect(user).toContain("中间 4 条对话已折叠");
      expect(user).not.toContain("中段一问");
      expect(user).toContain("蓝绿发布锚点：它落在 registry.ts");
      expect(result.conversation).toMatchObject({ recalledMessages: 1, foldedMessages: 3 });
    } finally {
      if (previous === undefined) delete process.env.TUTOR_CONTEXT_WINDOW_TOKENS;
      else process.env.TUTOR_CONTEXT_WINDOW_TOKENS = previous;
    }
  });
});

describe("practiceChat", () => {
  it("上下文包含题面与选项，但不含判分答案", async () => {
    const { provider, calls } = fakeProvider();
    const result = await practiceChat({
      repoPath: import.meta.dirname,
      exercise,
      content: "为什么不是 config.ts？",
      provider,
    });
    const user = calls[0].user;
    expect(user).toContain("修改定位");
    expect(user).toContain("src/app.ts");
    expect(user).toContain("为什么不是 config.ts？");
    expect(user).not.toContain("expectedIds");
    expect(user).not.toContain("answerKey");
    expect(result.reply).toContain("基于上下文");
  });

  it("讲解模式按开关切换边界：未开启只做三件事，开启才给答案与推导", async () => {
    const off = fakeProvider();
    await practiceChat({ repoPath: import.meta.dirname, exercise, content: "这题选什么？", provider: off.provider });
    expect(off.calls[0].system, "未提交时三件事").toContain("本题尚未提交，只做三件事");
    expect(off.calls[0].system).toContain("不给答案、不给完整推理链、不写代码");
    expect(off.calls[0].system).not.toContain("【讲解】");

    const on = fakeProvider();
    await practiceChat({ repoPath: import.meta.dirname, exercise, content: "讲讲这题", provider: on.provider, explainMode: true });
    expect(on.calls[0].system).toContain("【讲解】学习者已提交本题");
    expect(on.calls[0].system).toContain("给出答案与完整推导");
    expect(on.calls[0].system).not.toContain("本题尚未提交");
  });

  it("最近对话注入在题面上下文与追问之间；无历史不注入空段", async () => {
    const { provider, calls } = fakeProvider();
    await practiceChat({
      repoPath: import.meta.dirname, exercise, content: "为什么不是 app.ts？", provider,
      history: [{ role: "user", content: "这题选什么？" }, { role: "assistant", content: "建议选 config.ts，因为装配从它读起。" }]
    });
    const user = calls[0].user ?? "";
    expect(user).toContain("学习者: 这题选什么？");
    expect(user).toContain("助手: 建议选 config.ts");
    expect(user.indexOf("最近对话")).toBeGreaterThan(user.indexOf("练习上下文："));
    expect(user.indexOf("最近对话")).toBeLessThan(user.indexOf("学习者的追问："));
    const fresh = fakeProvider();
    await practiceChat({ repoPath: import.meta.dirname, exercise, content: "问", provider: fresh.provider, });
    expect(fresh.calls[0].user).not.toContain("最近对话");
  });
});

describe("工作区 prompt 单源", () => {
  it("map：系统提示词讲清工作区边界", async () => {
    const { provider, calls } = fakeProvider();
    await mapChat({ repoPath: import.meta.dirname, analysis, path: "src/app.ts", content: "一次请求怎么走？", provider });
    expect(calls[0].system).toContain("架构全景");
  });

  it("practice：不透露判分标准", async () => {
    const { provider, calls } = fakeProvider();
    await practiceChat({ repoPath: import.meta.dirname, exercise, content: "为什么？", provider });
    expect(calls[0].system).toContain("判分标准没有提供给你");
  });
});
