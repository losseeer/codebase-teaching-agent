/**
  [DEV ONLY] 把版本历史里内容完全重复的条目去掉（回滚追加留下的副本）。
  按 body 内容去重，保留首次出现；当前内容对应的那一条一定在保留列表里，否则跳过整张图。
  用法：`tsx dev/mutate/dedupe-diagram-versions.ts <仓库绝对路径> <repositoryId> [--apply]`
  默认只报数不写；`--apply` 才落盘。
*/
import { resolve } from "node:path";

import { TutorDatabase } from "../../src/adapter/outbound/persistence/database.js";

const repoPath = process.argv[2];
const repositoryId = process.argv[3];
const apply = process.argv.includes("--apply");
if (!repoPath || !repositoryId) {
  console.error("用法：tsx dev/mutate/dedupe-diagram-versions.ts <仓库绝对路径> <repositoryId> [--apply]");
  process.exit(2);
}

interface Version {
  at: string;
  note: string;
  body: unknown;
}
interface Payload {
  versions?: Version[];
  [key: string]: unknown;
}

const keyOf = (body: unknown): string => JSON.stringify(body);

const database = new TutorDatabase(resolve(repoPath));
let touched = 0;
let dropped = 0;
for (const row of database.diagrams.list(repositoryId)) {
  const payload = JSON.parse(row.payload) as Payload;
  const versions = payload.versions ?? [];
  if (versions.length < 2) continue;
  const kept: Version[] = [];
  const seen = new Set<string>();
  for (const version of versions) {
    const key = keyOf(version.body);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(version);
  }
  if (kept.length === versions.length) continue;
  const current = keyOf({ ...payload, versions: undefined });
  if (!kept.some((version) => keyOf(version.body) === current)) {
    console.log(`${row.name}：当前内容不在去重结果里，跳过`);
    continue;
  }
  const removed = versions.length - kept.length;
  console.log(`${row.name}：${versions.length} → ${kept.length}（删 ${removed} 条重复）`);
  for (const version of versions) {
    if (kept.includes(version)) continue;
    console.log(`  - ${version.at.slice(11, 19)} ${version.note}`);
  }
  if (apply) {
    database.diagrams.put(repositoryId, row.diagramId, { name: row.name, source: row.source, createdAt: row.createdAt, updatedAt: row.updatedAt, payload: { ...payload, versions: kept } });
  }
  touched += 1;
  dropped += removed;
}
database.close();
console.log(`${apply ? "已写" : "未写（加 --apply 才落盘）"}：涉及 ${touched} 张图，共 ${dropped} 条重复`);
