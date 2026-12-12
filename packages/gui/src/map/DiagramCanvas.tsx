import { DiagramBody, DiagramNode } from "@codebase-tutor/domain";
import type { Diagram } from "@codebase-tutor/domain";

import {useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactElement, type ReactNode } from "react";
import type { DiagramPosition, DiagramWarning, SaveState } from "../api/client";
import { Icon } from "../ui/icons";
import { InlineName, PopMenu, type MenuItem } from "../ui/PopMenu";
import {
  DEFAULT_VIEW, EDGE_ORIGINS, ORIGIN_SHORT, ZOOM_MAX, ZOOM_MIN,
  boundsOf, edgeClusters, edgeGeometry, fitView, groupMembers, groupRects, notePreview, relativeTime, safeFileName, subLineOf, versionTime, worldSizeOf, zoomAt,
  type EdgeCluster, type EdgeGeometry, type NodeBoxes, type Size, type View
} from "./diagramView";
import { bodyToMarkdown, bodyToMermaid, bodyToSvg, canvasMeasure, svgToPng } from "./diagramExport";

/**
  画图工作区的画布列：界面只拖动与改名，结构改动仅经 agent 的 set_diagram，本列请求全是本地读写。
  视野按图 id 缓存，仅在换图 / 变空 / 手动触发时 fit；边端点取 ResizeObserver 量出的节点盒子。
*/

interface DragState {
  kind: "pan" | "node" | "group";
  pointerId: number;
  sx: number;
  sy: number;
  /** pan：起手时的视野；node/group：起手时锚点的坐标。 */
  ox: number;
  oy: number;
  /** group：整组起手坐标，含锚点（group id）与组内节点。 */
  origins?: { id: string; x: number; y: number }[];
  moved: boolean;
  id?: string;
  /** 拖动中的落点（世界坐标），只有 node 且有位移时才有。 */
  dx?: number;
  dy?: number;
}

/** 一次拖完的交付：位置交外层落盘，整份 body 交回状态。 */
export interface DragCommit {
  positions: DiagramPosition[];
  /** 分组框锚点的位移，只有拖分组时非空。 */
  groups?: DiagramPosition[];
  body: DiagramBody;
}

const QUICK_PROMPTS = ["画一张架构分层图", "画登录流程", "把模块依赖画出来"] as const;

