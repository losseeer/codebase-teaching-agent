import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import type { ImportJob, RepositoryCatalogEntry, RepositoryFreshness, RepositoryMountReason, ServerEvent } from "@codebase-tutor/contract";
import type { ImportEstimate, RepositoryAnalysis, RepositoryIndex } from "@codebase-tutor/domain";
import type { AuditLine } from "../application/port/audit-sink.js";
import type { ChatStore } from "../application/port/chat-store.js";

import { buildLlmRuntimeProvider } from "../adapter/outbound/llm/runtime.js";
import { budgetExceeded, budgetGateNotice, defaultMonthlyBudgetUsd } from "../cost/cost.js";
import { buildDependencyGraph, graphFromData, impactRadius, serializeGraph } from "@codebase-tutor/analysis";
import { loadSymbolParser } from "@codebase-tutor/analysis";
import { collectFileFacts, saveFileFacts } from "../facts/build.js";
import { fileStructureOf } from "@codebase-tutor/analysis";
import { buildImplementationUnits } from "../implementation/units.js";
import { catalogRepositoryId, hash, id } from "@codebase-tutor/platform";
import { scanRepositoryWithDigests, type RepositoryScan } from "../indexer/indexer.js";
import { tutorDataDir } from "@codebase-tutor/platform";
import { RepositoryWatcher, type WatchStatus } from "../indexer/watcher.js";
import { enrichWithLsp } from "@codebase-tutor/analysis";
import { createSummaryProvider } from "../summarizer/summary-provider.js";
import { summarizeFiles } from "../summarizer/summarizer.js";
import { chatStoreFor } from "../adapter/outbound/persistence/chat-store.js";
import { auditLineFor, Journal, journalFootprint } from "../adapter/outbound/persistence/journal.js";
import { RepositoryHandle } from "../adapter/outbound/persistence/repository-handle.js";
import { traceEngine } from "@codebase-tutor/platform";

/** `analyze` 的产物，不含挂载态字段。 */
type AnalyzedRepository = Omit<ImportedRepository, "watcher" | "freshness" | "watch" | "audit" | "chatStore">;

/** 摘要批次并发数：优先使用接口参数，其次 `TUTOR_SUMMARY_CONCURRENCY`，默认 4，并限制在 1~8。 */
function summaryConcurrencyOf(value?: number): number {
  const env = Number(process.env.TUTOR_SUMMARY_CONCURRENCY ?? "");
  const raw = typeof value === "number" && Number.isFinite(value) && value >= 1
    ? value
    : Number.isFinite(env) && env >= 1 ? env : 4;
  return Math.max(1, Math.min(8, Math.floor(raw)));
}

export interface ImportedRepository {
  path: string;
  index: RepositoryIndex;
  estimate: ImportEstimate;
  analysis: RepositoryAnalysis;
  /** SQLite 连接与审计线生命周期：随挂载创建、随卸载关闭。 */
  handle: RepositoryHandle;
  audit: AuditLine;
  chatStore: ChatStore;
  watcher?: RepositoryWatcher;
  /** 挂载那一刻算出的新鲜度；只报告，不触发重分析。 */
  freshness: RepositoryFreshness;
  watch: WatchStatus;
}

/** 挂载地址簿的路径，`TUTOR_REGISTRY_FILE` 可覆盖。 */
function registryFile(): string {
  return process.env.TUTOR_REGISTRY_FILE ?? join(tutorDataDir(), "repositories.json");
}

function preserveCorruptRegistry(file: string): string {
  const backup = `${file}.corrupt`;
  try { copyFileSync(file, backup); } catch { /* 备份写不动也继续按空清单处理 */ }
  return backup;
}

function readRegistry(): string[] {
  const file = registryFile();
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return [];
    preserveCorruptRegistry(file);
    console.warn(`[registry] 地址簿读不动，本轮按空处理：file=${file} error=${String(error)}`);
    traceEngine("mount", { phase: "registry_unreadable", file }, { traceId: null });
    return [];
  }
  let parsed: { repositories?: unknown };
  try {
    parsed = JSON.parse(text) as { repositories?: unknown };
  } catch (error) {
    const backup = preserveCorruptRegistry(file);
    console.warn(`[registry] 地址簿不是合法 JSON，本轮按空处理：backup=${backup} error=${String(error)}`);
    traceEngine("mount", { phase: "registry_corrupt", file, backup }, { traceId: null });
    return [];
  }
  if (!Array.isArray(parsed.repositories)) return [];
  const seen = new Set<string>();
  return parsed.repositories.filter((item): item is string => typeof item === "string" && item.length > 0 && !seen.has(item) && !!seen.add(item));
}

