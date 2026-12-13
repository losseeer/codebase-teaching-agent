import type { DiagramBody, DiagramEdge, DiagramEdgeOrigin, DiagramNode } from "@codebase-tutor/domain";

/** 画布几何与文案口径（纯函数），DiagramCanvas 与 DiagramPage 共用。 */

/** 节点定宽；高度靠量。 */
export const NODE_W = 132;
export const NODE_H = 48;
/** 世界层最小尺寸；内容更靠右/下时自动扩大。 */
export const WORLD_MIN_W = 2400;
export const WORLD_MIN_H = 1600;
export const ZOOM_MIN = 0.35;
export const ZOOM_MAX = 2.5;
const FIT_ZOOM_MAX = 1.2;
const FIT_PAD = 40;

export interface View {
  x: number;
  y: number;
  z: number;
}

export interface Size {
  w: number;
  h: number;
}

/** 节点盒子：世界坐标下的未缩放尺寸（与画布 scale 无关）。 */
export type NodeBoxes = Map<string, Size>;

export const DEFAULT_VIEW: View = { x: 40, y: 20, z: 1 };

export const clamp = (value: number, min: number, max: number): number => Math.min(Math.max(value, min), max);

/** 边级可信度三档的统一措辞（图例与抽屉共用）。 */
export const ORIGIN_SHORT: Record<DiagramEdgeOrigin, string> = {
  static: "依赖图可证明",
  code: "源码正文读过",
  inferred: "模型推断"
};

/** 坏串原样返回，不编一个时间。 */
export function relativeTime(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return iso;
  const minutes = Math.round((Date.now() - at) / 60_000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days} 天前`;
  return versionTime(iso);
}

export function versionTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}`;
}

export function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\s]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || "diagram";
}

/** 节点盒子：量到就用量到的，量不到（首帧）用定宽 + 兜底高。 */
export function boxOf(boxes: NodeBoxes, id: string): Size {
  return boxes.get(id) ?? { w: NODE_W, h: NODE_H };
}

/** 一条边的走线，缺任一端不画。 */
export type Pt = { x: number; y: number };

/** 同带两卡片之间是否真被第三张卡片挡住；挡住了才值得绕行。 */
function blockedOnBand(body: DiagramBody, boxes: NodeBoxes, left: DiagramNode, leftWidth: number, right: DiagramNode, y: number): boolean {
  const fromX = left.x + leftWidth;
  const toX = right.x;
  if (toX <= fromX) return false;
  return body.nodes.some((node) => {
    if (node.id === left.id || node.id === right.id) return false;
    const size = boxOf(boxes, node.id);
    return node.x < toX && node.x + size.w > fromX && y > node.y && y < node.y + size.h;
  });
}

/** 正交折线：主轴决定从哪一侧进出；同带能直连就直连，被挡才绕下方。 */
export function edgePoints(body: DiagramBody, edge: DiagramEdge, boxes: NodeBoxes): Pt[] | null {
  const from = body.nodes.find((node) => node.id === edge.from);
  const to = body.nodes.find((node) => node.id === edge.to);
  if (!from || !to) return null;
  const a = boxOf(boxes, from.id);
  const b = boxOf(boxes, to.id);
  const ax = from.x + a.w / 2;
  const ay = from.y + a.h / 2;
  const bx = to.x + b.w / 2;
  const by = to.y + b.h / 2;
  if (Math.abs(by - ay) >= Math.abs(bx - ax)) {
    const startY = by >= ay ? from.y + a.h : from.y;
    const endY = by >= ay ? to.y : to.y + b.h;
    const midY = startY + (endY - startY) / 2;
    return [{ x: ax, y: startY }, { x: ax, y: midY }, { x: bx, y: midY }, { x: bx, y: endY }];
  }
  // 同一水平带：中间没挡就直连（零拐点），被挡才走两卡片下方的通道。
  if (Math.abs(by - ay) < Math.max(a.h, b.h)) {
    const y = (ay + by) / 2;
    if (bx >= ax) {
      if (!blockedOnBand(body, boxes, from, a.w, to, y)) return [{ x: from.x + a.w, y }, { x: to.x, y }];
    } else if (!blockedOnBand(body, boxes, to, b.w, from, y)) {
      return [{ x: to.x + b.w, y }, { x: from.x, y }];
    }
    const laneY = Math.max(from.y + a.h, to.y + b.h) + 14;
    return [
      { x: ax, y: from.y + a.h },
      { x: ax, y: laneY },
      { x: bx, y: laneY },
      { x: bx, y: to.y + b.h }
    ];
  }
  const startX = bx >= ax ? from.x + a.w : from.x;
  const endX = bx >= ax ? to.x : to.x + b.w;
  const midX = startX + (endX - startX) / 2;
  return [{ x: startX, y: ay }, { x: midX, y: ay }, { x: midX, y: by }, { x: endX, y: by }];
}