export function DiagramCanvas({ diagram, warnings, saveState, saveError, loading, error, fitNonce, versionsSignal, onQuickPrompt, onRename, onRestore, onNodeMove, onSelect, drawer }: {
  diagram: Diagram | null;
  warnings: DiagramWarning[];
  saveState: SaveState;
  saveError: string;
  loading: boolean;
  error: string;
  /** 重新适应内容的信号：图 id 未变但内容变（如恢复版本）时用它。 */
  fitNonce: number;
  /** 弹版本菜单的信号：图取回后才弹。 */
  versionsSignal: number;
  onQuickPrompt?: (text: string) => void;
  onRename: (name: string) => void;
  onRestore: (index: number) => void;
  onNodeMove: (commit: DragCommit) => void;
  onSelect: (node: DiagramNode | null) => void;
  drawer: ReactNode;
}): ReactElement {
  const viewportRef = useRef<HTMLDivElement>(null);
  const versionsAnchor = useRef<HTMLButtonElement>(null);
  const exportAnchor = useRef<HTMLButtonElement>(null);
  const [exportOpen, setExportOpen] = useState(false);
  /** 导出失败要说出来：PNG 依赖浏览器解码 SVG，不是每种环境都能成。 */
  const [exportError, setExportError] = useState("");
  const [versionsShown, setVersionsShown] = useState(false);
  const [renaming, setRenaming] = useState(false);

  const diagramId = diagram?.id ?? null;
  const body = diagram?.body ?? null;
  const bodyRef = useRef<DiagramBody | null>(body);
  bodyRef.current = body;
  /** 空图：视野用默认值。 */
  const blank = !body || (!body.nodes.length && !body.groups.length);

  const viewCache = useRef(new Map<string, View>()).current;
  const [view, setView] = useState<View>(DEFAULT_VIEW);
  const viewRef = useRef<View>(view);
  const applyView = useCallback((next: View): void => {
    viewRef.current = next;
    setView(next);
    if (diagramId) viewCache.set(diagramId, next);
  }, [diagramId, viewCache]);

  const boxesRef = useRef<NodeBoxes>(new Map());
  const [measured, setMeasured] = useState<NodeBoxes>(boxesRef.current);
  /** 尚未量到盒子的节点 id；未量完不能宣布 fit 完成，否则后续 resize 会让视野跳。 */
  const pendingBoxes = useRef<Set<string>>(new Set());

  const measureNow = useCallback((element: HTMLElement): void => {
    const id = element.dataset.nodeId;
    if (!id) return;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    if (!width || !height) return;
    const previous = boxesRef.current.get(id);
    if (previous && previous.w === width && previous.h === height) return;
    boxesRef.current = new Map(boxesRef.current).set(id, { w: width, h: height });
    pendingBoxes.current.delete(id);
    setMeasured(boxesRef.current);
  }, []);

  const observer = useMemo(() => (typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
    for (const entry of entries) measureNow(entry.target as HTMLElement);
  })), [measureNow]);

  useEffect(() => () => { observer?.disconnect(); }, [observer]);

  /** scale 内的 offsetWidth 仍是未缩放的世界尺寸。 */
  const attachNode = useCallback((element: HTMLDivElement | null): void => {
    if (!element) return;
    measureNow(element);
    observer?.observe(element);
  }, [measureNow, observer]);

  /* ---------- fit：一次请求，多处落地（上屏、resize、量完盒子都可能是它落地的那一刻） ---------- */
  const pendingFit = useRef(false);
  const runFit = useCallback((): void => {
    if (!pendingFit.current) return;
    const element = viewportRef.current;
    const current = bodyRef.current;
    if (!element || !current || boundsOf(current, boxesRef.current) === null) return;
    const width = element.clientWidth;
    const height = element.clientHeight;
    if (!width || !height) return; // 宽度 0：交给 ResizeObserver 再跑
    if (current.nodes.some((node) => pendingBoxes.current.has(node.id))) return; // 仍有节点未量到
    const next = fitView(current, boxesRef.current, { w: width, h: height });
    pendingFit.current = false;
    viewRef.current = next;
    setView(next);
    if (diagramId) viewCache.set(diagramId, next);
  }, [diagramId, viewCache]);

  const requestFit = useCallback((): void => {
    pendingFit.current = true;
    window.requestAnimationFrame(runFit);
  }, [runFit]);

  const drag = useRef<DragState | null>(null);
  const [dragging, setDragging] = useState<DragState | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  /** 悬停的节点：聚焦它的入边出边，其余压暗。悬停优先于选中，移开即回到选中态。 */
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [flash, setFlash] = useState<string[]>([]);

  const staleReasons = useMemo(() => {
    const map = new Map<string, string>();
    for (const warning of warnings) map.set(warning.node, warning.reason);
    return map;
  }, [warnings]);

  /** 换图 / 图变空：视野用缓存或默认值，并补一次 fit；同一张图的重渲染不走这里。 */
  useEffect(() => {
    setSelectedId(null);
    onSelect(null);
    setRenaming(false);
    drag.current = null;
    setDragging(null);
    boxesRef.current = new Map();
    setMeasured(boxesRef.current);
    pendingBoxes.current = new Set((bodyRef.current?.nodes ?? []).map((node) => node.id));
    const cached = diagramId ? viewCache.get(diagramId) : undefined;
    if (cached) {
      pendingFit.current = false;
      viewRef.current = cached;
      setView(cached);
    } else {
      viewRef.current = DEFAULT_VIEW;
      setView(DEFAULT_VIEW);
      pendingFit.current = true;
      window.requestAnimationFrame(runFit);
    }
    // 依赖只列 diagramId/blank：其余引用每次渲染都换，列进去会成循环
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diagramId, blank]);

  /** 视口宽度从 0 变有、或尺寸变化：欠着的 fit 在这里落地。 */
  const visibleSize = useRef<Size>({ w: 0, h: 0 });
  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const report = (): void => {
      const next = { w: element.clientWidth, h: element.clientHeight };
      const before = visibleSize.current;
      visibleSize.current = next;
      if (!pendingFit.current) return;
      if (before.w === 0 && next.w === 0) return;
      runFit();
    };
    report();
    if (typeof ResizeObserver === "undefined") return;
    const resizeObserver = new ResizeObserver(report);
    resizeObserver.observe(element);
    return () => resizeObserver.disconnect();
  }, [runFit]);

  /** 盒子量到后补一次 fit（首帧无法测量）。 */
  useLayoutEffect(() => { runFit(); }, [measured, runFit]);

  /* ---------- agent 动过结构：新出现的节点闪一下 ---------- */
  const structure = diagram ? `${diagram.body.nodes.length}/${diagram.body.edges.length}/${diagram.body.groups.length}` : "";
  const previousStructure = useRef<{ key: string; ids: string[] } | null>(null);
  useEffect(() => {
    if (!diagram) { previousStructure.current = null; return; }
    const ids = diagram.body.nodes.map((node) => node.id);
    const previous = previousStructure.current;
    previousStructure.current = { key: structure, ids };
    if (!previous || previous.key === structure) return;
    const known = new Set(previous.ids);
    const arrived = ids.filter((id) => !known.has(id));
    if (!arrived.length) return;
    setFlash(arrived);
    const timer = window.setTimeout(() => setFlash([]), 2400);
    return () => window.clearTimeout(timer);
    // structure 由三个计数派生，即本效应的输入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [diagram?.id, structure]);

  const seenFitNonce = useRef(0);
  useEffect(() => {
    if (fitNonce === seenFitNonce.current) return;
    seenFitNonce.current = fitNonce;
    if (fitNonce > 0) requestFit();
  }, [fitNonce, requestFit]);

  const seenVersionsSignal = useRef(0);
  useEffect(() => {
    if (versionsSignal === seenVersionsSignal.current) return;
    seenVersionsSignal.current = versionsSignal;
    if (versionsSignal > 0) setVersionsShown(true);
  }, [versionsSignal]);

  const zoomBy = (factor: number): void => applyView(zoomAt(viewRef.current, centerAnchor(viewportRef.current), factor));

  /** 滚轮走原生监听：React 的 onWheel 是 passive 注册，preventDefault 无效。 */
  useEffect(() => {
    const element = viewportRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      applyView(zoomAt(viewRef.current, { x: event.clientX - rect.left, y: event.clientY - rect.top }, Math.pow(1.0015, -event.deltaY)));
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [applyView]);

  /* ---------- 平移与拖动（几何自由） ---------- */
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement;
    const nodeElement = target.closest<HTMLElement>("[data-node-id]");
    const groupElement = target.closest<HTMLElement>("[data-group-id]");
    const base = { pointerId: event.pointerId, sx: event.clientX, sy: event.clientY, moved: false };
    const node = nodeElement?.dataset.nodeId ? bodyRef.current?.nodes.find((item) => item.id === nodeElement.dataset.nodeId) : undefined;
    const groupId = !node ? groupElement?.dataset.groupId : undefined;
    const group = groupId ? bodyRef.current?.groups.find((item) => item.id === groupId) : undefined;
    if (node) {
      drag.current = { ...base, kind: "node", ox: node.x, oy: node.y, id: node.id };
    } else if (group) {
      const members = bodyRef.current ? groupMembers(bodyRef.current, group) : [];
      drag.current = {
        ...base, kind: "group", ox: group.x, oy: group.y, id: group.id,
        origins: [{ id: group.id, x: group.x, y: group.y }, ...members.map((item) => ({ id: item.id, x: item.x, y: item.y }))]
      };
    } else {
      drag.current = { ...base, kind: "pan", ox: viewRef.current.x, oy: viewRef.current.y };
    }
    setDragging(drag.current);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    let active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.sx;
    const dy = event.clientY - active.sy;
    if (!active.moved && Math.abs(dx) + Math.abs(dy) > 3) active = { ...active, moved: true };
    if (active.kind === "pan") {
      const next = { ...viewRef.current, x: active.ox + dx, y: active.oy + dy };
      drag.current = active;
      applyView(next);
      setDragging(active);
      return;
    }
    const z = viewRef.current.z || 1;
    const moved: DragState = { ...active, dx: Math.max(0, active.ox + dx / z), dy: Math.max(0, active.oy + dy / z) };
    drag.current = moved;
    setDragging(moved);
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const active = drag.current;
    drag.current = null;
    setDragging(null);
    if (!active || active.pointerId !== event.pointerId) return;
    if (active.kind === "node" && active.id) {
      if (!active.moved || active.dx === undefined || active.dy === undefined) {
        const node = bodyRef.current?.nodes.find((item) => item.id === active.id);
        if (node) {
          setSelectedId(node.id);
          onSelect(node);
        }
        return;
      }
      const current = bodyRef.current;
      if (!current) return;
      const position = { id: active.id, x: Math.round(active.dx), y: Math.round(active.dy) };
      onNodeMove({
        positions: [position],
        body: { ...current, nodes: current.nodes.map((node) => (node.id === position.id ? { ...node, x: position.x, y: position.y } : node)) }
      });
      return;
    }
    if (active.kind === "group" && active.id && active.origins) {
      if (!active.moved || active.dx === undefined || active.dy === undefined) return;
      const ddx = active.dx - active.ox;
      const ddy = active.dy - active.oy;
      const commit = active.origins.map((origin) => ({ id: origin.id, x: Math.round(origin.x + ddx), y: Math.round(origin.y + ddy) }));
      const current = bodyRef.current;
      if (!current) return;
      const groupById = new Map(commit.map((item) => [item.id, item]));
      onNodeMove({
        positions: commit.filter((item) => current.nodes.some((node) => node.id === item.id)),
        groups: commit.filter((item) => current.groups.some((group) => group.id === item.id)),
        body: {
          ...current,
          nodes: current.nodes.map((node) => {
            const moved = groupById.get(node.id);
            return moved ? { ...node, x: moved.x, y: moved.y } : node;
          }),
          groups: current.groups.map((group) => {
            const moved = groupById.get(group.id);
            return moved ? { ...group, x: moved.x, y: moved.y } : group;
          })
        }
      });
      return;
    }
    if (!active.moved && active.kind === "pan") {
      setSelectedId(null);
      onSelect(null);
    }
  };

  const versionItems: MenuItem[] = (diagram?.versions ?? []).map((version, index) => {
    // 版本数组最后一项通常是当前内容，但拖过位置之后就不再相等——按内容比，别按位置猜。
    const current = diagram ? JSON.stringify(version.body) === JSON.stringify(diagram.body) : false;
    return {
      key: version.at ?? String(index),
      label: <><b className="mono">{versionTime(version.at)}</b>{` · ${version.note}`}{current ? "（当前）" : ""}</>,
      title: current ? "就是现在这一版；恢复它不会多记一版" : `恢复到 ${versionTime(version.at)} 这一版（内容变了才存一版，历史不截断）`,
      onSelect: () => onRestore(index)
    };
  });

  if (!diagram) {
    return (
      <div className="map-main">
        <div className="dg-toolbar">
          <span className="dg-name static">{loading ? "图库读取中…" : "未打开图"}</span>
          {error ? <span className="badge badge-danger" title={error}>图库读取失败</span> : null}
        </div>
        <div className="dg-viewport" role="presentation">
          <EmptyCanvas onQuickPrompt={onQuickPrompt} disabled={loading} />
        </div>
      </div>
    );
  }

  const renderedBody = withDragOffsets(body, dragging);
  const world = renderedBody ? worldSizeOf(renderedBody, measured) : { w: 2400, h: 1600 };
  /** 同一对节点之间的多条边、同一水平带上的多条边各自错开；真交叉点单独收集，统一画一层点。 */
  const layout = renderedBody ? edgeGeometry(renderedBody, measured) : { edges: new Map<string, EdgeGeometry>(), marks: [] };
  const clusters = renderedBody ? edgeClusters(renderedBody) : new Map<string, EdgeCluster>();
  const focusId = hoveredId ?? selectedId;

  /* ---------- 导出：JSON / SVG / PNG / Markdown ---------- */
  /** 四种格式共用一个下载口；扩展名决定文件名，MIME 由调用方给。 */
  const download = (blob: Blob, extension: string): void => {
    if (!diagram) return;
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${safeFileName(diagram.name)}.${extension}`;
    link.click();
    URL.revokeObjectURL(url);
  };

  /** 导出的必须是眼睛看到的那一版：拖动中的位置已经在 `renderedBody` 里。 */
  const exportArtifact = () => {
    if (!diagram || !renderedBody) return undefined;
    return bodyToSvg({ name: diagram.name, body: renderedBody, boxes: measured, measure: canvasMeasure() });
  };

  const exportJson = (): void => {
    if (!diagram) return;
    download(new Blob([JSON.stringify(diagram.body, null, 2)], { type: "application/json" }), "json");
  };

  const exportSvg = (): void => {
    const artifact = exportArtifact();
    if (!artifact) return;
    setExportError("");
    download(new Blob([artifact.svg], { type: "image/svg+xml;charset=utf-8" }), "svg");
  };

  const exportPng = (): void => {
    const artifact = exportArtifact();
    if (!artifact) return;
    setExportError("");
    void svgToPng(artifact, 2)
      .then((blob) => download(blob, "png"))
      .catch((error: unknown) => setExportError(`PNG 导出失败：${error instanceof Error ? error.message : "未知原因"}。可以改用 SVG。`));
  };

  const exportMarkdown = (): void => {
    if (!diagram) return;
    setExportError("");
    download(new Blob([bodyToMarkdown({ name: diagram.name, body: diagram.body, boxes: measured })], { type: "text/markdown;charset=utf-8" }), "md");
  };

  const exportMermaid = (): void => {
    if (!diagram) return;
    setExportError("");
    download(new Blob([bodyToMermaid({ name: diagram.name, body: diagram.body, boxes: measured })], { type: "text/plain;charset=utf-8" }), "mmd");
  };

  return (
    <div className="map-main">
      <div className="dg-toolbar">
        {renaming ? (
          <InlineName value={diagram.name} ariaLabel="重命名这张图" onCommit={onRename} onClose={() => setRenaming(false)} />
        ) : (
          <button type="button" className="dg-name" title="点击重命名" onClick={() => setRenaming(true)}>{diagram.name}</button>
        )}
        <span
          className={`badge ${diagram.source === "agent" ? "badge-info" : "badge-neutral"}`}
          title={warnings.length ? `${warnings.length} 个节点的引用已失效` : undefined}
        >{`${diagram.source === "agent" ? "agent 生成" : "我创建"} · ${relativeTime(diagram.updatedAt)}`}</span>
        <SavePill state={saveState} error={saveError} />
        <span className="spacer" />
        <button
          ref={versionsAnchor}
          type="button"
          className="btn btn-ghost btn-sm"
          title="每次结构改动存一版"
          aria-haspopup="menu"
          aria-expanded={versionsShown}
          onClick={() => setVersionsShown((value) => !value)}
        ><Icon name="rotate" size={13} />{`版本历史${diagram.versions.length ? `（${diagram.versions.length}）` : ""}`}</button>
        <div className="dg-zoom" role="group" aria-label="画布缩放">
          <button type="button" className="icon-btn" title="缩小" aria-label="缩小" onClick={() => zoomBy(1 / 1.2)}>－</button>
          <span className="z-val" title={`缩放范围 ${Math.round(ZOOM_MIN * 100)}% 到 ${Math.round(ZOOM_MAX * 100)}%；滚轮以光标为锚`}>{`${Math.round(view.z * 100)}%`}</span>
          <button type="button" className="icon-btn" title="放大" aria-label="放大" onClick={() => zoomBy(1.2)}>＋</button>
          <button type="button" className="icon-btn" title="适应内容" aria-label="适应内容" onClick={requestFit}>⤢</button>
        </div>
        <button
          ref={exportAnchor}
          type="button"
          className="btn btn-ghost btn-sm"
          title="导出这张图（图元数据 / 矢量图 / 位图 / 结构清单）"
          aria-haspopup="menu"
          aria-expanded={exportOpen}
          onClick={() => setExportOpen((value) => !value)}
        >导出 ▾</button>
        {exportOpen ? <PopMenu anchor={exportAnchor.current} items={exportItems({ json: exportJson, svg: exportSvg, png: exportPng, markdown: exportMarkdown, mermaid: exportMermaid })} onClose={() => setExportOpen(false)} ariaLabel="导出格式" /> : null}
        {exportError ? <p className="dg-export-error" role="status">{exportError}</p> : null}
        {versionsShown ? <PopMenu anchor={versionsAnchor.current} items={versionItems.length ? versionItems : [noVersionsItem]} onClose={() => setVersionsShown(false)} ariaLabel="版本历史" /> : null}
      </div>

      <div className="map-stage">
        <div
          ref={viewportRef}
          className={`dg-viewport${dragging ? (dragging.kind === "pan" ? " panning" : " node-dragging") : ""}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        >
          <div className="dg-world" style={{ width: world.w, height: world.h, transform: `translate(${view.x}px, ${view.y}px) scale(${view.z})` }}>
            <svg className="dg-edges" width={world.w} height={world.h} viewBox={`0 0 ${world.w} ${world.h}`} aria-hidden="true">
              <defs>
                {EDGE_ORIGINS.map((origin) => (
                  <marker key={origin} id={`dg-arrow-${origin}`} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path className={`edge-${origin}`} d="M 0 0 L 10 5 L 0 10 z" />
                  </marker>
                ))}
              </defs>
              {renderedBody?.edges.map((edge) => {
                const geometry = layout.edges.get(edge.id);
                if (!geometry) return null;
                const merged = (clusters.get(edge.id)?.members.length ?? 1) - 1;
                return (
                  <g key={edge.id}>
                    <title>{`${ORIGIN_SHORT[edge.origin]}${edge.downgraded ? " · 依据偏弱" : ""}${merged > 0 ? ` · 另有 ${merged} 条同向依据，已合并成一条` : ""}`}</title>
                    <path className={`dg-edge edge-${edge.origin}${focusId ? (edge.from === focusId || edge.to === focusId ? " focused" : " dimmed") : ""}`} d={geometry.d} markerEnd={`url(#dg-arrow-${edge.origin})`} />
                  </g>
                );
              })}
              {layout.marks.map((mark) => (
                <circle key={`${mark.x},${mark.y}`} className="dg-junction" cx={mark.x} cy={mark.y} r={3}>
                  <title>{mark.kind === "merge" ? `${mark.count} 条依赖在此汇入` : "两条线在此交叉，没有连接"}</title>
                </circle>
              ))}
            </svg>

            {renderedBody ? groupRects(renderedBody, measured).map((group) => (
              <div key={group.id} data-group-id={group.id} className="dg-group" style={{ left: group.x, top: group.y, width: group.w, height: group.h }} title={`分组框「${group.label}」：拖动可连同组内节点一起移动`}>
                <span className="dg-group-label">{group.label}</span>
              </div>
            )) : null}

            {renderedBody?.nodes.map((node) => {
              const stale = staleReasons.get(node.id);
              const classes = ["dg-node", node.kind];
              if (selectedId === node.id) classes.push("selected");
              if (flash.includes(node.id)) classes.push("flash");
              if (stale) classes.push("stale");
              const sub = subLineOf(node);
              return (
                <div
                  key={node.id}
                  ref={attachNode}
                  data-node-id={node.id}
                  className={classes.join(" ")}
                  style={{ left: node.x, top: node.y }}
                  title={stale ?? `${node.label}${sub ? ` · ${sub}` : ""}｜点一下看说明与关联文件`}
                  onMouseEnter={() => setHoveredId(node.id)}
                  onMouseLeave={() => setHoveredId((current) => (current === node.id ? null : current))}
                >
                  <div className="dg-label">{node.label}</div>
                  {sub ? <div className="dg-sub">{sub}</div> : null}
                  {node.kind === "note" && node.text ? <div className="dg-note-text">{notePreview(node.text)}</div> : null}
                  {stale ? <div className="dg-stale-mark">引用失效</div> : null}
                </div>
              );
            })}
          </div>

          <div className="dg-overlay">
            {warnings.length ? (
              <p className="dg-warn" title={warnings.map((warning) => `${diagram.body.nodes.find((node) => node.id === warning.node)?.label ?? warning.node}：${warning.reason}`).join("\n")}>
                <Icon name="alert" size={12} />
                <span>{`${warnings.length} 个节点的引用查不到了`}</span>
                <span className="faint">标灰的节点可在对话里让它改指</span>
              </p>
            ) : null}
            <div className="dg-legend" title="边色表示这条关系的依据强弱">
              {EDGE_ORIGINS.map((origin) => (
                <span key={origin}><i className={`dot dot-${origin}`} aria-hidden />{ORIGIN_SHORT[origin]}</span>
              ))}
            </div>
          </div>
        </div>
        {drawer}
      </div>
    </div>
  );
}

const noVersionsItem: MenuItem = { label: "还没有版本", title: "这张图还没有结构改动", disabled: true, onSelect: () => undefined };

const exportItems = (handlers: { json: () => void; svg: () => void; png: () => void; markdown: () => void; mermaid: () => void }): MenuItem[] => [
  { label: "Mermaid", onSelect: handlers.mermaid },
  { label: "SVG", onSelect: handlers.svg },
  { label: "PNG", onSelect: handlers.png },
  { label: "Markdown", onSelect: handlers.markdown },
  { label: "JSON", onSelect: handlers.json }
];

/** 缩放按钮的锚点：画布正中。 */
function centerAnchor(element: HTMLDivElement | null): { x: number; y: number } {
  if (!element) return { x: 0, y: 0 };
  return { x: element.clientWidth / 2, y: element.clientHeight / 2 };
}

/** 拖动位移只活在画布本地，松手才交外层落盘。 */
function withDragOffsets(body: DiagramBody | null, dragging: DragState | null): DiagramBody | null {
  if (!body) return null;
  if (!dragging || dragging.dx === undefined || dragging.dy === undefined) return body;
  const targetX = dragging.dx;
  const targetY = dragging.dy;
  const ddx = targetX - dragging.ox;
  const ddy = targetY - dragging.oy;
  if (dragging.kind === "node" && dragging.id) {
    return { ...body, nodes: body.nodes.map((node) => (node.id === dragging.id ? { ...node, x: targetX, y: targetY } : node)) };
  }
  if (dragging.kind === "group" && dragging.origins) {
    const byId = new Map(dragging.origins.map((item) => [item.id, item]));
    return {
      ...body,
      nodes: body.nodes.map((node) => {
        const origin = byId.get(node.id);
        return origin ? { ...node, x: origin.x + ddx, y: origin.y + ddy } : node;
      }),
      groups: body.groups.map((group) => {
        const origin = byId.get(group.id);
        return origin ? { ...group, x: origin.x + ddx, y: origin.y + ddy } : group;
      })
    };
  }
  return body;
}

/** synced 与 saved 都表示画布与盘上一致，共用 ✓。 */
const SAVE_LABEL: Record<SaveState, string> = {
  synced: "✓ 已保存",
  queued: "位置待存",
  saving: "保存中…",
  saved: "✓ 已保存",
  failed: "保存失败"
};

const SAVE_NOTE: Record<SaveState, string> = {
  synced: "位置已保存，不影响图的版本",
  queued: "稍后自动保存位置",
  saving: "正在保存位置",
  saved: "位置已保存",
  failed: "位置没保存上"
};

function SavePill({ state, error }: { state: SaveState; error: string }): ReactElement {
  const busy = state === "saving" || state === "queued";
  return (
    <span
      className={`dg-save${busy ? " busy" : ""}${state === "failed" ? " failed" : ""}`}
      title={state === "failed" && error ? `${SAVE_NOTE.failed}：${error}` : SAVE_NOTE[state]}
      role="status"
    >{SAVE_LABEL[state]}</span>
  );
}

/** 空画布引导：快捷指令只填入对话栏，发送由用户触发。 */
function EmptyCanvas({ onQuickPrompt, disabled }: { onQuickPrompt?: (text: string) => void; disabled: boolean }): ReactElement {
  return (
    <div className="dg-empty">
      <h2>一张空画布</h2>
      <p>
        <span>描述你想要的图，由 agent 来画。</span>
      </p>
      <div className="dg-quick">
        {QUICK_PROMPTS.map((text) => (
          <button
            key={text}
            type="button"
            className="chip-quick"
            disabled={disabled || !onQuickPrompt}
            title={onQuickPrompt ? "填入对话栏，发送后生效" : "对话栏暂不可用"}
            onClick={() => onQuickPrompt?.(text)}
          >{text}</button>
        ))}
      </div>
    </div>
  );
}