function writeRegistry(paths: string[]): void {
  const file = registryFile();
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ repositories: paths }, null, 2)}\n`, "utf8");
  renameSync(temp, file);
}

/** 加入地址簿并移到末尾（最近使用的排在后面）。 */
function rememberRepository(repositoryPath: string): void {
  writeRegistry([...readRegistry().filter((item) => item !== repositoryPath), repositoryPath]);
}

/** 只移除地址簿条目，不动仓库的 .tutor 产物。 */
function dropFromRegistry(repositoryId: string): void {
  writeRegistry(readRegistry().filter((item) => catalogRepositoryId(item) !== repositoryId));
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** 同时挂载的仓数上限，每次读 `TUTOR_MAX_MOUNTED`。 */
function maxMounted(): number {
  return Math.max(1, Number(process.env.TUTOR_MAX_MOUNTED ?? 3) || 3);
}

/** 非 git 仓或无提交返回 undefined。 */
function gitHeadOf(repositoryPath: string): string | undefined {
  try {
    const head = execFileSync("git", ["-C", repositoryPath, "rev-parse", "HEAD"], { encoding: "utf8", timeout: 1_500, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return head || undefined;
  } catch {
    return undefined;
  }
}

function stampAndDiff(repositoryPath: string, index: RepositoryIndex, digests?: Map<string, string>): { versionStamp: string; changedFiles: number } {
  let changedFiles = 0;
  // 拼接必须与索引器一致：utf8 读、`path:hash`，用完整 64 位哈希而非索引里的 16 位前缀。
  const contents = index.files.map((file) => {
    let digest = "unreadable";
    const scanned = digests?.get(file.path);
    if (scanned !== undefined) {
      if (file.contentHash && !scanned.startsWith(file.contentHash)) changedFiles += 1;
      return `${file.path}:${scanned}`;
    }
    try {
      digest = hash(readFileSync(join(repositoryPath, file.path), "utf8"));
    } catch {
      changedFiles += 1;
      return `${file.path}:${digest}`;
    }
    if (file.contentHash && !digest.startsWith(file.contentHash)) changedFiles += 1;
    return `${file.path}:${digest}`;
  });
  contents.sort();
  return { versionStamp: `content:${hash(contents.join("\n")).slice(0, 24)}`, changedFiles };
}

/** 判断收录的文件集合与内容哈希是否完全一致；任一侧缺少 `contentHash` 都视为不一致。 */
export function sameIngestedContent(previous: RepositoryIndex, next: RepositoryIndex): boolean {
  if (previous.files.length !== next.files.length) return false;
  const incoming = new Map(next.files.map((file) => [file.path, file.contentHash]));
  return previous.files.every((file) => {
    const before = file.contentHash;
    const after = incoming.get(file.path);
    return Boolean(before) && before === after;
  });
}

/** 新鲜度判定（只报告，不自动重分析）：内容不一致为 stale，HEAD 变化为 drifted，无 HEAD 记录为 unknown。 */
function judgeFreshness(repositoryPath: string, index: RepositoryIndex, analysis: RepositoryAnalysis): RepositoryFreshness {
  const { versionStamp, changedFiles } = stampAndDiff(repositoryPath, index);
  const headNow = gitHeadOf(repositoryPath);
  const contentChanged = versionStamp !== analysis.versionStamp;
  const verdict: RepositoryFreshness["verdict"] = contentChanged
    ? "stale"
    : !analysis.gitHead || !headNow
      ? "unknown"
      : headNow === analysis.gitHead
        ? "fresh"
        : "drifted";
  return {
    verdict,
    analyzedAt: analysis.generatedAt,
    versionStamp,
    contentChanged,
    changedFiles,
    ...(analysis.gitHead ? { headAtAnalysis: analysis.gitHead } : {}),
    ...(headNow ? { headNow } : {})
  };
}

/** 免打扰窗口的默认值与上下限（毫秒）。 */
const WATCH_PAUSE_DEFAULT_MS = 30 * 60_000;
const WATCH_PAUSE_MIN_MS = 60_000;
const WATCH_PAUSE_MAX_MS = 6 * 60 * 60_000;
const pauseWindow = (ms: number): number => (Number.isFinite(ms) && ms > 0 ? Math.round(ms) : WATCH_PAUSE_DEFAULT_MS) || WATCH_PAUSE_DEFAULT_MS;

export class ImportService extends EventEmitter {
  private readonly jobs = new Map<string, ImportJob>();
  private readonly repositories = new Map<string, ImportedRepository>();
  /** 已挂载仓库的 LRU 序（最近使用在后）。 */
  private readonly lru: string[] = [];
  private queue = Promise.resolve();
  /** 每个仓库同一时间最多一轮重分析；运行期间的新路径先累积，本轮结束后合并再跑。 */
  private readonly reanalysisQueues = new Map<string, { running: Promise<void>; pending: Set<string> }>();
  /** 挂起登记独立于挂载态，驱逐与重新挂载都不丢。 */
  private readonly watchPaused = new Map<string, { until: number; timer?: ReturnType<typeof setTimeout> }>();


  submit(inputPath: string, summaryHeaderComments?: boolean, summaryConcurrency?: number): ImportJob {
    const repositoryPath = validateRepositoryPath(inputPath);
    const concurrency = summaryConcurrencyOf(summaryConcurrency);
    const job: ImportJob = { id: id(), repositoryPath, phase: "queued", progress: 0, message: "已加入导入队列", createdAt: new Date().toISOString(), ...(summaryHeaderComments === undefined ? {} : { summaryHeaderComments }), ...(summaryConcurrency === undefined ? {} : { summaryConcurrency: concurrency }) };
    this.jobs.set(job.id, job);
    this.queue = this.queue.then(() => this.run(job.id)).catch(() => undefined);
    return job;
  }

  getJob(jobId: string): ImportJob | undefined {
    return this.jobs.get(jobId);
  }

  getRepository(repositoryId: string): ImportedRepository | undefined {
    return this.repositories.get(repositoryId);
  }

  mountedRepositories(): ImportedRepository[] {
    return [...this.repositories.values()];
  }

  /** 即使仓库已被驱逐，仍可读取它之前留下的线程。 */
  chatStore(repositoryPath: string): ChatStore {
    return chatStoreFor(repositoryPath);
  }

  /** 按库路径与仓 id 交出审计线，不要求已挂载。 */
  audit(repositoryPath: string, repositoryId: string): AuditLine {
    return auditLineFor(repositoryPath, repositoryId);
  }

  /** 不读取仓库产物；只有已挂载项才带有挂载时计算的新鲜度。 */
  catalog(): RepositoryCatalogEntry[] {
    const paths = readRegistry();
    for (const repository of this.repositories.values()) if (!paths.includes(repository.path)) paths.push(repository.path);
    const gateNotice = budgetGateNotice();
    return paths.map((path) => {
      const repositoryId = catalogRepositoryId(path);
      const mounted = this.repositories.get(repositoryId);
      return {
        repositoryId,
        repositoryPath: path,
        name: basename(path) || path,
        mounted: Boolean(mounted),
        exists: isDirectory(path),
        ...(gateNotice ? { budgetGateNotice: gateNotice } : {}),
        ...(mounted
          ? {
              artifactsReady: true,
              freshness: mounted.freshness,

              watching: mounted.watch.started && !mounted.watch.dead,
              ...(this.watchPauseOf(repositoryId).paused ? { watchPaused: true, watchPausedUntil: new Date(this.watchPauseOf(repositoryId).until ?? 0).toISOString() } : {}),
              ...(mounted.watch.error ? { watchError: mounted.watch.error.slice(0, 160) } : {})
            }
          : {})
      };
    });
  }

  /** 按需挂载仓库；挂载失败不会触发重分析。 */
  ensureMounted(repositoryId: string): { ok: true; repository: ImportedRepository } | { ok: false; reason: RepositoryMountReason; message: string } {
    const live = this.repositories.get(repositoryId);
    if (live) {
      this.touch(live.index.repositoryId);
      return { ok: true, repository: live };
    }
    const path = readRegistry().find((item) => catalogRepositoryId(item) === repositoryId);
    if (!path) return { ok: false, reason: "not_in_catalog", message: "这个仓库不在引擎的地址簿里；请重新导入以恢复它。" };
    if (!isDirectory(path)) return { ok: false, reason: "directory_missing", message: `地址簿记的目录已经不在了：${path}。把仓库放回该路径，或重新导入。` };
    let index: RepositoryIndex | undefined;
    let analysis: RepositoryAnalysis | undefined;
    let estimate: ImportEstimate | undefined;
    let handle: RepositoryHandle | undefined;
    try {
      handle = new RepositoryHandle(path, repositoryId);
      index = handle.db.state.index(repositoryId);
      analysis = handle.db.state.analysis(repositoryId);
      estimate = handle.db.state.estimate(repositoryId);
    } catch {
      handle?.close();
      return { ok: false, reason: "artifacts_incomplete", message: `${path} 的分析结果读不出来（文件损坏或权限不足），需要重新导入。` };
    }
    if (!index || !analysis || !estimate) {
      handle?.close();
      return { ok: false, reason: "artifacts_incomplete", message: `${path} 的分析结果不完整，需要重新导入才能继续。` };
    }
    const startedAt = Date.now();
    const repository = this.attach({ path, index, estimate, analysis, handle });

    const journal = journalFootprint(path);
    traceEngine("mount", { repositoryId, phase: "lazy", verdict: repository.freshness.verdict, changedFiles: repository.freshness.changedFiles, mounted: this.repositories.size, journalLines: journal.lines, journalBytes: journal.bytes, schemaGaps: repository.handle.schemaGaps.length }, { traceId: null, durationMs: Date.now() - startedAt });
    if (repository.handle.schemaGaps.length) console.warn(`[engine] ${path} 的产物库缺列：${repository.handle.schemaGaps.join("、")}——需要一条一次性迁移，光改声明补不上。`);
    return { ok: true, repository };
  }

  /** `deleteArtifacts` 只删除仓库根目录下的 `.tutor/`，不会改动全局日志。 */
  forget(repositoryId: string, deleteArtifacts = false): { artifacts?: "removed" | "absent" | "refused" } {
    const path = readRegistry().find((item) => catalogRepositoryId(item) === repositoryId);
    this.unmountOne(repositoryId);
    dropFromRegistry(repositoryId);
    // artifacts 状态：removed 表示已删除，absent 表示原本不存在，refused 表示拒绝删除。
    if (!deleteArtifacts) return {};
    if (!path || !isAbsolute(path)) return { artifacts: "refused" };
    try {
      const target = realpathSync(join(path, ".tutor"));
      // 只删除仓库根目录下名为 .tutor 的真实目录；路径指向别处或不是目录时拒绝。
      if (!target.startsWith(`${realpathSync(path)}${sep}`) || !statSync(target).isDirectory()) return { artifacts: "refused" };
      rmSync(target, { recursive: true, force: true });
      traceEngine("mount", { repositoryId, phase: "artifacts_removed", path: target }, { traceId: null });
      return { artifacts: existsSync(target) ? "refused" : "removed" };
    } catch (error) {
      // ENOENT 表示原本不存在；EACCES/EPERM 表示删除失败。
      if ((error as { code?: string }).code === "ENOENT") return { artifacts: "absent" };
      console.warn(`[importer] ${path} 的 .tutor 没删掉：${String(error)}`);
      traceEngine("mount", { repositoryId, phase: "artifacts_remove_failed", error: String(error) }, { traceId: null });
      return { artifacts: "refused" };
    }
  }

  /** 清理内存状态，地址簿和磁盘上的产物保持不变。 */
  closeAll(): void {
    for (const repositoryId of [...this.repositories.keys()]) this.unmountOne(repositoryId);
    for (const entry of this.watchPaused.values()) if (entry.timer) clearTimeout(entry.timer);
    this.watchPaused.clear();
  }

  /** 挂载仓库并开始监听；LRU 驱逐只从内存移出，不删除磁盘产物。 */
  private attach(repository: AnalyzedRepository): ImportedRepository {
    const repositoryId = repository.index.repositoryId;
    const previous = this.repositories.get(repositoryId);
    previous?.watcher?.close();
    // 只有更换句柄时才关闭旧句柄；增量重分析传入的是同一份句柄。
    if (previous && previous.handle !== repository.handle) previous.handle.close();
    const paused = this.watchPaused.has(repositoryId);
    if (paused) traceEngine("mount", { repositoryId, phase: "watch_skipped_paused" }, { traceId: null });
    const { watcher, watch } = paused ? { watcher: undefined, watch: { started: false, dead: false } } : this.startWatcher(repository);
    const mounted: ImportedRepository = {
      ...repository,
      audit: auditLineFor(repository.path, repository.index.repositoryId),
      chatStore: chatStoreFor(repository.path),
      watcher,
      watch,
      freshness: judgeFreshness(repository.path, repository.index, repository.analysis)
    };
    this.repositories.set(repositoryId, mounted);
    this.touch(repositoryId);
    this.evictBeyondLru();
    return mounted;
  }

  private touch(repositoryId: string): void {
    const position = this.lru.indexOf(repositoryId);
    if (position >= 0) this.lru.splice(position, 1);
    this.lru.push(repositoryId);
  }

  private startWatcher(repository: AnalyzedRepository): { watcher: RepositoryWatcher; watch: WatchStatus } {
    const repositoryId = repository.index.repositoryId;
    const watcher = new RepositoryWatcher(repository.path, (changedPaths) => void this.reanalyzeIncrementally(repositoryId, changedPaths), undefined, (message) => {
      traceEngine("mount", { repositoryId, phase: "watch_died", error: message.slice(0, 200) }, { traceId: null });
      console.warn(`[engine] ${repository.path} 的增量监听中途停了：${message}。此后这个仓库的产物不会再自动跟上新改动，改完代码请手动重新导入。`);
    });
    const watch = watcher.start();
    if (!watch.started) {
      traceEngine("mount", { repositoryId, phase: "watch_failed", error: (watch.error ?? "").slice(0, 200) }, { traceId: null });
      console.warn(`[engine] ${repository.path} 起不了文件监听：${watch.error}。导入产物照样能用，但改动不会自动重分析，界面会把「新鲜度」按挂载那一刻报。`);
    }
    return { watcher, watch };
  }

  /** 暂停该仓库的文件系统监听，到期后自动恢复。 */
  pauseWatching(repositoryId: string, ttlMs = WATCH_PAUSE_DEFAULT_MS): { paused: boolean; until: number } {
    const until = Date.now() + Math.min(WATCH_PAUSE_MAX_MS, Math.max(WATCH_PAUSE_MIN_MS, pauseWindow(ttlMs)));
    const previous = this.watchPaused.get(repositoryId);
    if (previous?.timer) clearTimeout(previous.timer);
    const timer = setTimeout(() => this.resumeWatching(repositoryId), until - Date.now());
    timer.unref?.();
    this.watchPaused.set(repositoryId, { until, timer });
    const mounted = this.repositories.get(repositoryId);
    mounted?.watcher?.close();
    if (mounted) {
      mounted.watcher = undefined;
      mounted.watch = { started: false, dead: false };
    }
    traceEngine("mount", { repositoryId, phase: "watch_paused", until: new Date(until).toISOString() }, { traceId: null });
    return { paused: true, until };
  }

  /** 恢复监听；未挂载的仓库只清除登记，下次挂载时按常规启动。 */
  resumeWatching(repositoryId: string): { paused: boolean; woken: boolean } {
    const previous = this.watchPaused.get(repositoryId);
    if (previous?.timer) clearTimeout(previous.timer);
    this.watchPaused.delete(repositoryId);
    const mounted = this.repositories.get(repositoryId);
    if (!mounted) return { paused: false, woken: false };
    const started = this.startWatcher(mounted);
    mounted.watcher = started.watcher;
    mounted.watch = started.watch;
    mounted.freshness = judgeFreshness(mounted.path, mounted.index, mounted.analysis);
    traceEngine("mount", { repositoryId, phase: "watch_resumed", freshness: mounted.freshness.verdict, changedWhilePaused: mounted.freshness.changedFiles }, { traceId: null });
    return { paused: false, woken: true };
  }

  /** 当前暂停状态；到期后视为已恢复。 */
  watchPauseOf(repositoryId: string): { paused: boolean; until?: number } {
    const entry = this.watchPaused.get(repositoryId);
    if (!entry) return { paused: false };
    if (entry.until <= Date.now()) {
      this.resumeWatching(repositoryId);
      return { paused: false };
    }
    return { paused: true, until: entry.until };
  }

  /** 关闭监听并移出内存，不清除 L2 缓存。 */
  private evictBeyondLru(): void {
    while (this.lru.length > maxMounted()) {
      const oldest = this.lru.shift();
      if (!oldest) break;
      const repository = this.repositories.get(oldest);
      this.unmountOne(oldest);
      if (repository) traceEngine("mount", { repositoryId: oldest, phase: "evicted", mounted: this.repositories.size }, { traceId: null });
    }
  }

  private unmountOne(repositoryId: string): void {
    const repository = this.repositories.get(repositoryId);
    repository?.watcher?.close();
    // 句柄按引用计数关闭；还有在途请求时不真正关闭。
    repository?.handle.close();
    this.repositories.delete(repositoryId);
    const position = this.lru.indexOf(repositoryId);
    if (position >= 0) this.lru.splice(position, 1);
  }

  private async run(jobId: string): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job) return;
    const startedAt = Date.now();
    try {
      this.update(job, "indexing", 10, "正在读取文件结构");
      const imported = await this.analyze(job.repositoryPath, (phase, progress, message) => this.update(job, phase, progress, message), job.summaryHeaderComments, undefined, undefined, job.summaryConcurrency);
      const { index, estimate, analysis, handle } = imported;

      // 沿用 analyze 阶段创建的句柄，不重新打开第二个连接。
      this.attach({ path: job.repositoryPath, index, estimate, analysis, handle });
      job.repositoryId = index.repositoryId;
      try {
        rememberRepository(job.repositoryPath);
      } catch (error) {
        // 地址簿写失败不影响导入结果
        console.warn(`[import] 仓库地址簿写入失败：${error instanceof Error ? error.message : String(error)}`);
      }
      const unreadableNote = imported.index.unreadable?.length ? `（${imported.index.unreadable.length} 个文件读不到，已跳过：${imported.index.unreadable.slice(0, 3).map((file) => file.path).join("、")}${imported.index.unreadable.length > 3 ? " 等" : ""}）` : "";
      this.update(job, "completed", 100, `导入完成：${index.totalFiles} 个文件，${analysis.implementations.length} 个实现单元${unreadableNote}`);
      job.completedAt = new Date().toISOString();
      traceEngine("import", { job: jobId, phase: "completed", repositoryId: index.repositoryId, files: index.totalFiles, implementations: analysis.implementations.length, unreadable: index.unreadable?.length ?? 0 }, { traceId: null, durationMs: Date.now() - startedAt });
    } catch (error) {
      job.phase = "failed";
      job.error = error instanceof Error ? error.message : String(error);
      job.message = "导入失败";
      this.publish({ type: "import.progress", payload: job as unknown as Record<string, unknown> });
      traceEngine("import", { job: jobId, phase: "failed", error: job.error }, { traceId: null, durationMs: Date.now() - startedAt });
    }
  }

  /** 句柄生命周期：新建失败时立即关闭；复用挂载句柄时只在卸载时关闭。 */
  private async analyze(repositoryPath: string, progress: (phase: ImportJob["phase"], value: number, message: string) => void, summaryHeaderComments?: boolean, preScanned?: RepositoryScan, existing?: RepositoryHandle, summaryConcurrency?: number): Promise<AnalyzedRepository> {
    const handle = existing ?? new RepositoryHandle(repositoryPath, catalogRepositoryId(repositoryPath));
    try {
      return await this.analyzeWith(repositoryPath, handle, progress, summaryHeaderComments, preScanned, summaryConcurrency);
    } catch (error) {
      if (!existing) handle.close();
      throw error;
    }
  }

  private async analyzeWith(repositoryPath: string, handle: RepositoryHandle, progress: (phase: ImportJob["phase"], value: number, message: string) => void, summaryHeaderComments?: boolean, preScanned?: RepositoryScan, summaryConcurrency?: number): Promise<AnalyzedRepository> {
    progress("indexing", 10, "正在读取文件结构");
    const scan = preScanned ?? scanRepositoryWithDigests(repositoryPath);
    const index = scan.index;
    // versionStamp 是全量源码内容哈希，内容不变则值不变
    const versionStamp = contentVersion(repositoryPath, index, scan.digests);
    handle.db.state.saveIndex(index);
    progress("summarizing", 40, "正在并行生成摘要与结构分析");
    // 摘要与预算判断共用这一份每仓库设置。
    let storedSettings = handle.db.state.settings<{ monthlyBudgetUsd?: number; summaryHeaderComments?: boolean }>(index.repositoryId);
    // 按读取、合并、写入的顺序更新，保留其他字段。
    if (summaryHeaderComments !== undefined) {
      storedSettings = { ...(storedSettings ?? {}), summaryHeaderComments };
      handle.db.state.saveSettings(index.repositoryId, storedSettings);
    }
    const withHeaderComments = summaryHeaderComments ?? storedSettings?.summaryHeaderComments === true;
    const budgetUsd = storedSettings?.monthlyBudgetUsd ?? defaultMonthlyBudgetUsd;
    // 未配置单价时花费按 0 计算，预算检查视为未超限。
    const lightProvider = budgetExceeded(repositoryPath, budgetUsd) ? undefined : buildLlmRuntimeProvider("light");
    const provider = createSummaryProvider({ llm: lightProvider, withHeaderComments });
    // 两条链共用同一份 baseGraph。
    // 语法解析器必须在建图前就绪；初始化失败时不抛错，由 graph 记录回退原因。
    await loadSymbolParser();
    const baseGraph = buildDependencyGraph(repositoryPath, index.files);
    const summaryJournal = new Journal(repositoryPath, index.repositoryId);
    const summaryStartedAt = Date.now();
    const summaryTask = summarizeFiles({
      structure: fileStructureOf(index.files, baseGraph),
      store: handle.db.summaries,
      repositoryPath: handle.db.repositoryPath,
      provider,
      withHeaderComments,
      concurrency: summaryConcurrencyOf(summaryConcurrency),
      onUsage: (usage) => {
        if (!usage || (!usage.inputTokens && !usage.outputTokens)) return;
        summaryJournal.append("token_usage", {
          input_tokens: usage.inputTokens, output_tokens: usage.outputTokens,
          cache_hit_tokens: usage.promptCacheHitTokens ?? null, provider: provider.modelVersion, scene: "map.summary"
        });
      },
      onProgress: (done, total) => {
        const value = 40 + Math.round((35 * done) / Math.max(1, total));
        progress("summarizing", value, `正在生成文件摘要（${done}/${total}）`);
      }
    }).then((value) => ({ value, ms: Date.now() - summaryStartedAt }));
    const structureStartedAt = Date.now();
    const structureTask = (async () => {
      const graph = await enrichWithLsp(repositoryPath, baseGraph);
      const implementations = buildImplementationUnits(repositoryPath, graph.symbols);
      const analysisHead = gitHeadOf(repositoryPath);
      return { graph, implementations, analysisHead };
    })().then((value) => ({ value, ms: Date.now() - structureStartedAt }));
    const [summaryOutcome, structureOutcome] = await Promise.all([summaryTask, structureTask]);
    traceEngine("import", {
      phase: "parallel_analysis", repositoryId: index.repositoryId,
      summaryMs: summaryOutcome.ms, structureMs: structureOutcome.ms
    }, { traceId: null, durationMs: Math.max(summaryOutcome.ms, structureOutcome.ms) });
    const estimate = summaryOutcome.value.estimate;
    progress("summarizing", 90, "正在整理模块与代码单元");
    const { graph, implementations, analysisHead } = structureOutcome.value;
    const analysis: RepositoryAnalysis = {
      repositoryId: index.repositoryId,
      generatedAt: new Date().toISOString(),
      graph: serializeGraph(graph),
      implementations,
      versionStamp,
      ...(analysisHead ? { gitHead: analysisHead } : {})
    };
    handle.db.state.saveEstimate(index.repositoryId, estimate);
    handle.db.state.saveAnalysis(analysis);
    // 失败只降级，不阻断导入。
    try {
      saveFileFacts(handle.db, index.repositoryId, collectFileFacts(repositoryPath, index.files, graph.symbols));
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[engine] 静态产物层没算完（${reason}）：依赖图与摘要不受影响，但这次没有控制流图`);
      traceEngine("degrade", { component: "facts", repositoryId: index.repositoryId, reason }, { traceId: null });
    }
    return { path: repositoryPath, index, estimate, analysis, handle };
  }

  /** 在途时新路径只累积进 pending，本轮结束后合并跑下一轮。 */
  private async reanalyzeIncrementally(repositoryId: string, changedPaths: string[]): Promise<void> {
    const queue = this.reanalysisQueues.get(repositoryId);
    if (queue) {
      for (const path of changedPaths) queue.pending.add(path);
      await queue.running;
      return;
    }
    const pending = new Set(changedPaths);
    const running = this.drainReanalysis(repositoryId, pending);
    this.reanalysisQueues.set(repositoryId, { running, pending });
    try {
      await running;
    } finally {
      this.reanalysisQueues.delete(repositoryId);
    }
  }

  private async drainReanalysis(repositoryId: string, pending: Set<string>): Promise<void> {
    while (pending.size) {
      const paths = [...pending];
      pending.clear();
      await this.reanalyzeOnce(repositoryId, paths);
    }
  }

  /** 一轮重分析；跑在后台队列里，不 reject。 */
  private async reanalyzeOnce(repositoryId: string, changedPaths: string[]): Promise<void> {
    const current = this.repositories.get(repositoryId);
    if (!current) return;
    const startedAt = Date.now();
    let impactedPaths: string[] = [];
    /** 整轮重分析跨多个 await；期间即使仓库被驱逐或移出地址簿，也不能关闭这份连接。 */
    current.handle.pin();
    try {
      const rescan = scanRepositoryWithDigests(current.path);
      if (sameIngestedContent(current.index, rescan.index)) {
        traceEngine("reindex", { repositoryId, changed: changedPaths.length, ok: true, noop: true }, { traceId: null, durationMs: Date.now() - startedAt });
        return;
      }
      impactedPaths = impactRadius(graphFromData(current.analysis.graph), changedPaths).impactedPaths;

      const next = await this.analyze(current.path, () => undefined, undefined, rescan, current.handle);
      if (this.repositories.get(repositoryId) !== current) {
        traceEngine("reindex", { repositoryId, changed: changedPaths.length, ok: false, error: "unmounted-during-run" }, { traceId: null, durationMs: Date.now() - startedAt });
        return;
      }
      next.analysis.lastIncrementalUpdate = { changedPaths, impactedPaths, at: new Date().toISOString() };
      current.handle.db.state.saveAnalysis(next.analysis);
      this.repositories.set(repositoryId, { ...next, audit: current.audit, chatStore: current.chatStore, watcher: current.watcher, watch: current.watcher?.watchStatus ?? current.watch, freshness: judgeFreshness(current.path, next.index, next.analysis) });
      this.publish({ type: "repository.updated", payload: { repositoryId, changedPaths, impactedPaths } });
      // journal payload 只允许标量值。
      traceEngine("reindex", { repositoryId, changed: changedPaths.length, impacted: impactedPaths.length, ok: true }, { traceId: null, durationMs: Date.now() - startedAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.publish({ type: "repository.updated", payload: { repositoryId, changedPaths, error: message } });
      traceEngine("reindex", { repositoryId, changed: changedPaths.length, impacted: impactedPaths.length, ok: false, error: message }, { traceId: null, durationMs: Date.now() - startedAt });
    } finally {
      current.handle.unpin();
    }
  }

  private update(job: ImportJob, phase: ImportJob["phase"], progress: number, message: string): void {
    job.phase = phase;
    job.progress = progress;
    job.message = message;
    this.publish({ type: "import.progress", payload: job as unknown as Record<string, unknown> });
  }

  private publish(event: ServerEvent): void {
    this.emit("event", event);
  }
}

function validateRepositoryPath(inputPath: string): string {
  if (!inputPath || typeof inputPath !== "string" || !inputPath.trim()) throw new Error("请提供待学习仓库的绝对路径");
  const raw = normalizeInput(inputPath);
  if (!raw) throw new Error("请提供待学习仓库的绝对路径");
  const expanded = expandHome(raw);
  if (!isAbsolute(expanded)) {
    throw new Error(`请提供绝对路径（或 ~/ 开头）："${raw}" 是相对路径，引擎无法确定你指的是哪个目录`);
  }
  let path: string;
  try {
    path = realpathSync(expanded);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`路径不存在：${expanded}`);
    if (code === "EACCES") throw new Error(`路径无法访问（权限不足）：${expanded}`);
    if (code === "ELOOP") throw new Error(`路径包含循环符号链接，无法解析：${expanded}`);
    if (code === "ENOTDIR") throw new Error(`路径中有一段不是目录：${expanded}`);
    throw new Error(`无法解析路径 ${expanded}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!statSync(path).isDirectory()) throw new Error(`导入路径必须是目录，收到的是文件：${path}`);
  return path;
}

function normalizeInput(raw: string): string {
  let value = raw.replace(/^[\s\u3000]+|[\s\u3000]+$/g, "");
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === "`" && last === "`")) {
      value = value.slice(1, -1).trim();
    }
  }
  if (value.startsWith("file://")) {
    try { value = decodeURIComponent(value.slice("file://".length)); } catch { value = value.slice("file://".length); }
  }
  return value;
}

function expandHome(input: string): string {
  if (input === "~") return homedir();
  if (input.startsWith("~/")) return join(homedir(), input.slice(2));
  return input;
}

/** 内容版本只跟随源码内容，不跟随导入时间。 */
function contentVersion(repositoryPath: string, index: RepositoryIndex, digests?: Map<string, string>): string {
  return stampAndDiff(repositoryPath, index, digests).versionStamp;
}