/** 依据强度：文件级 import 边 > 读过源码的调用/派发边 > 模型推断。 */
const ORIGIN_RANK: Record<DiagramEdge["origin"], number> = { static: 3, code: 2, inferred: 1 };

export interface EdgeCluster {
  /** 画出来的那一条：同一对节点里依据最强的一条。 */
  rep: DiagramEdge;
  /** 同一对节点的全部边，含反向与被合并掉的：抽屉、导出清单里一条不少。 */
  members: DiagramEdge[];
}

/** 同一对节点（不分方向）只画依据最强的一条。 */
export function edgeClusters(body: DiagramBody): Map<string, EdgeCluster> {
  const groups = new Map<string, DiagramEdge[]>();
  for (const edge of body.edges) {
    const key = [edge.from, edge.to].sort().join("\u0000");
    const list = groups.get(key);
    if (list) list.push(edge);
    else groups.set(key, [edge]);
  }
  const clusters = new Map<string, EdgeCluster>();
  for (const members of groups.values()) {
    const rep = [...members].sort((left, right) => ORIGIN_RANK[right.origin] - ORIGIN_RANK[left.origin] || left.id.localeCompare(right.id))[0]!;
    clusters.set(rep.id, { rep, members });
  }
  return clusters;
}

/** 段内部与其他边垂直段的交点：端点相接（T 形、拐角）不算交叉，那是假交点。 */
function crossingsOn(a: Pt, b: Pt, all: Map<string, Pt[]>, selfId: string): Pt[] {
  const horizontal = Math.abs(a.y - b.y) < 0.5;
  const found: Pt[] = [];
  for (const [id, line] of all) {
    if (id === selfId) continue;
    for (let index = 1; index < line.length; index += 1) {
      const c = line[index - 1]!;
      const d = line[index]!;
      if (horizontal) {
        if (Math.abs(c.x - d.x) >= 0.5) continue;
        const xLo = Math.min(a.x, b.x);
        const xHi = Math.max(a.x, b.x);
        if (a.y <= Math.min(c.y, d.y) || a.y >= Math.max(c.y, d.y) || c.x <= xLo || c.x >= xHi) continue;
        found.push({ x: c.x, y: a.y });
      } else {
        if (Math.abs(c.y - d.y) >= 0.5) continue;
        const yLo = Math.min(a.y, b.y);
        const yHi = Math.max(a.y, b.y);
        if (a.x <= Math.min(c.x, d.x) || a.x >= Math.max(c.x, d.x) || c.y <= yLo || c.y >= yHi) continue;
        found.push({ x: a.x, y: c.y });
      }
    }
  }
  return found;
}

/** 折线 → path；少于两个点不画。 */
function pathOf(points: Pt[]): string {
  return points.map((point, index) => `${index ? "L" : "M"}${point.x} ${point.y}`).join(" ");
}

export interface EdgeGeometry {
  points: Pt[];
  /** 可直接写进 `<path d>`：正交折线，交叉处不做任何修饰。 */
  d: string;
}

