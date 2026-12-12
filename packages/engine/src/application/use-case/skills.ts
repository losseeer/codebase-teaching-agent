/** 用户技能：列表、读写、新建、上传、删除。所有路径限定在用户技能目录下。 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { unzipSync } from "fflate";

import { EXERCISE_SKILL, checkSkill } from "../../exercises/skill-check.js";

import { skillsFs } from "../../infrastructure/composition-root.js";
import { diffLines, hunksOf, readLines, type SkillDiffReport, type SkillFileDiff } from "./skill-diff.js";

const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const MAX_FILE = 100_000;
const MAX_TOTAL = 1_000_000;
const TEXT_EXT = /\.(md|txt|json)$/i;

export interface SkillItem {
  name: string;
  description: string;
  /** 出厂包里存在同名技能。 */
  bundled: boolean;
  /** 同名但内容与出厂版不同；`.bak-*` 不算技能内容。 */
  modified: boolean;
  files: string[];
}
export type SkillResult<T> = { ok: true; value: T } | { ok: false; error: string };

const message = (error: unknown): string => error instanceof Error ? error.message : String(error);

function userRoot(): string {
  return resolve(skillsFs.skillDirectories()[0]);
}

function skillDir(name: string): string {
  if (!NAME.test(name) || name.includes("__")) throw new Error("技能名不合规：小写字母/数字/连字符/下划线，≤40 字");
  const dir = resolve(userRoot(), name);
  if (!dir.startsWith(userRoot() + sep)) throw new Error("技能路径越界");
  return dir;
}

/** 同名技能的正文是否与出厂一致：路径集合与每个文件的哈希都要对得上。 */
function sameAsBundled(bundledDir: string, userDir: string): boolean {
  const expected = skillsFs.skillContentHashes(bundledDir);
  const actual = skillsFs.skillContentHashes(userDir);
  if (Object.keys(expected).length !== Object.keys(actual).length) return false;
  return Object.entries(expected).every(([path, digest]) => actual[path] === digest);
}

export function listSkillsUseCase(): SkillItem[] {
  const root = userRoot();
  if (!existsSync(root)) return [];
  const source = skillsFs.bundledSkillSource();
  const bundled = new Set(source && existsSync(source)
    ? readdirSync(source).filter((entry) => statSync(join(source, entry)).isDirectory())
    : []);
  return skillsFs.listSkills([root]).skills.map((skill) => {
    const isBundled = bundled.has(skill.name) && Boolean(source);
    return {
      name: skill.name,
      description: skill.description,
      bundled: isBundled,
      modified: isBundled && !sameAsBundled(join(source as string, skill.name), join(root, skill.name)),
      files: skillsFs.listSkillFiles(skill.name, [root])
    };
  });
}

/** 可编辑的附属文件：顶层 SKILL.md 或顶层小写名 .md/.json；不接子目录与备份。 */
const FILE_NAME = /^(SKILL\.md|[a-z0-9][a-z0-9_-]{0,39}\.(md|json))$/;

function skillFilePath(name: string, file: string): string {
  if (!FILE_NAME.test(file) || file.includes("__")) throw new Error("文件名不合规：顶层 .md / .json，小写字母、数字、连字符、下划线，≤40 字");
  const dir = skillDir(name);
  const path = resolve(dir, file);
  if (!path.startsWith(dir + sep)) throw new Error("文件路径越界");
  return path;
}

function checkSyntax(file: string, text: string): void {
  if (file.endsWith(".json")) {
    try { JSON.parse(text); } catch { throw new Error(`${file} 不是合法 JSON，改正后再保存`); }
  }
}

