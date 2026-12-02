/** MCP 配置编辑器的 JSON 语法检查：只报出错位置，不做原因归因。 */

/** 取错误位置附近的一小段原文，便于一眼看到问题字符。 */
function locate(text: string, line: number, column: number): string {
  const source = text.split("\n")[line - 1] ?? "";
  const start = Math.max(0, column - 21);
  const snippet = source.slice(start, start + 40).trim();
  return snippet
    ? `第 ${line} 行第 ${column} 列附近有语法错误：${snippet}`
    : `第 ${line} 行第 ${column} 列附近有语法错误`;
}

/**
  返回形如「第 3 行第 1 列附近有语法错误：}」；语法合法时返回 undefined。
  只给位置：V8 的报错说的是「它期望什么」，未必是用户实际写错的地方（尾逗号会被报成「期望属性名」）。
*/
export function jsonSyntaxIssue(text: string): string | undefined {
  if (!text.trim()) return "配置是空的，先写一个 mcpServers 对象。";
  try {
    JSON.parse(text);
    return undefined;
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : String(reason);
    // V8 自带行列；其它引擎（如 Safari 的 JavaScriptCore）只给一句话，退化成无位置提示
    const located = /line\s+(\d+)\s+column\s+(\d+)/i.exec(message);
    if (located) return locate(text, Number(located[1]), Number(located[2]));
    return "JSON 语法不合法，但当前引擎没给出行列。";
  }
}