export interface EdgeMark {
  x: number;
  y: number;
  /** `cross` = 两条线穿过，`merge` = 多条依赖在同一处汇入。 */
  kind: "cross" | "merge";
  /** 汇合点上有几条依赖；交叉点恒为 2。 */
  count: number;
}

export interface EdgeLayout {
  edges: Map<string, EdgeGeometry>;
  /** 标记点：真交叉点与汇合点，已按坐标去重。 */
  marks: EdgeMark[];
}

/** 相差这么点的竖直/水平段视为同一条通道，吸附到一起。3px 的错位读者只会看成一束线。 */
const SNAP_PX = 5;

/** 同通道吸附：竖直段的 x、水平段的 y 各自聚类取均值，差几像素的平行线合成一条。 */
/** 同一通道上的平行边错开多少像素。列间隙 32，留出两侧余量。 */
const LANE_STEP = 10;

/**
  给同一通道上的多条边分配车道。

  正交路由的中转线只有「两列之间的中缝」这几个取值，跨同两列的边 midX 完全相同，
  于是全部压成一条线——实测 32 节点 / 35 边的图里，单条竖直通道最多压了 7 条边。
  这里把每条边最长的中段当作它的通道段，同通道按 id 排序后左右错开，
  只动通道段两端（相邻段与它们共点，会跟着平移），端点仍接在卡片边上。
*/
function assignLanes(polylines: Map<string, Pt[]>): Map<string, Pt[]> {
  interface Lane { id: string; axis: "x" | "y"; coord: number; head: number; tail: number }
  const lanes: Lane[] = [];
  for (const [id, points] of polylines) {
    // 取最长的一段作为通道：2 点直连时它就是整条边
    let best = { index: 0, length: -1 };
    for (let index = 0; index + 1 < points.length; index += 1) {
      const a = points[index]!;
      const b = points[index + 1]!;
      const length = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
      if (length > best.length) best = { index, length };
    }
    const a = points[best.index]!;
    const b = points[best.index + 1]!;
    const vertical = Math.abs(a.x - b.x) < 0.5;
    lanes.push({ id, axis: vertical ? "x" : "y", coord: vertical ? a.x : a.y, head: best.index, tail: best.index + 1 });
  }

  const buckets = new Map<string, Lane[]>();
  for (const lane of lanes) buckets.set(`${lane.axis}:${Math.round(lane.coord)}`, [...(buckets.get(`${lane.axis}:${Math.round(lane.coord)}`) ?? []), lane]);

  const result = new Map<string, Pt[]>();
  for (const [id, points] of polylines) result.set(id, points.map((point) => ({ ...point })));

  for (const group of buckets.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => a.id.localeCompare(b.id));
    sorted.forEach((lane, index) => {
      const delta = (index - (sorted.length - 1) / 2) * LANE_STEP;
      if (!delta) return;
      const points = result.get(lane.id)!;
      for (const position of [lane.head, lane.tail]) {
        if (lane.axis === "x") points[position]!.x += delta;
        else points[position]!.y += delta;
      }
    });
  }
  return result;
}

function snapChannels(polylines: Map<string, Pt[]>): Map<string, Pt[]> {
  const xs: number[] = [];
  const ys: number[] = [];
  for (const points of polylines.values()) {
    for (let index = 1; index < points.length; index += 1) {
      const a = points[index - 1]!;
      const b = points[index]!;
      if (Math.abs(a.x - b.x) < 0.5) xs.push(a.x);
      else if (Math.abs(a.y - b.y) < 0.5) ys.push(a.y);
    }
  }
  const centersOf = (values: number[]): Map<number, number> => {
    const centers = new Map<number, number>();
    let anchor: number | undefined;
    for (const value of [...new Set(values)].sort((left, right) => left - right)) {
      if (anchor === undefined || value - anchor > SNAP_PX) anchor = value;
      centers.set(value, anchor);
    }
    return centers;
  };
  const xCenters = centersOf(xs);
  const yCenters = centersOf(ys);
  const snapped = new Map<string, Pt[]>();
  for (const [id, points] of polylines) {
    const next = points.map((point) => ({ ...point }));
    for (let index = 1; index < points.length; index += 1) {
      const a = points[index - 1]!;
      const b = points[index]!;
      // 收集阶段保证每个出现过的 x/y 都有中心值，取不到就是不竖直也不水平（不会发生）。
      if (Math.abs(a.x - b.x) < 0.5) {
        next[index - 1]!.x = xCenters.get(a.x)!;
        next[index]!.x = xCenters.get(a.x)!;
      } else if (Math.abs(a.y - b.y) < 0.5) {
        next[index - 1]!.y = yCenters.get(a.y)!;
        next[index]!.y = yCenters.get(a.y)!;
      }
    }
    snapped.set(id, next);
  }
  return snapped;
}

