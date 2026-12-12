/** 技能正文与出厂版本的逐行差异：供技能弹窗常驻展示，不需要用户点按钮。 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { SkillResult } from "./skills.js";

export type DiffKind = "same" | "add" | "del";

export interface DiffLine {
  kind: DiffKind;
  text: string;
}

export interface SkillFileDiff {
  file: string;
  status: "added" | "removed" | "modified";
  /** 只含有改动的行段，每段前后各留两行上下文。 */
  hunks: DiffLine[][];
}

export interface SkillDiffReport {
  /** 出厂包里有同名技能；没有的话整份都算用户自建。 */
  bundled: boolean;
  /** 只列出有差异的文件：`added` 是用户多出的，`removed` 是用户删掉的。 */
  files: SkillFileDiff[];
}

/** 读文件成行；末尾换行不多算一行。 */
export function readLines(path: string): string[] {
  const text = readFileSync(path, "utf8");
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** 行级 diff：LCS 回溯成 same/add/del 序列。 */
export function diffLines(before: string[], after: string[]): DiffLine[] {
  const rows = before.length;
  const cols = after.length;
  const table: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(cols + 1).fill(0));
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      table[i]![j] = before[i] === after[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < rows && j < cols) {
    if (before[i] === after[j]) {
      out.push({ kind: "same", text: before[i]! });
      i += 1;
      j += 1;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      out.push({ kind: "del", text: before[i]! });
      i += 1;
    } else {
      out.push({ kind: "add", text: after[j]! });
      j += 1;
    }
  }
  while (i < rows) out.push({ kind: "del", text: before[i++]! });
  while (j < cols) out.push({ kind: "add", text: after[j++]! });
  return out;
}

/** 把连续改动切成段，每段前后各带 `context` 行；没有改动的文件返回空。 */
export function hunksOf(lines: DiffLine[], context = 2): DiffLine[][] {
  const keep = new Set<number>();
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let at = Math.max(0, index - context); at <= Math.min(lines.length - 1, index + context); at += 1) keep.add(at);
  });
  const hunks: DiffLine[][] = [];
  let current: DiffLine[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (keep.has(index)) {
      current.push(lines[index]!);
      continue;
    }
    if (current.length) hunks.push(current);
    current = [];
  }
  if (current.length) hunks.push(current);
  return hunks;
}
