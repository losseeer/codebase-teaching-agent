import { describe, expect, it } from "vitest";

import { jsonSyntaxIssue } from "./jsonSyntax";

describe("MCP 配置的 JSON 语法检查", () => {
  it("合法 JSON 不报", () => {
    expect(jsonSyntaxIssue('{"mcpServers":{"demo":{"command":"node"}}}')).toBeUndefined();
  });

  it("合法但结构不对的不归它管", () => {
    expect(jsonSyntaxIssue('{"demo":{"command":"node"}}')).toBeUndefined();
  });

  it("尾逗号给出行列", () => {
    expect(jsonSyntaxIssue('{\n  "a": 1,\n}')).toMatch(/第 3 行第 \d+ 列/);
  });

  it("缺冒号说明原因", () => {
    expect(jsonSyntaxIssue('{"a" 1}')).toMatch(/冒号/);
  });

  it("括号没闭合说明不完整", () => {
    expect(jsonSyntaxIssue('{"a":1')).toMatch(/不完整/);
  });

  it("多写一个括号会被指出", () => {
    expect(jsonSyntaxIssue('{"a":1}}')).toMatch(/多余字符/);
  });

  it("空文本提示先写内容", () => {
    expect(jsonSyntaxIssue("   ")).toMatch(/空的/);
  });
});