/** 一次算齐所有边：可画的 path 与标记点。画布与导出共用这一份。 */
export function edgeGeometry(body: DiagramBody, boxes: NodeBoxes): EdgeLayout {
  const clusters = edgeClusters(body);
  const drawn: DiagramBody = { ...body, edges: [...clusters.values()].map((cluster) => cluster.rep) };
  const raw = new Map<string, Pt[]>();
  for (const edge of drawn.edges) {
    const points = edgePoints(drawn, edge, boxes);
    if (points) raw.set(edge.id, points);
  }
  const polylines = snapChannels(assignLanes(raw));
  const edges = new Map<string, EdgeGeometry>();
  const marks = new Map<string, EdgeMark>();
  const mark = (point: Pt, kind: EdgeMark["kind"], count: number): void => {
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    const key = `${x},${y}`;
    const current = marks.get(key);
    // 汇合优先：同一个点上既交叉又汇聚时，说「多条汇入」更接近读者的判断需求。
    if (current && (current.kind === "merge" || kind === "cross")) return;
    marks.set(key, { x, y, kind, count });
  };
  for (const [id, points] of polylines) {
    edges.set(id, { points, d: pathOf(points) });
    for (let index = 1; index < points.length; index += 1) {
      for (const point of crossingsOn(points[index - 1]!, points[index]!, polylines, id)) mark(point, "cross", 2);
    }
  }
  // 多条入边共用同一个端点时标一个点：那是汇合，不是一根线走到头。
  const arrivals = new Map<string, { point: Pt; count: number }>();
  for (const points of polylines.values()) {
    const last = points.at(-1)!;
    const key = `${Math.round(last.x)},${Math.round(last.y)}`;
    const current = arrivals.get(key);
    if (current) current.count += 1;
    else arrivals.set(key, { point: last, count: 1 });
  }
  for (const { point, count } of arrivals.values()) if (count > 1) mark(point, "merge", count);
  return { edges, marks: [...marks.values()] };
}

/** 卡片与分组框之间的呼吸位；顶上多留一行放标签。 */
const GROUP_PAD = 16;
const GROUP_TITLE = 24;

/** 成员判据：显式 group 归属或坐标落在框内；渲染与拖动必须共用，否则框会甩掉成员。 */
export function groupMembers(body: DiagramBody, group: DiagramBody["groups"][number]): DiagramNode[] {
  return body.nodes.filter((node) => node.group === group.id || (node.x >= group.x && node.y >= group.y && node.x < group.x + group.w && node.y < group.y + group.h));
}

/** 分组框按成员的实际包围盒画；存进去的 w/h 只用于判归属，不决定大小。 */
export function groupRects(body: DiagramBody, boxes: NodeBoxes): { id: string; label: string; x: number; y: number; w: number; h: number }[] {
  return body.groups.map((group) => {
    const members = groupMembers(body, group);
    if (!members.length) return { id: group.id, label: group.label, x: group.x, y: group.y, w: group.w, h: group.h };
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const node of members) {
      const size = boxOf(boxes, node.id);
      minX = Math.min(minX, node.x);
      minY = Math.min(minY, node.y);
      maxX = Math.max(maxX, node.x + size.w);
      maxY = Math.max(maxY, node.y + size.h);
    }
    return { id: group.id, label: group.label, x: minX - GROUP_PAD, y: minY - GROUP_TITLE, w: maxX - minX + GROUP_PAD * 2, h: maxY - minY + GROUP_TITLE + GROUP_PAD };
  });
}

