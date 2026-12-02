import { describe, expect, it } from "vitest";

import { jsonSyntaxIssue } from "./jsonSyntax";

describe("MCP 配置的 JSON 语法检查", () => {
  it("合法 JSON 不报", () => {
    expect(jsonSyntaxIssue('{"mcpServers":{"demo":{"command":"node"}}}')).toBeUndefined();
  });

  it("合法但结构不对的不归它管", () => {
    expect(jsonSyntaxIssue('{"demo":{"command":"node"}}')).toBeUndefined();
  });

  it("尾逗号只报位置，不猜原因", () => {
    const issue = jsonSyntaxIssue('{\n  "a": 1,\n}');
    expect(issue).toMatch(/第 3 行第 \d+ 列附近有语法错误/);
    expect(issue).not.toMatch(/双引号|逗号|冒号/);
  });

  it("缺冒号只报位置", () => {
    expect(jsonSyntaxIssue('{"a" 1}')).toMatch(/第 1 行第 \d+ 列附近有语法错误/);
  });

  it("括号没闭合只报位置", () => {
    expect(jsonSyntaxIssue('{"a":1')).toMatch(/第 1 行第 \d+ 列附近有语法错误/);
  });

  it("多写一个括号只报位置", () => {
    expect(jsonSyntaxIssue('{"a":1}}')).toMatch(/第 1 行第 \d+ 列附近有语法错误/);
  });

  it("提示里带上出错行附近的原文", () => {
    expect(jsonSyntaxIssue('{\n  "a": 1\n  "b": 2\n}')).toContain('"b": 2');
  });

  it("空文本提示先写内容", () => {
    expect(jsonSyntaxIssue("   ")).toMatch(/空的/);
  });
});