export function readSkillUseCase(name: string, file = "SKILL.md"): SkillResult<{ text: string; files: string[] }> {
  try {
    const path = skillFilePath(name, file);
    if (!existsSync(path)) return { ok: false, error: `这份技能没有 ${file}` };
    return { ok: true, value: { text: readFileSync(path, "utf8"), files: skillsFs.listSkillFiles(name, [userRoot()]) } };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

export function writeSkillUseCase(name: string, text: string, file = "SKILL.md"): SkillResult<{ files: string[] }> {
  try {
    checkSyntax(file, text);
    if (file === "SKILL.md" && !text.trimStart().startsWith("---")) return { ok: false, error: "SKILL.md 开头要有 frontmatter（---）" };
    const dir = skillDir(name);
    mkdirSync(dir, { recursive: true });
    const path = skillFilePath(name, file);
    if (existsSync(path)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      writeFileSync(`${path}.bak-${stamp}`, readFileSync(path));
    }
    writeFileSync(path, text, "utf8");
    return { ok: true, value: { files: skillsFs.listSkillFiles(name, [userRoot()]) } };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

/** 在技能目录里新建一个空文件；同名拒绝，不静默覆盖。 */
export function createSkillFileUseCase(name: string, file: string, text = ""): SkillResult<{ files: string[] }> {
  try {
    checkSyntax(file, text);
    const path = skillFilePath(name, file);
    if (existsSync(path)) return { ok: false, error: `${file} 已存在，请直接编辑` };
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, "utf8");
    return { ok: true, value: { files: skillsFs.listSkillFiles(name, [userRoot()]) } };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

const TEMPLATE = (name: string): string => `---
name: ${name}
description: 一句话说明什么时候用它
---

# ${name}

步骤：
1. 
`;

export function createSkillUseCase(name: string): SkillResult<{ text: string; files: string[] }> {
  try {
    const dir = skillDir(name);
    if (existsSync(join(dir, "SKILL.md"))) return { ok: false, error: "同名技能已存在" };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), TEMPLATE(name), "utf8");
    return { ok: true, value: { text: TEMPLATE(name), files: ["SKILL.md"] } };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

export function deleteSkillUseCase(name: string): SkillResult<{ name: string }> {
  try {
    const dir = skillDir(name);
    if (!existsSync(dir)) return { ok: false, error: "技能不存在" };
    rmSync(dir, { recursive: true, force: true });
    return { ok: true, value: { name } };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

export function uploadSkillUseCase(name: string, fileName: string, base64: string): SkillResult<{ files: string[] }> {
  try {
    const dir = skillDir(name);
    const data = Buffer.from(base64, "base64");
    if (data.length > MAX_TOTAL) return { ok: false, error: "文件超过 1MB" };
    const files = new Map<string, Uint8Array>();
    if (/\.zip$/i.test(fileName)) {
      const entries = unzipSync(new Uint8Array(data));
      for (const [path, content] of Object.entries(entries)) {
        if (!TEXT_EXT.test(path) || path.endsWith("/")) continue;
        if (content.length > MAX_FILE) return { ok: false, error: `文件过大：${path}` };
        files.set(path, content);
      }
    } else if (/\.md$/i.test(fileName)) {
      files.set("SKILL.md", new Uint8Array(data));
    } else {
      return { ok: false, error: "只支持 .md 或 .zip" };
    }
    const paths = [...files.keys()];
    const prefix = paths.every((path) => path.includes("/")) ? paths[0].slice(0, paths[0].indexOf("/") + 1) : "";
    const main = files.get(`${prefix}SKILL.md`);
    if (!main) return { ok: false, error: "压缩包里找不到 SKILL.md" };
    mkdirSync(dir, { recursive: true });
    for (const [path, content] of files) {
      const rel = path.slice(prefix.length);
      if (rel.startsWith("/") || rel.includes("..") || rel.includes("\\")) return { ok: false, error: `路径越界：${path}` };
      const target = resolve(dir, rel);
      if (!target.startsWith(dir + sep)) return { ok: false, error: `路径越界：${path}` };
      mkdirSync(join(target, ".."), { recursive: true });
      writeFileSync(target, content);
    }
    return { ok: true, value: { files: skillsFs.listSkillFiles(name, [userRoot()]) } };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

/** 与出厂版本的逐文件行级差异；界面常驻显示，不需要点按钮触发。 */
export function skillDiffUseCase(name: string): SkillResult<SkillDiffReport> {
  try {
    const dir = skillDir(name);
    const source = skillsFs.bundledSkillSource();
    const bundledDir = source ? join(source, name) : "";
    const bundled = Boolean(bundledDir) && existsSync(bundledDir);
    const ownFiles = existsSync(dir) ? Object.keys(skillsFs.skillContentHashes(dir)) : [];
    if (!bundled) {
      return { ok: true, value: { bundled: false, files: ownFiles.map((file) => ({ file, status: "added" as const, hunks: [readLines(join(dir, file)).map((text) => ({ kind: "add" as const, text }))] })) } };
    }
    const expected = Object.keys(skillsFs.skillContentHashes(bundledDir));
    const files: SkillFileDiff[] = [];
    for (const file of expected) {
      const before = readLines(join(bundledDir, file));
      if (!ownFiles.includes(file)) {
        files.push({ file, status: "removed", hunks: [before.map((text) => ({ kind: "del", text }))] });
        continue;
      }
      const hunks = hunksOf(diffLines(before, readLines(join(dir, file))));
      if (hunks.length) files.push({ file, status: "modified", hunks });
    }
    for (const file of ownFiles.filter((item) => !expected.includes(item))) {
      files.push({ file, status: "added", hunks: [readLines(join(dir, file)).map((text) => ({ kind: "add", text }))] });
    }
    return { ok: true, value: { bundled: true, files } };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}

/** 显式校验一份技能：语法问题保存时已挡住，这里查内容与考点表是否完整。 */
export function verifySkillUseCase(name: string): SkillResult<{ errors: string[]; warnings: string[] }> {
  try {
    const bodyOf = (skill: string, file = "SKILL.md"): string | undefined => {
      if (skill !== name) return undefined;
      try { return readFileSync(skillFilePath(name, file), "utf8"); } catch { return undefined; }
    };
    return { ok: true, value: checkSkill(bodyOf, { name, strict: name === EXERCISE_SKILL }) };
  } catch (error) {
    return { ok: false, error: message(error) };
  }
}