/** 内容包围盒（含分组框），空图返回 null；节点按量到的尺寸算右下角。 */
export function boundsOf(body: DiagramBody, boxes: NodeBoxes): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (!body.nodes.length && !body.groups.length) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  // 分组框按画出来的那块算（不是存进去的 w/h），否则导出的画布会比内容大一圈。
  for (const group of groupRects(body, boxes)) {
    minX = Math.min(minX, group.x);
    minY = Math.min(minY, group.y);
    maxX = Math.max(maxX, group.x + group.w);
    maxY = Math.max(maxY, group.y + group.h);
  }
  for (const node of body.nodes) {
    const box = boxOf(boxes, node.id);
    minX = Math.min(minX, node.x);
    minY = Math.min(minY, node.y);
    maxX = Math.max(maxX, node.x + box.w);
    maxY = Math.max(maxY, node.y + box.h);
  }
  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) return null;
  return { minX, minY, maxX, maxY };
}

/** 世界层尺寸：铺满最小值，再按内容往右、往下长，网格与边坐标系才不会把远处的节点裁掉。 */
export function worldSizeOf(body: DiagramBody, boxes: NodeBoxes): { w: number; h: number } {
  const bounds = boundsOf(body, boxes);
  if (!bounds) return { w: WORLD_MIN_W, h: WORLD_MIN_H };
  const pad = 240;
  return {
    w: Math.max(WORLD_MIN_W, Math.ceil(bounds.maxX) + pad),
    h: Math.max(WORLD_MIN_H, Math.ceil(bounds.maxY) + pad)
  };
}

/** 把内容居中放进视口；缩放夹在 [ZOOM_MIN, FIT_ZOOM_MAX]，小图不撑满、大图能看全。 */
export function fitView(body: DiagramBody, boxes: NodeBoxes, viewport: Size): View {
  const bounds = boundsOf(body, boxes);
  if (!bounds || viewport.w <= 0 || viewport.h <= 0) return DEFAULT_VIEW;
  const width = bounds.maxX - bounds.minX + FIT_PAD * 2;
  const height = bounds.maxY - bounds.minY + FIT_PAD * 2;
  const z = clamp(Math.min(viewport.w / width, viewport.h / height), ZOOM_MIN, FIT_ZOOM_MAX);
  return { z, x: (viewport.w - width * z) / 2 - (bounds.minX - FIT_PAD) * z, y: (viewport.h - height * z) / 2 - (bounds.minY - FIT_PAD) * z };
}

/** 以视口内某点为锚缩放（滚轮与 ＋/－ 共用）：那一点下方的世界坐标在缩放前后不动。 */
export function zoomAt(view: View, anchor: { x: number; y: number }, factor: number): View {
  const z = clamp(view.z * factor, ZOOM_MIN, ZOOM_MAX);
  if (z === view.z) return view;
  return { z, x: anchor.x - (anchor.x - view.x) * (z / view.z), y: anchor.y - (anchor.y - view.y) * (z / view.z) };
}

/** 便签正文在画布上露多少字：超出交给抽屉。 */
export const NOTE_TEXT_PREVIEW = 42;

export function notePreview(text: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > NOTE_TEXT_PREVIEW ? `${oneLine.slice(0, NOTE_TEXT_PREVIEW)}…` : oneLine;
}

/** 节点 sub 缺失时的显示口径：便签优先回落到它的 ref，其次才是「便签」；模块节点不补字。 */
export function subLineOf(node: DiagramNode): string {
  if (node.kind === "note") return node.sub ?? node.ref ?? "便签";
  return node.sub ?? "";
}
