import { DiagramNode, DiagramSummary, RepositoryIndex } from "@codebase-tutor/domain";
import type { Diagram } from "@codebase-tutor/domain";

import {useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { useNavigate } from "react-router-dom";
import { api, subscribeServerEvents, type DiagramPosition, type DiagramWarning, type SaveState, type Workspace } from "../api/client";
import type { ScopedChatApi } from "../agent/scopedChatApi";
import { Loading } from "../ui/Loading";
import { RepoTree } from "../source/RepoTree";
import { MobileSwitcher, PageTopbar, useMobilePanes } from "./WorkspaceChrome";
import { ColumnResizer } from "../ui/ColumnResizer";
import { DangerDialog } from "../ui/DangerDialog";
import { DiagramCanvas, type DragCommit } from "../map/DiagramCanvas";
import { GalleryPane } from "../map/GalleryPane";
import { NodeDrawer, type DrawerEdge, type DrawerFile, type NodeResolution } from "../map/NodeDrawer";
import { emit } from "../journal";
import { failureText, showToast, toastFailure } from "../ui/toast";

// 架构全景 = agent 画图工作区：左栏图库与项目目录两个 tab，右栏画布。
// 本页请求全是免费读，不碰模型。
// 界面只写几何；结构改动只经对话里的 agent（set_diagram），无增删节点按钮。

/** 按仓记「正打开哪张图 + 左栏停在哪个 tab」。 */
const MAP_MEMORY_KEY = "codebase-tutor.map-memory";
type RailTab = "gallery" | "tree";
interface MapMemory { openId: string | null; railTab: RailTab }
const EMPTY_MEMORY: MapMemory = { openId: null, railTab: "gallery" };

type MapMemoryMap = Record<string, MapMemory>;

function readMapMemory(repositoryId: string): MapMemory {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(MAP_MEMORY_KEY);
  } catch {
    return EMPTY_MEMORY; // 存储不可用时照常工作
  }
  if (!raw) return EMPTY_MEMORY;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return EMPTY_MEMORY; // 坏数据按「没记过」处理
  }
  const entry = (parsed as MapMemoryMap | null)?.[repositoryId];
  if (!entry || typeof entry !== "object") return EMPTY_MEMORY;
  const openId = typeof entry.openId === "string" ? entry.openId : null;
  const railTab: RailTab = entry.railTab === "tree" ? "tree" : "gallery";
  return { openId, railTab };
}

function writeMapMemory(repositoryId: string, memory: MapMemory): void {
  try {
    const raw = localStorage.getItem(MAP_MEMORY_KEY);
    let map: MapMemoryMap = {};
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object") map = parsed as MapMemoryMap;
    }
    map[repositoryId] = memory;
    localStorage.setItem(MAP_MEMORY_KEY, JSON.stringify(map));
  } catch {
    /* 写失败不打断操作 */
  }
}

/** 几何写入的去抖窗口：连续拖动合并成一次 PUT。 */
const GEOMETRY_DEBOUNCE_MS = 300;

