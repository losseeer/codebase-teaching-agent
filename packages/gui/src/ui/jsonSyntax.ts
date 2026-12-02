/** MCP 配置编辑器的 JSON 语法检查：把引擎的英文报错转成可定位到行列的中文提示。 */

/** 报错原文 → 中文说明；V8 的措辞稳定，按前缀匹配即可。 */
const REASONS: Array<[RegExp, string]> = [
  [/^Expected double-quoted property name/i, "属性名要用双引号"],
  [/^Expected ':' after property name/i, "属性名后面缺冒号"],
  [/^Expected ',' or '}' after property value/i, "值后面缺逗号或右括号"],
  [/^Expected ',' or ']' after array element/i, "数组元素后面缺逗号或右方括号"],
  [/^Expected property name or '}'/i, "这里应该是属性名或右括号，键要用双引号"],
  [/^Unexpected non-whitespace character after JSON/i, "JSON 已经结束，后面还有多余字符"],
  [/^Unexpected end of JSON input/i, "JSON 不完整：检查括号与引号是否成对"],
  [/^Unexpected token/i, "出现了不该有的字符"],
  [/Unterminated string/i, "字符串没有闭合"],
  [/Bad escaped character|Bad control character/i, "字符串里的转义写法不对"]
];

function explain(message: string, atEnd: boolean): string {
  // 报错位置已经到文本末尾时，缺的是收尾的括号或引号，不是逗号
  if (atEnd && /^Expected/i.test(message)) return "JSON 不完整：结尾还缺括号或引号";
  for (const [pattern, text] of REASONS) if (pattern.test(message)) return text;
  return "JSON 语法不合法";
}

/** 返回形如「第 3 行第 8 列：值后面缺逗号或右括号」；语法合法时返回 undefined。 */
export function jsonSyntaxIssue(text: string): string | undefined {
  if (!text.trim()) return "配置是空的，先写一个 mcpServers 对象。";
  try {
    JSON.parse(text);
    return undefined;
  } catch (reason) {
    const message = reason instanceof Error ? reason.message : String(reason);
    // V8 自带行列；其它引擎（如 Safari 的 JavaScriptCore）只给一句话，退化成无位置提示
    const located = /line\s+(\d+)\s+column\s+(\d+)/i.exec(message);
    const positioned = /position\s+(\d+)/i.exec(message);
    const atEnd = positioned ? Number(positioned[1]) >= text.trimEnd().length : false;
    const where = located ? `第 ${located[1]} 行第 ${located[2]} 列：` : "";
    return `${where}${explain(message, atEnd)}。`;
  }
}
