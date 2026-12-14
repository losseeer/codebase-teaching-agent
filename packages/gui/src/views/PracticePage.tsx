import { ExerciseGradingMode, ExerciseKind, ExerciseResult, exerciseTypeOf, PracticeSummary } from "@codebase-tutor/domain";
import type { Exercise, ExerciseBankEntry, ExerciseType } from "@codebase-tutor/domain";
import type { ExerciseDeclineCode, PracticeOperation } from "@codebase-tutor/contract";

import {useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { CodeEditor, type CodeEditorFile } from "../source/CodeEditor";
import { api, ApiError, subscribeServerEvents, type Workspace } from "../api/client";
import type { ScopedChatApi } from "../agent/scopedChatApi";
import { Markdown } from "../agent/Markdown";
import { dateText, exerciseKindLabel } from "../ui/labels";
import { MobileSwitcher, PageTopbar, useMobilePanes } from "./WorkspaceChrome";
import { ColumnResizer } from "../ui/ColumnResizer";
import { PracticeThemes, PracticeTypePicker, PracticeBank } from "./PracticeThemes";
import { Icon } from "../ui/icons";
import { emit } from "../journal";
import { failureText, showToast } from "../ui/toast";
import { useModalLayer } from "../ui/modalLayer";
import { useEverVisible } from "../ui/useEverVisible";
import { DangerDialog } from "../ui/DangerDialog";
import { loadActiveTheme, loadPracticeThemes, loadPracticeType, saveActiveTheme, savePracticeThemes, savePracticeType, topicToTheme, type PracticeTheme } from "./practiceThemeState";
import { SourceView, isLineRendered, MAX_RENDER_LINES, type SourcePayload } from "../source/SourceView";
import { useSetPracticeOperation } from "../agent/practiceOperation";

// 题型决定链路（理解题吃静态分析、分析题走 rubric、设计题进沙箱），主题只筛目标单元。
// 顶栏只报 getPractice 的真读数，出题中不画假进度。

function gradingLabel(mode: ExerciseGradingMode): string {
  if (mode === "execution") return "跑测试判分";
  if (mode === "rubric") return "LLM 按评分细则比对参考答案";
  return "与标准答案逐项比对";
}

/** `llm:<tagId>:<nonce>` 的 nonce 段；解析不出返回 null，两处判据共用。 */
function llmUnitNonce(unitId: string): number | null {
  const nonce = Number(unitId.split(":")[2] ?? 0);
  return Number.isFinite(nonce) ? nonce : null;
}

/** 换一题取旧 nonce + 1，缺失按 0。 */
function llmNonce(unitId: string): number {
  return llmUnitNonce(unitId) ?? 0;
}

/** 合成单元（模型出的题）：`llm:` 前缀，参考模式的 `llm-code:` 也算。 */
function isSyntheticUnit(unitId: string): boolean {
  return unitId.startsWith("llm:") || unitId.startsWith("llm-code:");
}

function isReferenceUnit(unitId: string): boolean {
  return unitId.startsWith("llm-code:");
}

function generationStageLabel(stage: string | undefined): string {
  switch (stage) {
    case "searching": return "检索仓库";
    case "reading": return "读取源文件";
    case "loading_skill": return "查看出题技能";
    case "querying_facts": return "查看代码结构";
    case "proposing": return "模型出题中";
    case "validating": return "沙箱自证中";
    case "polishing": return "润色题面";
    default: return "正在出题";
  }
}

function generationStepText(step: { stage: string; detail?: string }): string {
  if (step.stage === "reading" && step.detail) return `读取 ${step.detail.split("/").pop() ?? "文件"}`;
  if (step.stage === "searching" && step.detail) return `检索「${step.detail}」`;
  if (step.stage === "loading_skill" && step.detail) return `读取技能 ${step.detail}`;
  // 分段出题的段播报自带进行时（「正在拟题面」），不要再加一个「正在」。
  if (step.stage === "proposing" && step.detail) return step.detail;
  return generationStageLabel(step.stage);
}

function answerPlaceholder(kind: ExerciseKind, mode: ExerciseGradingMode): string {
  if (mode === "rubric") return "用自己的话写出你的分析";
  if (kind === "change_localization") return "写出要改的文件与位置（行号或函数名）";
  if (kind === "impact_analysis") return "列出会受影响的调用点，并说明依据";
  return "写下你的回答";
}

export function PracticePage({ workspace, chat: t, visible }: { workspace: Workspace; chat: ScopedChatApi; visible: boolean }): ReactElement {
  const repositoryId = workspace.repositoryId;
  const navigate = useNavigate();
  const [summary, setSummary] = useState<PracticeSummary | null>(null);
  const [exercise, setExercise] = useState<Exercise | null>(null);
  const [text, setText] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [codeFiles, setCodeFiles] = useState<CodeEditorFile[]>([]);
  const [activeCodePath, setActiveCodePath] = useState("");
  /** 讲评是第二次请求，作用于提交时的版本而非编辑器草稿。 */
  const [submittedFiles, setSubmittedFiles] = useState<{ path: string; contents: string }[]>([]);
  const [explanation, setExplanation] = useState("");
  const [explaining, setExplaining] = useState(false);
  const [result, setResult] = useState<ExerciseResult | null>(null);
  const [loading, setLoading] = useState(false);
  /** 这一次出题锁定的主题名：途中换主题不跟着变。 */
  const [pendingTheme, setPendingTheme] = useState("");
  /** 出题阶段（最多留 6 条），最后一条是当前动作。 */
  const [genTrail, setGenTrail] = useState<{ stage: string; detail?: string }[]>([]);
  /** 出题中：与判分的 loading 分开，加载条只认这一路。 */
  const [generating, setGenerating] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  /** 换主题或题型就让在途那次作废。 */
  const generationToken = useRef(0);
  const activeGeneration = useRef<{ jobId: string; controller: AbortController } | null>(null);
  const [error, setError] = useState("");
  const [generateReason, setGenerateReason] = useState<ExerciseDeclineCode | null>(null);
  const [fallbackConfirm, setFallbackConfirm] = useState<string | null>(null);
  /** 出题失败后读到的成本读数：仅额度真到线时给出口。 */
  const [budgetTight, setBudgetTight] = useState(false);
  const [bank, setBank] = useState<ExerciseBankEntry[]>([]);
  const [pendingDelete, setPendingDelete] = useState<Exercise | null>(null);
  const [source, setSource] = useState<SourcePayload | null>(null);
  const [anchorIndex, setAnchorIndex] = useState(0);
  const [modules, setModules] = useState<PracticeTheme[]>(loadPracticeThemes);
  const [activeModule, setActiveModule] = useState<string>(() => loadActiveTheme(repositoryId, modules));
  const [exerciseType, setExerciseType] = useState<ExerciseType>(loadPracticeType);
  const [designKind, setDesignKind] = useState<"patch_edit" | "author_function">("patch_edit");
  /** 答题态：左栏改用题面，源码走弹窗。 */
  const [answering, setAnswering] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [paneActive, paneClass, setPaneActive] = useMobilePanes();
  const operation: PracticeOperation = generating ? "generate" : explaining ? "explain" : exercise ? (answering ? "grade" : "chat") : "generate";
  useSetPracticeOperation(operation);

  useEffect(() => { saveActiveTheme(repositoryId, activeModule); }, [repositoryId, activeModule]);
  useEffect(() => { savePracticeType(exerciseType); }, [exerciseType]);
  /** 本地旧主题迁到引擎后清本地，之后以引擎主题为准。 */
  useEffect(() => {
    let active = true;
    void (async () => {
      const legacy = loadPracticeThemes();
      if (legacy.length) {
        try {
          for (const item of legacy) await api.createTopic({ id: item.id, label: item.label, hint: item.hint });
          savePracticeThemes([]);
        } catch {
          // 迁移失败保留本地，下次打开再试
        }
      }
      try {
        const { topics } = await api.listTopics();
        if (!active) return;
        const next = topics.map(topicToTheme);
        setModules(next);
        setActiveModule((current) => (current && next.some((item) => item.id === current) ? current : loadActiveTheme(repositoryId, next)));
      } catch {
        // 引擎读数失败时继续用本地主题，练习本身不因此不可用
      }
    })();
    return () => { active = false; };
  }, [repositoryId]);
  useEffect(() => {
    if (!generating) return;
    setElapsed(0);
    const timer = window.setInterval(() => setElapsed((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [generating]);

  const kind: ExerciseKind | undefined = exerciseType === "analysis" ? "llm_rubric" : exerciseType === "design" ? designKind : undefined;
  const theme = modules.find((item) => item.id === activeModule);
  /** 参考模式：相关文件进题面，不铺源码卡/弹窗。 */
  const referenceDesign = exercise ? isReferenceUnit(exercise.targetUnitId) : false;
  // 代码题的参考解要求逐字包含被测源码，露出原文等于发答案；题面展示仍用 referenceDesign
  const sourceWithheld = exercise ? referenceDesign || exercise.family === "code" : true;
  const needsTheme = exerciseType !== "comprehension" && !theme;

  /** 进度：tab 首次可见时读一次，成功清旧错误。 */
  const everVisible = useEverVisible(visible);
  const refreshSummary = (): void => {
    api.getPractice(repositoryId).then((next) => { setSummary(next); setError(""); }).catch((reason: unknown) => setError(failureText("练习进度读取失败", reason)));
  };
  useEffect(() => { if (everVisible) refreshSummary(); }, [repositoryId, everVisible]);

  const refreshBank = (): void => {
    api.listExercises(repositoryId).then((next) => setBank(next.exercises)).catch((reason: unknown) => setError(failureText("题库读取失败", reason)));
  };
  useEffect(() => { if (everVisible) refreshBank(); }, [repositoryId, everVisible]);

  /** 取消：按 jobId 让引擎停、前端断开等待，结果按 token 丢弃。 */
  const cancelGenerate = (): void => {
    const active = activeGeneration.current;
    if (!active) return;
    activeGeneration.current = null;
    generationToken.current += 1;
    void api.cancelExerciseGeneration(repositoryId, active.jobId).catch(() => { /* 已结束就没事 */ });
    active.controller.abort();
    setLoading(false); setGenerating(false); setPendingTheme(""); setGenTrail([]);
    showToast("已取消出题");
  };

  // 换一题 = 换目标或换 nonce，旧题留在题库里。
  const generate = async (targetUnitId?: string, variantNonce?: number, typeOverride?: ExerciseType, themeFallback = false): Promise<void> => {
    // 每次只发一次，连点不并发 POST
    if (loading) return;
    const token = ++generationToken.current;
    const type = typeOverride ?? exerciseType;
    const requestKind: ExerciseKind | undefined = type === "analysis" ? "llm_rubric" : type === "design" ? designKind : undefined;
    setPendingTheme(theme?.label ?? "");
    setGenerateReason(null);
    setLoading(true); setGenerating(true); setError(""); setResult(null); setText(""); setSelectedIds([]); setBudgetTight(false);
    // 阶段帧走全局事件流，按 jobId 认领这一次
    const jobId = crypto.randomUUID();
    const controller = new AbortController();
    activeGeneration.current = { jobId, controller };
    setGenTrail([]);
    const stopProgress = subscribeServerEvents((event) => {
      if (event.type !== "exercise.progress") return;
      const payload = event.payload as { repositoryId?: unknown; jobId?: unknown; stage?: unknown; detail?: unknown };
      if (payload.repositoryId !== repositoryId || payload.jobId !== jobId || typeof payload.stage !== "string") return;
      const step = { stage: payload.stage, ...(typeof payload.detail === "string" ? { detail: payload.detail } : {}) };
      setGenTrail((trail) => {
        // 分段播报进入新一段时清空，否则 6 条上限会把段名挤没。
        const enteringSegment = step.stage === "proposing" && typeof step.detail === "string";
        const base = enteringSegment ? [] : trail;
        const last = base.at(-1);
        if (last?.stage === step.stage && last.detail === step.detail) return base;
        return [...base, step].slice(-6);
      });
    });
    try {
      const next = await api.createExercise(repositoryId, {
        type,
        ...(requestKind ? { kind: requestKind } : {}),
        ...(theme ? { tag: theme.label, tagId: theme.id } : {}),
        ...(targetUnitId ? { targetUnitId } : {}),
        ...(variantNonce !== undefined ? { variantNonce } : {}),
        jobId,
        ...(themeFallback ? { themeFallback: true } : {})
      }, controller.signal);
      refreshBank();
      // 途中换了主题或题型：这题已经进题库，但不摆到当前这一栏
      if (token !== generationToken.current) return;
      setExercise(next);
      setAnswering(false);
      t.setPracticeUnit(next.title);
      t.setPracticeExercise(next);
      showToast(themeFallback ? `新练习 · ${exerciseKindLabel(next.kind)}（未经规则验证）` : `新练习 · ${exerciseKindLabel(next.kind)}`);
    } catch (reason) {
      if (token !== generationToken.current) return;
      setGenerateReason(reason instanceof ApiError && reason.code === "theme_not_found" ? "theme_not_found" : null);
      // no_theme_hits 时把引擎给的替代主题词亮出来：否则用户只会反复撞同一个被拒的主题
      const suggestions = reason instanceof ApiError && reason.suggestions?.length ? `（可试试这些主题：${reason.suggestions.join("、")}）` : "";
      setError(`${failureText("出题失败", reason)}${suggestions}`);
      if (reason instanceof ApiError && reason.code === "theme_not_found") setFallbackConfirm(theme?.label ?? "");
      // 只读一次免费成本读数，额度真到线才给出口。
      api.getCost(repositoryId).then((cost) => setBudgetTight(cost.mode === "degraded")).catch(() => {  });
    } finally {
      if (activeGeneration.current?.jobId === jobId) activeGeneration.current = null;
      stopProgress();
      setLoading(false); setGenerating(false); setPendingTheme(""); setGenTrail([]);
    }
  };

  const shownIndex = exercise ? Math.min(anchorIndex, Math.max(0, exercise.anchors.length - 1)) : 0;
  const anchor = exercise?.anchors[shownIndex];
  useEffect(() => {
    if (!anchor || sourceWithheld) { setSource(null); return; }
    let current = true;
    api.getSource(repositoryId, anchor.path, anchor.line).then((next) => { if (current) setSource(next); }).catch(() => { if (current) setSource(null); });
    return () => { current = false; };
  }, [anchor?.path, anchor?.line, repositoryId, sourceWithheld]);

  useModalLayer(() => setSourceOpen(false), sourceOpen);

  useEffect(() => {
    const slot = exercise?.code;
    setAnchorIndex(0);
    setCodeFiles(slot ? slot.files.map((file) => ({ ...file })) : []);
    setActiveCodePath(slot?.files[0]?.path ?? "");
  }, [exercise?.id]);

  const graded = useRef<HTMLDivElement>(null);
  useEffect(() => { if (result) graded.current?.scrollIntoView({ block: "nearest" }); }, [result]);

  const toggle = (id: string): void => setSelectedIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  /** 换主题或题型要清场：旧作答与判分不能留在这一栏。 */
  const clearExercise = (): void => {
    // 在途出题要真的停掉：否则它会继续跑模型与沙箱自证（费用照付），进度也会挂在新主题上
    const active = activeGeneration.current;
    if (active) {
      activeGeneration.current = null;
      void api.cancelExerciseGeneration(repositoryId, active.jobId).catch(() => undefined);
      active.controller.abort();
      setLoading(false); setGenerating(false); setPendingTheme(""); setGenTrail([]);
    }
    generationToken.current += 1;
    setAnswering(false); setSourceOpen(false);
    setExercise(null); setResult(null); t.setPracticeExplainMode(false); setText(""); setSelectedIds([]); setAnchorIndex(0);
    t.setPracticeUnit(""); t.setPracticeExercise(null);
  };
  /** list 是新增/删除时尚未提交的新列表。 */
  const switchModule = (id: string, list: PracticeTheme[] = modules): void => {
    if (id === activeModule) return;
    setActiveModule(id);
    clearExercise();
    emit(repositoryId, "module_switched", { from: activeModule, to: id, label: (list.find((item) => item.id === id)?.label ?? (id || "不限定主题")).slice(0, 120) });
  };
  const switchType = (next: ExerciseType): void => {
    if (next === exerciseType) return;
    setExerciseType(next);
    setGenerateReason(null);
    clearExercise();
  };
  /** 打开题库题：只预览，不重新出题、不花钱。 */
  const openBank = (next: Exercise): void => {
    const type = exerciseTypeOf(next.kind);
    setExerciseType(type);
    if (type === "design") setDesignKind(next.kind === "author_function" ? "author_function" : "patch_edit");
    const hit = next.tag ? modules.find((item) => item.label === next.tag) : undefined;
    if (hit) setActiveModule(hit.id);
    setExercise(next); setResult(null); t.setPracticeExplainMode(false); setText(""); setSelectedIds([]); setAnchorIndex(0); setError("");
    setAnswering(false);
    t.setPracticeUnit(next.title); t.setPracticeExercise(next);
  };
  const startBank = (next: Exercise): void => {
    openBank(next);
    setAnswering(true);
  };
  const removeExercise = async (target: Exercise): Promise<void> => {
    setPendingDelete(null);
    try {
      await api.deleteExercise(repositoryId, target.id);
    } catch (reason) {
      setError(failureText("删除失败", reason));
      return;
    }
    if (exercise?.id === target.id) clearExercise();
    refreshBank(); refreshSummary();
    showToast("已从题库删除");
  };
  const submit = async (): Promise<void> => {
    if (!exercise) return;
    setLoading(true); setError("");
    // 提交动作先记；判分结果由 exercise_result 记
    emit(repositoryId, "exercise_submitted", { exercise_id: exercise.id, kind: exercise.kind, module: activeModule, target_unit: exercise.targetUnitId });
    try {
      const answer = exercise.inputMode === "multi_select" ? { selectedIds } : exercise.inputMode === "code" ? { files: codeFiles } : { text };
      const next = await api.submitExercise(repositoryId, exercise.id, answer);
      if (exercise.inputMode === "code") { setSubmittedFiles(codeFiles); setExplanation(""); }
      setResult(next);
      refreshSummary();
      t.pushMessage("practice", "agent", `判分完成：${next.passed ? "已通过" : "继续完善"}（${Math.round(next.score * 100)}%）· ${next.feedback}`);
    } catch (reason) {
      setError(failureText("答案提交失败", reason));
    } finally {
      setLoading(false);
    }
  };

  const explain = async (): Promise<void> => {
    if (!exercise || !submittedFiles.length) return;
    setExplaining(true); setError("");
    try {
      const next = await api.explainExercise(repositoryId, exercise.id, { files: submittedFiles });
      setExplanation(next.explanation);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "讲评没走通");
    } finally {
      setExplaining(false);
    }
  };

  /** 面板只渲染前 MAX_RENDER_LINES 行；锚点行在范围外就不能说「已高亮」。 */
  const anchorRenderable = anchor ? isLineRendered(anchor.line) : true;
  const codeNote = anchor
    ? anchorRenderable
      ? "相关代码已高亮"
      : `相关代码超出预览上限（第 ${anchor.line} 行）`
    : "生成练习后显示相关代码";
  const codeNoteTitle = anchor && !anchorRenderable ? `面板渲染前 ${MAX_RENDER_LINES} 行，该锚点在渲染范围之外` : undefined;
  const sourceCard = (): ReactElement => (
    <section className="card clip code-card">
      <div className="code-context row between">
        <button
          type="button"
          className="cc-name cc-link"
          disabled={!anchor}
          title="在代码问答中打开这个文件"
          onClick={() => { if (anchor) navigate(`/app?workspace=teaching&file=${encodeURIComponent(anchor.path)}&line=${String(anchor.line)}`); }}
        >
          {anchor ? `${anchor.path}:${anchor.line}` : "练习上下文"}
        </button>
        <span className="fs-11 faint" title={codeNoteTitle ?? (anchor ? `${anchor.path}:${anchor.line}` : undefined)}>{codeNote}</span>
      </div>
      <SourceView source={source} emptyHint="相关代码还没读到" />
    </section>
  );
  const canSubmit = !loading && (exercise?.inputMode === "multi_select" ? selectedIds.length > 0 : exercise?.inputMode === "code" ? codeFiles.length > 0 : text.trim().length > 0);
  const activeCodeFile = codeFiles.find((file) => file.path === activeCodePath);
  const repositoryName = workspace.repositoryPath.split("/").filter(Boolean).pop() ?? repositoryId;
  /** 判分后选项着色依据：matched+missing 为标准答案项，unexpected 为多选项。 */
  const expectedOptionIds = result && result.gradingMode === "set_match"
    ? new Set([...(result.matchedIds ?? []), ...(result.missingIds ?? [])])
    : null;
  const wrongOptionIds = new Set(result?.unexpectedIds ?? []);
  const themeHint = theme?.hint ?? "";
  const genCurrent = genTrail.at(-1);
  const relatedFiles = referenceDesign && exercise?.anchors.length ? (
    <div className="related-files">
      <h2>相关文件</h2>
      <div className="row-wrap">
        {exercise.anchors.map((item) => (
          <button
            key={`${item.path}:${item.line}`}
            type="button"
            className="anchor-chip"
            title={`${item.path}:${item.line}`}
            onClick={() => navigate(`/app?workspace=teaching&file=${encodeURIComponent(item.path)}&line=${String(item.line)}`)}
          >
            <Icon name="file" size={12} />
            {item.path.split("/").pop()}:{item.line}
          </button>
        ))}
      </div>
    </div>
  ) : null;
  const typeWord = exerciseType === "analysis" ? "分析" : exerciseType === "design" ? "设计" : "理解";

  return (
    <>
      <PageTopbar
        crumb={<>
          <b>{repositoryName}</b>
          <span className="faint">/</span>
          <span>练习</span>
          <span className="faint">·</span>
          <span title="到期需要复习的题目数">待复习 {summary ? <><b className="num-warn">{summary.dueReviews}</b> 个</> : "读数未到"}</span>
        </>}
        showRailToggle
      />
      <MobileSwitcher labels={!exercise ? ["练习主题", "练习上下文"] : answering ? ["题目", "作答"] : ["选题", "预览"]} active={paneActive} onSelect={setPaneActive} />
      <div className="page page-practice">
        <ColumnResizer field="filePaneWidth" label="列表栏" growOn="right" />

        <aside className={`practice-side ${paneClass(0)}`}>
          {answering && exercise ? (
            <section className="chip-block">
              <div className="row between">
                <h3 className="section-title">题目</h3>
                <button type="button" className="btn btn-ghost btn-sm" title="回到题目预览" onClick={() => setAnswering(false)}>退出答题</button>
              </div>
              <div className="exercise-meta">
                <span>{exerciseKindLabel(exercise.kind)}</span>
                <span aria-hidden>·</span>
                <span title="按代码复杂度定档">难度 {exercise.difficulty}/5</span>
              </div>
              <h2 className="exercise-title">{exercise.title}</h2>
              <div className="exercise-prompt">{promptBody(exercise.prompt, relatedFiles ?? undefined)}</div>
              {!sourceWithheld && exercise.anchors.length ? (
                <button type="button" className="btn btn-ghost btn-sm" title={anchor ? `${anchor.path}:${anchor.line}` : "参考源码"} onClick={() => setSourceOpen(true)}>
                  <Icon name="file" size={13} />查看源码
                </button>
              ) : null}
            </section>
          ) : (
            <>
              <PracticeTypePicker value={exerciseType} onChange={switchType} designKind={designKind} onDesignKind={(next) => { setDesignKind(next); clearExercise(); }} />
              <PracticeThemes
                header="考察知识"
                modules={modules}
                activeId={activeModule}
                onSelectModule={switchModule}
                onRename={(id, label) => {
                  const nextLabel = label.trim() || "未命名主题";
                  setModules(modules.map((item) => (item.id === id ? { ...item, label: nextLabel } : item)));
                  void api.updateTopic(id, { label: nextLabel }).catch((reason: unknown) => showToast(failureText("主题改名失败", reason)));
                }}
                onAdd={(label) => {
                  void api.createTopic({ label }).then(({ topic }) => {
                    const next = [...modules, topicToTheme(topic)];
                    setModules(next);
                    switchModule(topic.id, next);
                  }).catch((reason: unknown) => showToast(failureText("新增主题失败", reason)));
                }}
                onRemove={(id) => {
                  setModules(modules.filter((item) => item.id !== id));
                  void api.deleteTopic(id).catch((reason: unknown) => showToast(failureText("删除主题失败", reason)));
                }}
                onReset={() => {
                  const removed = modules.map((item) => item.id);
                  setModules([]);
                  switchModule("");
                  for (const id of removed) void api.deleteTopic(id).catch((reason: unknown) => showToast(failureText("删除主题失败", reason)));
                }}
              >
                {themeHint ? <p className="field-note">{themeHint}</p> : null}
                {needsTheme ? <p className="field-note warn" title="分析题与设计题按主题挑代码">这个题型要先选一个考察主题。</p> : null}
              </PracticeThemes>
              <PracticeBank entries={bank} activeId={exercise?.id} onOpen={openBank} onStart={startBank} onDelete={setPendingDelete} />
            </>
          )}
          {pendingDelete ? (
            <DangerDialog
              title="从题库删除"
              body={`「${pendingDelete.title}」与它的复习排期会一起删掉；历史练习记录保留。`}
              deleteLabel="删除这道题"
              onDelete={() => void removeExercise(pendingDelete)}
              onClose={() => setPendingDelete(null)}
            />
          ) : null}
          {fallbackConfirm !== null ? (
            <DangerDialog
              title="没找到相关代码位置"
              body={`仓库中可能不存在相关考点，是否继续出题？`}
              deleteLabel="确认"
              deleteHint=""
              onDelete={() => { setFallbackConfirm(null); void generate(undefined, undefined, undefined, true); }}
              onClose={() => setFallbackConfirm(null)}
            />
          ) : null}
        </aside>

        <div className={`practice-main ${paneClass(1)}`}>
          <div className="practice-wrap">
            {error ? (
              <div className="banner banner-danger">
                <Icon name="alert" size={14} />
                <span className="banner-text">{error}</span>
                {/* 产物与文件脱节：出路是去导入页重跑 */}
                {/重新导入|已更新/.test(error) ? (
                  <span className="banner-actions"><button type="button" onClick={() => navigate("/import")}>去重新分析</button></span>
                ) : null}
                {generateReason === "theme_not_found" && exerciseType !== "analysis" ? (
                  <span className="banner-actions"><button type="button" onClick={() => { switchType("analysis"); void generate(undefined, undefined, "analysis"); }}>改用分析题</button></span>
                ) : null}
                {budgetTight ? (
                  <span className="banner-actions"><button type="button" onClick={() => navigate("/insights")}>去成本监控</button></span>
                ) : null}
              </div>
            ) : null}

            {generating && exercise ? (
              <div className="gen-progress" title={genCurrent?.detail}>
                <span className="spin"><Icon name="rotate" size={12} /></span>
                <span className="fs-11">{generationStageLabel(genCurrent?.stage)} · {elapsed} 秒</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={cancelGenerate}>取消</button>
              </div>
            ) : null}

            {!exercise && generating ? (
              <div className="card card-pad col">
                <div className="row between">
                  <div className="section-title">正在出题</div>
                  <div className="row">
                    <span className="fs-11 faint" title="从点下生成开始计时">{`已用 ${elapsed} 秒`}</span>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={cancelGenerate}>取消</button>
                  </div>
                </div>
                <div className="phase active" title={exerciseType === "design" ? "设计题会先在沙箱里自证再下发" : "按代码结构与主题出题"}>
                  <span className="phase-dot"><span className="spin"><Icon name="rotate" size={12} /></span></span>
                  <span className="fs-12">{pendingTheme ? `正在按「${pendingTheme}」出题` : "正在出题"}</span>
                </div>
                {genTrail.length ? (
                  <div className="gen-steps">
                    {genTrail.map((step, index) => {
                      const current = index === genTrail.length - 1;
                      return (
                        <div key={`${step.stage}:${step.detail ?? ""}:${String(index)}`} className={`gen-step${current ? " active" : ""}`} title={step.detail}>
                          <span className="gen-step-icon">{current ? <span className="spin"><Icon name="rotate" size={11} /></span> : <Icon name="check" size={11} />}</span>
                          <span className="fs-11">{generationStepText(step)}</span>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="fs-11 faint">等待模型响应</div>
                )}
              </div>
            ) : null}

            {!exercise && !loading ? (
              <div className="empty">
                <div className="empty-icon"><Icon name="practice" size={34} /></div>
                <div>{needsTheme ? "先选一个考察主题" : `还没有${typeWord}题`}</div>
                <button type="button" className="btn btn-accent" onClick={() => void generate()} disabled={loading || needsTheme} title={needsTheme ? "分析题与设计题按主题挑代码" : "按当前题型与主题出题"}><Icon name="play" size={14} /> 生成练习</button>
              </div>
            ) : null}

            {exercise ? (
              <div className="practice-cols">
                {!answering ? (
                  <div className="practice-topic">
                    <div className="exercise-meta">
                      <span>{exerciseKindLabel(exercise.kind)}</span>
                      <span aria-hidden>·</span>
                      <span title="按代码复杂度定档">难度 {exercise.difficulty}/5</span>
                    </div>
                    <h2 className="exercise-title">{exercise.title}</h2>
                    <ExercisePrompt key={exercise.id} text={exercise.prompt} related={relatedFiles ?? undefined} />
                    {!sourceWithheld ? (exercise.anchors.length ? sourceCard() : <p className="entry-empty">这道题没有关联的仓库代码。</p>) : null}
                  </div>
                ) : null}

                <div className="practice-answer">
                  {answering ? (
                    <>
                      <div className="row between">
                        <span className="section-title">{exercise.inputMode === "code" ? "你的代码" : "你的回答"}</span>
                        <span className="fs-11 faint" title="改过代码后要重新出题">{gradingLabel(exercise.gradingMode)}</span>
                      </div>

                      {exercise.inputMode === "multi_select" ? (
                        <div className="col">
                          {exercise.options?.map((option) => {
                            const expected = expectedOptionIds?.has(option.id) ?? false;
                            const picked = selectedIds.includes(option.id);
                            const cls = result ? (expected ? "correct" : wrongOptionIds.has(option.id) ? "wrong" : "") : "";
                            const note = result ? (expected ? (picked ? "标准答案，已选" : "标准答案，漏选") : picked ? "多选了这一项" : null) : null;
                            return (
                              <button
                                type="button"
                                key={option.id}
                                className={`option-row ${cls}${picked ? " picked" : ""}`}
                                disabled={!!result}
                                onClick={() => toggle(option.id)}
                                title={note ?? undefined}
                              >
                                <span className="option-box">{picked ? <Icon name="check" size={11} /> : null}</span>
                                <span className="grow col"><code>{option.label}</code>{option.detail ? <small className="fs-11 faint">{option.detail}</small> : null}</span>
                                {result && expected && !picked ? <span className="badge badge-warn push-right">漏选</span> : null}
                                {result && !expected && picked ? <span className="badge badge-danger push-right">多选</span> : null}
                              </button>
                            );
                          })}
                        </div>
                      ) : null}

                      {exercise.inputMode === "code" && exercise.code ? (
                        <div className="col">
                          <p className="fs-11 faint">要改的文件</p>
                          {codeFiles.length > 1 ? (
                            <div className="tabs light" role="tablist" aria-label="下发代码文件">
                              {codeFiles.map((file) => (
                                <button
                                  type="button"
                                  key={file.path}
                                  role="tab"
                                  aria-selected={file.path === activeCodePath}
                                  className={file.path === activeCodePath ? "tab active" : "tab"}
                                  title={file.path}
                                  onClick={() => setActiveCodePath(file.path)}
                                >
                                  <Icon name="file" size={12} />
                                  <code>{file.path.split("/").pop()}</code>
                                </button>
                              ))}
                            </div>
                          ) : null}
                          {activeCodeFile ? (
                            <CodeEditor
                              file={activeCodeFile}
                              language={exercise.code.language}
                              resetKey={`${exercise.id}:${activeCodePath}`}
                              ariaLabel={exercise.code.files.length > 1 ? "练习代码编辑器" : `编辑 ${activeCodePath}`}
                              onChange={(contents) => setCodeFiles((current) => current.map((file) => (file.path === activeCodePath ? { ...file, contents } : file)))}
                            />
                          ) : null}
                        </div>
                      ) : null}

                      {exercise.inputMode !== "multi_select" && exercise.inputMode !== "code" ? (
                        <textarea
                          className="ans-textarea"
                          value={text}
                          onChange={(event) => setText(event.target.value)}
                          rows={8}
                          aria-label="练习答案"
                          placeholder={answerPlaceholder(exercise.kind, exercise.gradingMode)}
                        />
                      ) : null}

                      {result ? (
                        <div ref={graded}>
                          <GradedPanel exercise={exercise} result={result} explanation={explanation} explaining={explaining} onExplain={() => void explain()} onRedo={() => { setResult(null); t.setPracticeExplainMode(false); setExplanation(""); setSubmittedFiles([]); }} />
                        </div>
                      ) : null}
                    </>
                  ) : null}

                  <div className="practice-actions">
                    {answering ? (result ? null : (
                      <button type="button" className="btn btn-primary" onClick={() => void submit()} disabled={!canSubmit}>
                        {loading ? <span className="spin"><Icon name="rotate" size={15} /></span> : <Icon name="check" size={15} />}提交判分
                      </button>
                    )) : (
                      <button type="button" className="btn btn-primary" onClick={() => setAnswering(true)}>
                        <Icon name="play" size={14} />开始答题
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => void(isSyntheticUnit(exercise.targetUnitId) ? generate(undefined, llmNonce(exercise.targetUnitId) + 1) : generate(exercise.targetUnitId))}
                      disabled={loading}
                      title={isSyntheticUnit(exercise.targetUnitId) ? "换一题不影响旧题记录" : "按这段代码再出一题"}
                    ><Icon name="rotate" size={14} />换一题</button>
                    <label
                      className={`explain-switch${result ? "" : " disabled"}`}
                      title={result ? "讲解模式：开（可以讲答案与推导）。对话里的提问随之放开边界。" : "提交本题并判分后，才能开启讲解模式"}
                    >
                      <input
                        type="checkbox"
                        role="switch"
                        checked={Boolean(result) && t.practiceExplainMode}
                        disabled={!result}
                        aria-label="讲解模式"
                        onChange={(event) => t.setPracticeExplainMode(event.target.checked)}
                      />
                      <span className="track" aria-hidden><span className="knob" /></span>
                      <span className="explain-switch-label">讲解模式</span>
                    </label>
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>
      {sourceOpen && exercise?.anchors.length && !sourceWithheld ? (
        <div className="modal-mask" onClick={() => setSourceOpen(false)}>
          <div className="modal source-modal" role="dialog" aria-modal="true" aria-label="参考源码" onClick={(event) => event.stopPropagation()}>
            <div className="modal-head">
              <h3>参考源码</h3>
              <button type="button" className="icon-btn" aria-label="关闭" title="关闭" onClick={() => setSourceOpen(false)}><Icon name="x" size={14} /></button>
            </div>
            <div className="modal-body">
              {exercise.anchors.length > 1 ? (
                <div className="row-wrap">
                  {exercise.anchors.map((item, index) => (
                    <button
                      type="button"
                      key={`${item.path}:${item.line}`}
                      className="anchor-chip"
                      aria-pressed={index === shownIndex}
                      title={`${item.path}:${item.line}`}
                      onClick={() => setAnchorIndex(index)}
                    >
                      <Icon name="file" size={12} />
                      {item.path.split("/").pop()}:{item.line}
                    </button>
                  ))}
                </div>
              ) : null}
              {sourceCard()}
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function GradedPanel({ exercise, result, explanation, explaining, onExplain, onRedo }: { exercise: Exercise; result: ExerciseResult; explanation: string; explaining: boolean; onExplain: () => void; onRedo: () => void }): ReactElement {
  const optionLabel = (id: string): string => exercise.options?.find((item) => item.id === id)?.label ?? id;
  /** 逐条判定行两种来源：set_match 的 id 数组；execution 只有总体判定。 */
  const rows: { passed: boolean; label: string }[] = result.gradingMode === "execution"
    ? [{ passed: result.passed, label: result.passed ? "测试全部通过" : "测试没有全部通过" }]
    : result.gradingMode === "set_match"
      ? [
          ...(result.matchedIds ?? []).map((id) => ({ passed: true, label: `选中 ${optionLabel(id)}` })),
          ...(result.missingIds ?? []).map((id) => ({ passed: false, label: `漏选 ${optionLabel(id)}` })),
          ...(result.unexpectedIds ?? []).map((id) => ({ passed: false, label: `多选 ${optionLabel(id)}` }))
        ]
      : [];
  const sm2 = [`间隔 ${result.review.intervalDays} 天`, `第 ${result.review.repetitions} 次复习`];

  return (
    <div className={`feedback-panel ${result.passed ? "feedback-pass" : "feedback-fail"}`}>
      <div className="feedback-head">
        <Icon name={result.passed ? "check" : "alert"} size={16} />
        {result.passed ? "通过" : "未通过"} · {Math.round(result.score * 100)} 分
      </div>

      <p>{result.feedback}</p>

      {rows.length ? (
        <div className="test-table" title={result.gradingMode === "execution" ? "只显示通过数与失败数" : "选项与标准答案逐项比对"}>
          {rows.map((row, index) => (
            <div className={`test-row ${row.passed ? "pass" : "fail"}`} key={`${row.label}-${index}`}>
              <span className="t-status">{row.passed ? "通过" : "未通过"}</span>
              <span>{row.label}</span>
            </div>
          ))}
        </div>
      ) : null}

      <div className="due-note" title={sm2.join(" · ")}>
        <Icon name="rotate" size={13} /> 下次复习 <b>{dateText(result.review.dueAt)}</b>
      </div>

      <div className="row">
        {result.passed ? null : <button type="button" className="btn btn-ghost btn-sm" onClick={onRedo} title="收起判分结果，答案留着可再交">再试一次</button>}
        {exercise.inputMode === "code" && !explanation ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onExplain} disabled={explaining} title="需要一次模型请求">
            {explaining ? <span className="spin"><Icon name="rotate" size={14} /></span> : <Icon name="zap" size={14} />}讲解这版
          </button>
        ) : null}
      </div>

      {explanation ? (
        <div className="msg msg-agent full-width">
          <div className="msg-bubble full-width"><Markdown content={explanation} /></div>
        </div>
      ) : null}
    </div>
  );
}

/** 题面走 Markdown；折叠状态不跨题保留。 */
function ExercisePrompt({ text, related }: { text: string; related?: ReactNode }): ReactElement {
  const [open, setOpen] = useState(false);
  const long = text.length > 700 || text.split("\n").length > 14;
  if (!long) return <div className="exercise-prompt">{promptBody(text, related)}</div>;
  return (
    <>
      <div className={`exercise-prompt${open ? "" : " clamped"}`}>{promptBody(text, related)}</div>
      <button type="button" className="btn btn-ghost btn-sm prompt-toggle" aria-expanded={open} onClick={() => setOpen((prev) => !prev)}>
        {open ? "收起" : "展开"}
      </button>
    </>
  );
}

/** 题面三节（问题描述 / 示例 / 注意事项）；「相关文件」插在示例之前，由界面渲染。 */
function promptBody(text: string, related?: ReactNode): ReactElement {
  if (!related) return <Markdown content={text} />;
  const match = /\n#{2,4}\s*(?:输入输出)?示例/.exec(text);
  if (!match) return <><Markdown content={text} />{related}</>;
  return <><Markdown content={text.slice(0, match.index)} />{related}<Markdown content={text.slice(match.index)} /></>;
}