export function DiagramPage({ workspace, chat: t, visible, onQuickPrompt }: { workspace: Workspace; chat: ScopedChatApi; visible: boolean; onQuickPrompt?: (text: string) => void }): ReactElement {
  const repositoryId = workspace.repositoryId;
  const memory = useMemo(() => readMapMemory(repositoryId), [repositoryId]);
  const [railTab, setRailTab] = useState<RailTab>(memory.railTab);
  const [openId, setOpenId] = useState<string | null>(memory.openId);
  const [query, setQuery] = useState("");

  const [diagrams, setDiagrams] = useState<DiagramSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [galleryNonce, setGalleryNonce] = useState(0);
  const [diagramNonce, setDiagramNonce] = useState(0);

  const [diagram, setDiagram] = useState<Diagram | null>(null);
  const [serverWarnings, setServerWarnings] = useState<DiagramWarning[]>([]);
  const [filesByNode, setFilesByNode] = useState<Record<string, { path: string; line: number }[]>>({});
  const [diagramLoading, setDiagramLoading] = useState(false);
  const [diagramError, setDiagramError] = useState("");
  const [selected, setSelected] = useState<DiagramNode | null>(null);

  const [saveState, setSaveState] = useState<SaveState>("synced");
  const [saveError, setSaveError] = useState("");
  const [fitNonce, setFitNonce] = useState(0);
  const [versionsSignal, setVersionsSignal] = useState(0);
  const versionsWantedFor = useRef<string | null>(null);

  const [index, setIndex] = useState<RepositoryIndex | null>(null);
  const [indexError, setIndexError] = useState("");

  const openIdRef = useRef(openId);
  openIdRef.current = openId;
  const onQuickPromptRef = useRef(onQuickPrompt);
  onQuickPromptRef.current = onQuickPrompt;
  const navigate = useNavigate();
  const [paneActive, paneClass, setPaneActive] = useMobilePanes();

  useEffect(() => { writeMapMemory(repositoryId, { openId, railTab }); }, [repositoryId, openId, railTab]);

  /* ---------- 与对话栏之间的两格：打开的图与卡片点开的图 ---------- */
  // 本页是 openDiagram 唯一写入方；卡片经 pendingDiagramOpen 投递开图，取完即清
  useEffect(() => {
    if (!openId) { if (t.openDiagram) t.setOpenDiagram(null); return; }
    const summary = diagrams.find((item) => item.id === openId);
    const name = diagram?.id === openId ? diagram.name : summary?.name;
    if (!name) return; // 名字未到位先等一拍，不上送假名字
    if (t.openDiagram?.id === openId && t.openDiagram.name === name) return;
    t.setOpenDiagram({ id: openId, name });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openId, diagram?.id, diagram?.name, diagrams]);

  useEffect(() => {
    const wanted = t.pendingDiagramOpen;
    if (!wanted) return;
    t.clearDiagramOpen();
    setSelected(null);
    setOpenId(wanted.id);
    setRailTab("gallery");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [t.pendingDiagramOpen]);

  /* ---------- 图库清单（免费读；只在页面可见时取） ---------- */
  useEffect(() => {
    if (!visible) return;
    let current = true;
    setListLoading(true);
    setListError("");
    api.listDiagrams(repositoryId)
      .then((result) => { if (current) setDiagrams(result.diagrams); })
      .catch((reason: unknown) => { if (current) setListError(failureText("图库读取失败", reason)); })
      .finally(() => { if (current) setListLoading(false); });
    return () => { current = false; };
  }, [repositoryId, visible, galleryNonce, t.dataVersion]);

  const refreshGallery = useCallback((): void => { setGalleryNonce((value) => value + 1); }, []);

  /** 取图收尾：图与引用告警一起落地，同时处理「版本历史」入口。 */
  const applyDiagram = useCallback((next: Diagram): void => {
    setDiagram(next);
    if (versionsWantedFor.current === next.id) {
      versionsWantedFor.current = null;
      setVersionsSignal((value) => value + 1);
    }
  }, []);

  /* ---------- 当前这张图（免费读） ---------- */
  useEffect(() => {
    if (!openId) { setDiagram(null); setServerWarnings([]); setSelected(null); setDiagramError(""); return; }
    if (!visible) return;
    let current = true;
    setDiagramLoading(true);
    setDiagramError("");
    api.getDiagram(repositoryId, openId)
      .then((result) => {
        if (!current) return;
        applyDiagram(result.diagram);
        setServerWarnings(result.warnings ?? []);
        setFilesByNode(result.filesByNode ?? {});
        setSaveState("synced");
      })
      .catch((reason: unknown) => {
        if (!current) return;
        setDiagram(null);
        setDiagramError(reason instanceof Error ? reason.message : "这张图没读到");
      })
      .finally(() => { if (current) setDiagramLoading(false); });
    return () => { current = false; };
  }, [repositoryId, openId, visible, diagramNonce, t.dataVersion, applyDiagram]);

  /** 换仓：上一仓的欠下位置队列作废。 */
  useEffect(() => {
    pendingByDiagram.current.clear();
    window.clearTimeout(geometryTimer.current);
    geometryInFlight.current = false;
    setSaveState("synced");
    setSaveError("");
  }, [repositoryId]);

  /* ---------- 引擎广播：agent 画完 / 改完 / 删了（几何拖动不广播） ---------- */
  useEffect(() => {
    const controller = new AbortController();
    subscribeServerEvents((event) => {
      if (event.type !== "diagram_updated") return;
      if (event.payload.repositoryId !== repositoryId) return;
      refreshGallery();
      const changedId = typeof event.payload.diagramId === "string" ? event.payload.diagramId : null;
      if (!changedId) return;
      if (changedId === openIdRef.current) setDiagramNonce((value) => value + 1);
    }, controller.signal);
    return () => controller.abort();
  }, [repositoryId, refreshGallery]);

  /* ---------- 项目目录（栏宽与代码问答页共用同一条拖拽） ---------- */
  useEffect(() => {
    if (!visible || railTab !== "tree" || index) return;
    let current = true;
    setIndexError("");
    api.getIndex(repositoryId)
      .then((next) => { if (current) setIndex(next); })
      .catch((reason: unknown) => { if (current) setIndexError(reason instanceof Error ? reason.message : "文件索引没读到"); });
    return () => { current = false; };
  }, [repositoryId, visible, railTab, index]);

  /* ---------- 几何落盘：去抖 + 在途合并，乐观更新本地那份 ---------- */
  /** 待发位置按图分组：跨图拖动时两张图的队列互不合并。 */
  const pendingByDiagram = useRef(new Map<string, { positions: Map<string, DiagramPosition>; groups: Map<string, DiagramPosition> }>());
  const geometryTimer = useRef(0);
  const geometryInFlight = useRef(false);
  const diagramIdForGeometry = useRef<string | null>(openId);
  diagramIdForGeometry.current = openId;

  /** 去抖计时器与发送函数经 ref 衔接。 */
  const sendNow = useRef<() => void>(() => undefined);
  const scheduleGeometry = useCallback((): void => {
    window.clearTimeout(geometryTimer.current);
    geometryTimer.current = window.setTimeout(() => sendNow.current(), GEOMETRY_DEBOUNCE_MS);
  }, []);

  const sendGeometry = useCallback(async (): Promise<void> => {
    if (geometryInFlight.current) return;
    const head = pendingByDiagram.current.entries().next();
    if (head.done) return;
    const [diagramId, queued] = head.value;
    const entries = [...queued.positions.values()];
    const groupEntries = [...queued.groups.values()];
    pendingByDiagram.current.delete(diagramId);
    if (!entries.length && !groupEntries.length) return;
    geometryInFlight.current = true;
    setSaveState("saving");
    setSaveError("");
    try {
      const { diagram: written } = await api.saveDiagramGeometry(repositoryId, diagramId, entries, groupEntries.length ? groupEntries : undefined);
      // 名字/来源/时间取引擎回读，位置保留本地拖完的那份
      setDiagram((current) => (current && current.id === written.id ? { ...current, name: written.name, source: written.source, updatedAt: written.updatedAt } : current));
      setDiagrams((current) => current.map((item) => (item.id === written.id ? { ...item, name: written.name, updatedAt: written.updatedAt } : item)));
      setSaveState("saved");
    } catch (reason: unknown) {
      setSaveState("failed");
      setSaveError(failureText("位置保存失败", reason));
    } finally {
      geometryInFlight.current = false;
      if (pendingByDiagram.current.size) scheduleGeometry();
    }
  }, [repositoryId, scheduleGeometry]);
  sendNow.current = (): void => { void sendGeometry(); };

  /** 切图或删图前先送出上一张欠的位置。 */
  const flushQueuedGeometry = useCallback((): void => {
    window.clearTimeout(geometryTimer.current);
    sendNow.current();
  }, []);

  /** 拖动结束：先写本地，再排队一次 PUT；不重取整图、不产生版本。 */
  const handleNodeMove = useCallback((commit: DragCommit): void => {
    const diagramId = diagramIdForGeometry.current;
    if (!diagramId) return;
    setDiagram((current) => (current ? { ...current, body: commit.body } : current));
    const queued = pendingByDiagram.current.get(diagramId) ?? { positions: new Map(), groups: new Map() };
    for (const position of commit.positions) queued.positions.set(position.id, position);
    for (const group of commit.groups ?? []) queued.groups.set(group.id, group);
    pendingByDiagram.current.set(diagramId, queued);
    setSaveState("queued");
    scheduleGeometry();
  }, [scheduleGeometry, flushQueuedGeometry]);

  useEffect(() => () => { window.clearTimeout(geometryTimer.current); }, []);

  /* ---------- 引用核对：服务端按索引/依赖图解析，客户端只展示 ---------- */
  const warnings = serverWarnings;
  const staleReasonFor = useCallback((id: string): string | undefined => warnings.find((item) => item.node === id)?.reason, [warnings]);

  /* ---------- 抽屉的三份读数：说明落点、关联文件、出边 ---------- */
  const filesOf = useCallback((node: DiagramNode): DrawerFile[] => {
    if (node.kind !== "module") return [];
    return (filesByNode[node.id] ?? []).map((file) => ({ path: file.path, line: file.line }));
  }, [filesByNode]);

  const resolutionOf = useCallback((node: DiagramNode): NodeResolution => {
    const stale = staleReasonFor(node.id);
    if (stale) return { state: "stale", reason: stale };
    if (node.kind !== "module") return { state: "unknown" };
    const files = filesOf(node);
    return files.length ? { state: "ok", files } : { state: "unknown" };
  }, [staleReasonFor, filesOf]);

  const outgoingOf = useCallback((node: DiagramNode): DrawerEdge[] => {
    if (!diagram) return [];
    const labelOf = new Map(diagram.body.nodes.map((item) => [item.id, item.label]));
    return diagram.body.edges
      .filter((edge) => edge.from === node.id)
      .map((edge) => ({ edge, toLabel: labelOf.get(edge.to) ?? edge.to }));
  }, [diagram]);

  const openDiagram = useCallback((id: string): void => {
    setSelected(null);
    setOpenId(id);
  }, []);

  const createDiagram = useCallback((): void => {
    void (async () => {
      try {
        const { diagram: created } = await api.createDiagram(repositoryId);
        setDiagrams((current) => [createdSummary(created), ...current]);
        versionsWantedFor.current = null;
        setSelected(null);
        setOpenId(created.id);
        setRailTab("gallery");
        showToast(`已建空白图「${created.name}」`);
      } catch (reason: unknown) {
        toastFailure("新建失败", reason);
      }
    })();
  }, [repositoryId]);

  const renameDiagram = useCallback((id: string, name: string): void => {
    void (async () => {
      try {
        const { diagram: renamed } = await api.renameDiagram(repositoryId, id, name);
        setDiagrams((current) => current.map((item) => (item.id === id ? { ...item, name: renamed.name, updatedAt: renamed.updatedAt } : item)));
        if (id === diagramIdForGeometry.current) setDiagram((current) => (current ? { ...current, name: renamed.name, updatedAt: renamed.updatedAt } : current));
      } catch (reason: unknown) {
        toastFailure("改名失败", reason);
        refreshGallery();
      }
    })();
  }, [repositoryId, refreshGallery]);

  const [pendingDiagramDelete, setPendingDiagramDelete] = useState<DiagramSummary | null>(null);

  const runRemoveDiagram = useCallback((item: DiagramSummary): void => {
    void (async () => {
      try {
        await api.deleteDiagram(repositoryId, item.id);
        setDiagrams((current) => current.filter((entry) => entry.id !== item.id));
        if (item.id === openIdRef.current) { setOpenId(null); setSelected(null); }
        showToast(`已删除「${item.name}」`);
      } catch (reason: unknown) {
        toastFailure("删除失败", reason);
        refreshGallery();
      }
    })();
  }, [repositoryId, refreshGallery]);

  /** 图库点「版本历史」：未打开的图先取回再弹菜单。 */
  const openVersions = useCallback((item: DiagramSummary): void => {
    if (item.id === openIdRef.current) { setVersionsSignal((value) => value + 1); return; }
    versionsWantedFor.current = item.id;
    setOpenId(item.id);
  }, []);

  const restoreVersion = useCallback((index: number): void => {
    const diagramId = diagramIdForGeometry.current;
    if (!diagramId) return;
    void (async () => {
      try {
        const { diagram: restored } = await api.restoreDiagram(repositoryId, diagramId, index);
        applyDiagram(restored);
        setSelected(null);
        pendingByDiagram.current.delete(diagramId);
        setSaveState("synced");
        setFitNonce((value) => value + 1);
        refreshGallery();
        showToast("已恢复到那一版");
      } catch (reason: unknown) {
        toastFailure("恢复失败", reason);
      }
    })();
  }, [repositoryId, applyDiagram, refreshGallery]);

  const openFile = useCallback((path: string): void => {
    t.setMapScope([path]);
    t.setMapFile(path);
    t.setMapBinding({ kind: "file", path });
    showToast(`已选中 · ${path}`);
    emit(repositoryId, "file_anchored", { path, source: "anchor" });
  }, [repositoryId, t]);

  /** 绑定节点给对话：核得上带文件清单，核不上退回全局视野。 */
  /** 目录同样可以作对话范围：后端按已分析文件展开，不当成要读的文件。 */
  const openDir = useCallback((path: string): void => {
    t.setMapScope([]);
    t.setMapFile("");
    t.setMapBinding({ kind: "dir", path });
    showToast(path ? `已选中目录 · ${path}` : "已选中仓库根目录");
    emit(repositoryId, "file_anchored", { path: path || ".", source: "directory" });
  }, [repositoryId, t]);

  const bindNode = useCallback((node: DiagramNode): void => {
    const files = filesOf(node);
    if (files.length) {
      t.setMapScope(files.map((file) => file.path));
      t.setMapFile("");
      t.setMapBinding({ kind: "module", title: node.label });
      showToast(`对话已切到「${node.label}」`);
      return;
    }
    t.setMapScope([]);
    t.setMapFile("");
    t.setMapBinding({ kind: "module", title: node.label });
    showToast(node.kind === "note" ? `对话已绑到便签「${node.label}」` : "这个引用核不上");
  }, [filesOf, t]);

  const gotoTeach = useCallback((node: DiagramNode): void => {
    const files = filesOf(node);
    if (node.ref?.startsWith("file:") || node.ref?.startsWith("dir:")) t.setScopeRef(node.ref);
    else if (files[0]) t.setScopeRef(`file:${files[0].path}`);
    navigate("/app?workspace=teaching");
  }, [filesOf, navigate, t]);

  const selectNode = useCallback((node: DiagramNode | null): void => {
    setSelected(node);
    if (node) emit(repositoryId, "flow_node_selected", { node_id: node.id, title: node.label.slice(0, 120), view: "canvas" });
  }, [repositoryId]);

  const quickPrompt = useCallback((text: string): void => {
    const handler = onQuickPromptRef.current;
    if (handler) { handler(text); return; }
    t.setContent(text);
    showToast("已填进对话栏");
  }, [t]);

  const drawer = selected && diagram ? (
    <NodeDrawer
      node={selected}
      outgoing={outgoingOf(selected)}
      files={filesOf(selected)}
      resolution={resolutionOf(selected)}
      onClose={() => setSelected(null)}
      onOpenFile={openFile}
      onGotoTeach={() => gotoTeach(selected)}
      onBind={() => bindNode(selected)}
    />
  ) : null;

  const repositoryName = (index?.repositoryPath ?? workspace.repositoryPath).split("/").filter(Boolean).pop() ?? repositoryId;
  const lineOf = useMemo(() => {
    const map = new Map<string, number>();
    index?.files.forEach((file) => map.set(file.path, file.lines));
    return map;
  }, [index]);

  const topbar = <PageTopbar crumb={<><b>{repositoryName}</b><span className="faint">/</span><span>架构全景</span></>} showRailToggle />;

  return (
    <>
      {topbar}
      <MobileSwitcher labels={["图库 / 目录", "画布"]} active={paneActive} onSelect={setPaneActive} />
      <div className="page page-map">
        <ColumnResizer field="filePaneWidth" label="列表栏" growOn="right" />
        <aside className={`map-rail ${paneClass(0)}`}>
          <div className="rail-tabs" role="tablist" aria-label="左栏">
            <button type="button" role="tab" aria-selected={railTab === "gallery"} className={`rail-tab ${railTab === "gallery" ? "active" : ""}`} onClick={() => setRailTab("gallery")}>图库</button>
            <button type="button" role="tab" aria-selected={railTab === "tree"} className={`rail-tab ${railTab === "tree" ? "active" : ""}`} onClick={() => setRailTab("tree")}>项目目录</button>
          </div>
          {railTab === "gallery" ? (
            <>
              <GalleryPane
                diagrams={diagrams}
                openId={openId}
                loading={listLoading}
                error={listError}
                query={query}
                onQueryChange={setQuery}
                onOpen={openDiagram}
                onCreate={createDiagram}
                onRename={renameDiagram}
                onVersions={openVersions}
                onDelete={setPendingDiagramDelete}
              />
              {pendingDiagramDelete ? (
                <DangerDialog
                  title="删除这张图"
                  body={`「${pendingDiagramDelete.name}」连同它的版本历史一起删掉，找不回来。`}
                  deleteLabel={`删除「${pendingDiagramDelete.name}」`}
                  onDelete={() => { const item = pendingDiagramDelete; setPendingDiagramDelete(null); runRemoveDiagram(item); }}
                  onClose={() => setPendingDiagramDelete(null)}
                />
              ) : null}
            </>
          ) : (
            <div className="map-side-tree">
              {indexError ? <p className="gallery-error">{indexError}</p> : null}
              {index ? (
                <RepoTree
                  nodes={index.fileTree}
                  onOpenFile={openFile}
                  onOpenDir={openDir}
                  activePath={t.mapFile}
                  activeDir={t.mapBinding?.kind === "dir" ? t.mapBinding.path : undefined}
                  lineOf={lineOf}
                  badge={(node, depth) => (depth === 0 ? groupLabel(node.name) : undefined)}
                />
              ) : <Loading />}
            </div>
          )}
        </aside>

        <DiagramCanvas
          diagram={diagram}
          warnings={warnings}
          saveState={saveState}
          saveError={saveError}
          loading={listLoading}
          error={listError || diagramError}
          fitNonce={fitNonce}
          versionsSignal={versionsSignal}
          onQuickPrompt={quickPrompt}
          onRename={(name) => { if (diagram) renameDiagram(diagram.id, name); }}
          onRestore={restoreVersion}
          onNodeMove={handleNodeMove}
          onSelect={selectNode}
          drawer={drawer}
        />
      </div>
    </>
  );
}

/** 新建后本地插一条摘要，数字取引擎返回的图。 */
function createdSummary(diagram: Diagram): DiagramSummary {
  return {
    id: diagram.id,
    name: diagram.name,
    source: diagram.source,
    updatedAt: diagram.updatedAt,
    nodes: diagram.body.nodes.length,
    edges: diagram.body.edges.length,
    versions: diagram.versions.length
  };
}

/** 顶层目录的语义标注。 */
const GROUP_LABELS: { pattern: RegExp; label: string }[] = [
  { pattern: /^(src|lib|app|apps|packages|core|internal|server|client|service|services)$/i, label: "核心代码" },
  { pattern: /^(tests?|spec|specs|__tests__|e2e)$/i, label: "行为证据" },
  { pattern: /^(docs?|documentation|wiki|examples?)$/i, label: "项目说明" },
  { pattern: /^(public|assets?|static|images?|fonts?)$/i, label: "静态资源" },
  { pattern: /^(scripts?|tools?|bin|build|config|configs)$/i, label: "脚本与配置" },
];

function groupLabel(name: string): string {
  return GROUP_LABELS.find((entry) => entry.pattern.test(name))?.label ?? "其他文件";
}
