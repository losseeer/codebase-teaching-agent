import type {
  Diagram,
  DiagramBody,
  DiagramEdit,
  DiagramEditRequest,
  DiagramEdge,
  DiagramGroup,
  DiagramNode,
  JournalEventType,
  RepositoryAnalysis,
  RepositoryIndex,
  SymbolInfo
} from "@codebase-tutor/domain";
import { DIAGRAM_EDGE_LIMIT, DIAGRAM_NAME_LIMIT, DIAGRAM_NODE_LIMIT, buildDiagram, diagramId, normalizeDiagramName, versionStamp } from "@codebase-tutor/domain";
import { id } from "@codebase-tutor/platform";
import type { DiagramStore } from "../application/port/diagram-store.js";
import type { LlmTool } from "../application/port/llm-provider.js";
import type { ToolDefinition } from "../source/tools/types.js";
import type { FactsPairChecker } from "./facts-verify.js";
import { layoutIfUnplaced, layoutLayered } from "./auto-layout.js";

/** 画布结构的唯一写入口；`module` 节点的 `ref` 由索引与依赖图核对，核不上整次拒写；边的 `origin` 只降不升，每次结构改动存一版。 */

export interface DiagramWriteOutcome {
  ok: boolean;
  text: string;
  diagram?: Diagram;
}

export interface DiagramWriteContext {
  store: DiagramStore;
  repositoryId: string;
  index: RepositoryIndex;
  analysis: RepositoryAnalysis;
  journal: { append: (type: JournalEventType, payload: Record<string, string | number | boolean | null>) => void };
  onApplied?: (event: { repositoryId: string; diagramId: string; action: string }) => void;
  /** 产物层结构表（类型关系与运行时绑定）；缺省时只按依赖图核边。 */
  facts?: FactsPairChecker;
  /** 画布上正打开的那张：draw 省略 diagram 时落到它。 */
  openDiagramId?: string;
}

const ORIGIN_RANK: Record<DiagramEdge["origin"], number> = { inferred: 0, code: 1, static: 2 };

interface RefIndex {
  files: Set<string>;
  symbols: SymbolInfo[];
}

function refIndexOf(index: RepositoryIndex, analysis: RepositoryAnalysis): RefIndex {
  return { files: new Set(index.files.map((file) => file.path)), symbols: analysis.graph.symbols };
}

function normalizeRefPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.?\//, "").replace(/\/+$/, "");
}

/** 解析 ref，返回它关联的文件；group 引用不展开。 */
function resolveRef(ref: string, index: RefIndex): { files: string[] } | { error: string } {
  const value = ref.trim();
  if (!value) return { error: "ref 是空的" };
  if (value.startsWith("module:") || value.startsWith("arch:")) {
    return { error: `${value.slice(0, 80)} 不是可用的 ref；改用 file:/dir:/symbol:/group:` };
  }
  if (value.startsWith("group:")) return { files: [] };
  if (value.startsWith("file:")) {
    const path = normalizeRefPath(value.slice("file:".length));
    return index.files.has(path) ? { files: [path] } : { error: `文件 ${path.slice(0, 80)} 不在本仓库索引里` };
  }
  if (value.startsWith("dir:")) {
    const path = normalizeRefPath(value.slice("dir:".length));
    const prefix = path && path !== "." ? `${path}/` : "";
    const files = [...index.files].filter((file) => (prefix ? file.startsWith(prefix) : true));
    return files.length ? { files } : { error: `目录 ${path.slice(0, 80)} 下没有已索引的文件` };
  }
  if (value.startsWith("symbol:")) {
    const body = value.slice("symbol:".length);
    const hash = body.lastIndexOf("#");
    if (hash <= 0) return { error: "symbol 引用要写成 symbol:<仓库内路径>#<符号名>" };
    const path = normalizeRefPath(body.slice(0, hash));
    const name = body.slice(hash + 1).trim();
    const found = index.symbols.some((symbol) => symbol.path === path && symbol.name === name);
    return found ? { files: [path] } : { error: `符号 ${path.slice(0, 60)}#${name.slice(0, 40)} 不在依赖图里` };
  }
  const path = normalizeRefPath(value);
  return index.files.has(path) ? { files: [path] } : { error: `${value.slice(0, 80)} 既不是 file:/dir:/symbol:/group:，也不在本仓库索引里` };
}

/** 节点覆盖哪些文件：显式 `files` 优先，其次按 ref 解析。 */
function filesOfNode(node: DiagramNode, index: RefIndex): string[] {
  if (node.kind !== "module") return [];
  if (node.files?.length) return node.files.filter((path) => index.files.has(path));
  if (!node.ref) return [];
  const resolved = resolveRef(node.ref, index);
  return "files" in resolved ? resolved.files : [];
}

/** 这一对文件之间结构表能核到哪一档，含依据。 */
function verifyPair(fromFiles: string[], toFiles: string[], analysis: RepositoryAnalysis): { origin: "static" | "code"; detail: string } | undefined {
  const imports = analysis.graph.imports ?? {};
  const from = new Set(fromFiles);
  const to = new Set(toFiles);
  for (const path of fromFiles) for (const target of imports[path] ?? []) if (to.has(target)) return { origin: "static", detail: `${path} → ${target}` };
  for (const edge of analysis.graph.calls ?? []) if (from.has(edge.callerPath) && to.has(edge.calleePath)) return { origin: "code", detail: `${edge.callerPath}:${edge.line} 调 ${edge.calleePath}` };
  for (const edge of analysis.graph.dispatch ?? []) if (from.has(edge.subtypePath) && to.has(edge.supertypePath)) return { origin: "code", detail: `${edge.subtypePath}:${edge.line} ${edge.kind} ${edge.supertypePath}` };
  return undefined;
}

function reverseImport(fromFiles: string[], toFiles: string[], analysis: RepositoryAnalysis): string | undefined {
  const imports = analysis.graph.imports ?? {};
  const from = new Set(fromFiles);
  for (const path of toFiles) for (const target of imports[path] ?? []) if (from.has(target)) return `${path} → ${target}`;
  return undefined;
}

/** 按核出的档位改模型报的边，只降不升；便签参与的边一律 `inferred`。 */
function settleEdge(edge: DiagramEdge, nodesById: Map<string, DiagramNode>, index: RefIndex, context: DiagramWriteContext): { edge: DiagramEdge; downgraded: boolean } {
  const { analysis } = context;
  const from = nodesById.get(edge.from);
  const to = nodesById.get(edge.to);
  const fromFiles = from ? filesOfNode(from, index) : [];
  const toFiles = to ? filesOfNode(to, index) : [];
  const claim = ORIGIN_RANK[edge.origin] ?? 0;
  if (!fromFiles.length || !toFiles.length) {
    const reason = "有一端不是模块节点（便签，或引用已经不在树上的格），没有可比对的结构表";
    return { edge: { ...edge, origin: "inferred", evidence: edge.evidence ?? reason, ...(edge.origin === "inferred" ? {} : { downgraded: `模型报的是 ${edge.origin}，${reason}` }) }, downgraded: edge.origin !== "inferred" };
  }
  const graph = verifyPair(fromFiles, toFiles, analysis);
  const fact = context.facts?.(fromFiles, toFiles);
  const verified = graph && fact ? (ORIGIN_RANK[graph.origin] >= ORIGIN_RANK[fact.origin] ? graph : fact) : graph ?? fact;
  const rank = verified ? ORIGIN_RANK[verified.origin] : 0;
  if (rank >= claim) {
    return { edge: { ...edge, evidence: verified?.detail ?? edge.evidence }, downgraded: false };
  }
  const reason = verified ? `只核得到 ${verified.origin}（${verified.detail}）` : `import、调用、类型派发与产物里的类型关系、运行时绑定都核不到这一对${reverseImport(fromFiles, toFiles, analysis) ? `，只有反向那条（${reverseImport(fromFiles, toFiles, analysis)}）` : ""}`;
  return { edge: { ...edge, origin: verified ? verified.origin : "inferred", evidence: verified?.detail ?? edge.evidence ?? reason, downgraded: `模型报的是 ${edge.origin}，${reason}` }, downgraded: true };
}

const clampCoord = (value: number): number => (Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0);
const clampText = (value: string | undefined, limit: number): string | undefined => (value === undefined ? undefined : value.trim().slice(0, limit));

/** 名字末尾的括号计数。 */
const TRAILING_COUNT = /[（(]\s*\d+\s*[)）]\s*$/;

/** 整张图的结构校验；返回字符串表示拒写原因。 */
function settleBody(body: DiagramBody, index: RefIndex, context: DiagramWriteContext): { body: DiagramBody; downgraded: number } | string {
  const { analysis } = context;
  if (body.nodes.length > DIAGRAM_NODE_LIMIT) return `这张图有 ${body.nodes.length} 个节点，超过 ${DIAGRAM_NODE_LIMIT} 个：画布不是用来装下整个仓库的，拆成几张图（图库就是为这个存在的）`;
  if (body.edges.length > DIAGRAM_EDGE_LIMIT) return `边超过 ${DIAGRAM_EDGE_LIMIT} 条：这张图已经读不出东西了，只画主要关系`;
  const seen = new Set<string>();
  const labels = new Set<string>();
  const nodes: DiagramNode[] = [];
  for (const node of body.nodes) {
    const label = clampText(node.label, 60) ?? "";
    if (!node.id || !label) return "每个节点都要有 id 和一个说得出口的名字";
    if (seen.has(node.id)) return `节点 id 重复：${node.id}`;
    seen.add(node.id);
    if (TRAILING_COUNT.test(label)) return `节点名「${label}」含文件数量：数量写入 sub，名字只写职责。读者需要的是定位，不是计数`;
    if (labels.has(label)) return `节点名字重复：「${label}」在这张图上出现两次，读者与引擎都分不清点的是哪一个`;
    labels.add(label);
    let files: string[] | undefined;
    if (node.kind === "module") {
      if (!node.ref) return `节点「${label}」没写 ref：模块节点必须指到 file:/dir:/symbol:/group: 之一`;
      if (!node.ref.startsWith("group:")) {
        const resolved = resolveRef(node.ref, index);
        if ("error" in resolved) return `「${label}」指的 ${node.ref.slice(0, DIAGRAM_NAME_LIMIT)} 核不上：${resolved.error}`;
      }
      const explicit = node.files?.map(normalizeRefPath).filter((path) => index.files.has(path)) ?? [];
      if (node.ref.startsWith("group:") && !explicit.length) return `「${label}」是 group 节点，必须给 files 清单（至少一个已索引文件）`;
      if (node.files?.length && !explicit.length) return `「${label}」给的 files 一个都不在本仓库索引里`;
      if (explicit.length) files = explicit;
    } else if (node.kind === "note") {
      // 便签也可以指到实现：流程图里的动作节点常常就是一个函数，点开能跳过去
      if (node.ref) {
        if (node.ref.startsWith("group:")) return `「${label}」是便签，ref 只能指 file:/dir:/symbol:`;
        const resolved = resolveRef(node.ref, index);
        if ("error" in resolved) return `「${label}」指的 ${node.ref.slice(0, DIAGRAM_NAME_LIMIT)} 核不上：${resolved.error}`;
      }
    } else {
      return `节点类型只有 module 与 note 两种，收到「${String(node.kind)}」`;
    }
    const sub = clampText(node.sub, 20);
    nodes.push({
      ...node,
      label,
      x: clampCoord(node.x),
      y: clampCoord(node.y),
      ...(sub ? { sub } : {}),
      ...(node.group && body.groups.some((group) => group.id === node.group) ? { group: node.group } : { group: undefined }),
      ...(node.kind === "note"
        ? { ...(node.ref ? { ref: node.ref } : { ref: undefined }), files: undefined, text: clampText(node.text, 500) ?? "" }
        : { files, text: undefined })
    });
  }
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const edgeIds = new Set<string>();
  const edges: DiagramEdge[] = [];
  let downgraded = 0;
  for (const edge of body.edges) {
    if (!edge.id) return "每条边都要有 id：版本历史与「删掉那条边」都靠它";
    if (!nodesById.has(edge.from) || !nodesById.has(edge.to)) return `边 ${edge.id} 的一端不在图上（${edge.from} → ${edge.to}）：先加节点，再加边`;
    if (edge.from === edge.to) return `边 ${edge.id} 指向自己：自环在这张图上读不出意思`;
    if (edgeIds.has(edge.id)) return `边 id 重复：${edge.id}`;
    edgeIds.add(edge.id);
    if (!(edge.origin in ORIGIN_RANK)) return `边的可信度只有 static / code / inferred 三档，收到「${String(edge.origin)}」`;
    const settled = settleEdge({ ...edge, label: clampText(edge.label, 30) }, nodesById, index, context);
    if (settled.downgraded) downgraded += 1;
    edges.push(settled.edge);
  }
  const groups = body.groups.filter((group) => group.id && clampText(group.label, 40));
  if (groups.length !== body.groups.length) return "分组框要同时有 id 和名字";
  return { body: { groups: groups.map((group) => ({ ...group, label: clampText(group.label, 40)!, x: clampCoord(group.x), y: clampCoord(group.y), w: Math.max(40, Math.round(group.w)), h: Math.max(40, Math.round(group.h)) })), nodes, edges }, downgraded };
}

/** 按 id 或唯一名字定位目标图；未指名且只有一张时用那张。 */
function resolveTarget(context: DiagramWriteContext, requested: string | undefined): { diagram: Diagram } | { error: string } {
  const wanted = (requested ?? "").trim();
  const all = context.store.list();
  if (!wanted) {
    if (!all.length) return { error: "这个仓库还没有图：先画一张（draw），或在左侧图库点「+」建一张空白图" };
    if (all.length === 1) return { diagram: context.store.read(all[0]!.id)! };
    return { error: `画布上没有明确打开的图，而这个仓库有 ${all.length} 张：${all.map((item) => item.name).join(" / ")}。说清要改哪一张` };
  }
  const byId = context.store.read(wanted);
  if (byId) return { diagram: byId };
  const named = all.filter((item) => item.name === wanted);
  if (named.length === 1) return { diagram: context.store.read(named[0]!.id)! };
  if (named.length > 1) return { error: `有 ${named.length} 张图都叫「${wanted}」，先给它换个名字再改` };
  return { error: `没有「${wanted.slice(0, DIAGRAM_NAME_LIMIT)}」这张图。现在是：${all.map((item) => item.name).join(" / ") || "（一张都没有）"}` };
}

const refuse = (reason: string): DiagramWriteOutcome => ({ ok: false, text: `没改：${reason}。结构改动只有 draw / add_node / remove_node / add_edge / remove_edge / add_group / remove_group / relabel / move 这九种，每一格都要指得着图上的东西。` });

const downgradeNote = (count: number): string => (count ? `其中 ${count} 条边核不到依据、已降档（边上写着为什么）。` : "");

function versionNoteOf(edit: Exclude<DiagramEdit, { action: "draw" }>, nameOf: (id: string) => string): string {
  switch (edit.action) {
    case "add_node": return `加 ${edit.node.label}`;
    case "remove_node": return `删除 ${nameOf(edit.target)}`;
    case "add_edge": return `连线 ${nameOf(edit.edge.from)} → ${nameOf(edit.edge.to)}`;
    case "remove_edge": return `删边 ${edit.target}`;
    case "add_group": return `分组 ${edit.group.label}`;
    case "remove_group": return `删分组 ${nameOf(edit.target)}`;
    case "relabel": return `改名 ${nameOf(edit.target)}`;
    case "move": return `挪动 ${nameOf(edit.target)}`;
  }
}

function editTargetId(edit: DiagramEdit): string {
  if ("target" in edit) return edit.target;
  if ("node" in edit) return edit.node.id;
  if ("edge" in edit) return edit.edge.id;
  if ("group" in edit) return edit.group.id;
  return "";
}

const ACTION_LABEL: Record<Exclude<DiagramEdit["action"], "draw">, string> = {
  add_node: "加了节点", remove_node: "删了节点", add_edge: "连了边", remove_edge: "删了边",
  add_group: "加了分组", remove_group: "删了分组", relabel: "改了名", move: "挪了位置"
};

/** 落一次结构改动；`via` 记在审计里表示谁改的。 */
export function applyDiagramEdit(context: DiagramWriteContext, request: DiagramEditRequest, via: "agent" | "user" = "agent"): DiagramWriteOutcome {
  const edit = request.edit;
  const index = refIndexOf(context.index, context.analysis);

  if (edit.action === "draw") {
    const settled = settleBody(edit.body, index, context);
    if (typeof settled === "string") return refuse(settled);
    const wanted = (request.diagram ?? "").trim();
    // 整张重画一律按流向分层重排：同层并排会让所有同层边压在同一条水平线上
    const layered = layoutLayered(settled.body);
    const unplaced = layered.applied ? undefined : layoutIfUnplaced(settled.body);
    const laid = layered.applied
      ? { body: layered.body, note: "（已按流向分层排版）" }
      : { body: unplaced!.body, note: unplaced!.applied ? "（节点坐标缺失，已按分组自动排版）" : "" };
    const laidNote = laid.note;
    // 省略 diagram 的 draw 落到画布上正打开的那张；想另起一张要显式传 "new"。
    const fallback = !wanted && request.diagram === undefined ? context.openDiagramId : undefined;
    const createNew = wanted === "new" || (!wanted && !fallback);
    if (createNew) {
      const diagram = buildDiagram(context.repositoryId, { id: diagramId(id()), name: context.store.uniqueName(normalizeDiagramName(edit.name)), source: via === "agent" ? "agent" : "me", body: laid.body });
      const saved = context.store.insert(diagram);
      context.journal.append("diagram_created", { diagram: saved.id, name: saved.name, source: saved.source, nodes: saved.body.nodes.length, edges: saved.body.edges.length, downgraded: settled.downgraded, via });
      context.onApplied?.({ repositoryId: context.repositoryId, diagramId: saved.id, action: "draw" });
      return { ok: true, text: `画好了「${saved.name}」：${saved.body.nodes.length} 个节点、${saved.body.edges.length} 条边，已存进图库并留了第一版${laidNote}。${downgradeNote(settled.downgraded)}`, diagram: saved };
    }
    const target = resolveTarget(context, wanted || fallback || "");
    if ("error" in target) return refuse(target.error);
    const saved = context.store.applyStructure(target.diagram, laid.body, via === "agent" ? "agent 重画" : "重画");
    context.journal.append("diagram_edited", {
      diagram: saved.id, action: "draw", target: "",
      nodes: saved.body.nodes.length, edges: saved.body.edges.length,
      dropped_nodes: Math.max(0, target.diagram.body.nodes.length - saved.body.nodes.length),
      downgraded: settled.downgraded, via
    });
    context.onApplied?.({ repositoryId: context.repositoryId, diagramId: saved.id, action: "draw" });
    return { ok: true, text: `重画了「${saved.name}」：现在 ${saved.body.nodes.length} 个节点、${saved.body.edges.length} 条边，上一版在版本历史里${laidNote}。${downgradeNote(settled.downgraded)}`, diagram: saved };
  }

  const target = resolveTarget(context, request.diagram);
  if ("error" in target) return refuse(target.error);
  const diagram = target.diagram;
  const body: DiagramBody = { groups: [...diagram.body.groups], nodes: [...diagram.body.nodes], edges: [...diagram.body.edges] };
  const labelIn = (items: { id: string; label: string }[], value: string): string | undefined => items.find((item) => item.id === value)?.label;
  const nameOf = (id: string): string => labelIn(body.nodes, id) ?? labelIn(body.groups, id) ?? labelIn(diagram.body.nodes, id) ?? labelIn(diagram.body.groups, id) ?? id;
  const settledBefore = body.nodes.length;

  if (edit.action === "add_node") {
    if (body.nodes.some((node) => node.id === edit.node.id)) return refuse(`图上已经有 ${edit.node.id} 这个节点`);
    body.nodes.push({ ...edit.node, label: clampText(edit.node.label, 60) ?? "" });
  } else if (edit.action === "remove_node") {
    const node = body.nodes.find((item) => item.id === edit.target);
    if (!node) return refuse(`图上没有 ${edit.target} 这个节点`);
    const edges = body.edges.length;
    body.nodes = body.nodes.filter((item) => item.id !== edit.target);
    body.edges = body.edges.filter((edge) => edge.from !== edit.target && edge.to !== edit.target);
    return finish(edit, `已删除「${node.label}」，连带去掉 ${edges - body.edges.length} 条边，恢复点在版本历史里。`);
  } else if (edit.action === "add_edge") {
    if (body.edges.some((edge) => edge.id === edit.edge.id)) return refuse(`图上已经有 ${edit.edge.id} 这条边`);
    body.edges.push(edit.edge);
  } else if (edit.action === "remove_edge") {
    if (!body.edges.some((edge) => edge.id === edit.target)) return refuse(`图上没有 ${edit.target} 这条边`);
    body.edges = body.edges.filter((edge) => edge.id !== edit.target);
  } else if (edit.action === "add_group") {
    if (body.groups.some((group) => group.id === edit.group.id)) return refuse(`图上已经有 ${edit.group.id} 这个分组`);
    body.groups.push(edit.group);
  } else if (edit.action === "remove_group") {
    if (!body.groups.some((group) => group.id === edit.target)) return refuse(`图上没有 ${edit.target} 这个分组`);
    body.groups = body.groups.filter((group) => group.id !== edit.target);
    body.nodes = body.nodes.map((node) => (node.group === edit.target ? { ...node, group: undefined } : node));
  } else if (edit.action === "relabel") {
    const label = clampText(edit.label, 60);
    const sub = clampText(edit.sub, 20);
    const text = clampText(edit.text, 500);
    if (body.nodes.some((node) => node.id === edit.target)) body.nodes = body.nodes.map((node) => (node.id === edit.target ? { ...node, ...(label ? { label } : {}), ...(sub !== undefined ? { sub } : {}), ...(text !== undefined ? { text } : {}) } : node));
    else if (body.groups.some((group) => group.id === edit.target)) body.groups = body.groups.map((group) => (group.id === edit.target ? { ...group, ...(label ? { label } : {}) } : group));
    else return refuse(`图上没有 ${edit.target} 这个节点或分组`);
  } else if (edit.action === "move") {
    const node = body.nodes.find((item) => item.id === edit.target);
    if (!node) return refuse(`图上没有 ${edit.target} 这个节点`);
    body.nodes = body.nodes.map((item) => (item.id === edit.target ? { ...item, x: clampCoord(edit.x), y: clampCoord(edit.y) } : item));
  } else {
    return refuse("这个动作不在支持列表里");
  }

  return finish(edit, "");

  function finish(done: Exclude<DiagramEdit, { action: "draw" }>, override: string): DiagramWriteOutcome {
    const settled = settleBody(body, index, context);
    if (typeof settled === "string") return refuse(settled);
    const saved = context.store.applyStructure(diagram, settled.body, versionNoteOf(done, nameOf));
    context.journal.append("diagram_edited", {
      diagram: saved.id, action: done.action, target: "target" in done ? done.target : "node" in done ? done.node.id : "edge" in done ? done.edge.id : "group" in done ? done.group.id : "",
      nodes: saved.body.nodes.length, edges: saved.body.edges.length, dropped_nodes: Math.max(0, settledBefore - saved.body.nodes.length), downgraded: settled.downgraded, via
    });
    context.onApplied?.({ repositoryId: context.repositoryId, diagramId: saved.id, action: done.action });
    const targetName = nameOf(editTargetId(done));
    const tail = done.action === "move"
      ? `位置不承载对错——这一格你自己拖就行，拖动不存版本。`
      : `${ACTION_LABEL[done.action]}「${targetName}」：现在这张图 ${saved.body.nodes.length} 个节点、${saved.body.edges.length} 条边。`;
    return { ok: true, text: `${override}${override ? " " : ""}${done.action === "remove_node" ? "" : tail}${downgradeNote(settled.downgraded)}`, diagram: saved };
  }
}

/** `set_diagram` 的参数层：`edit` 接受嵌套或摊平两种写法，白名单外的键不采纳。 */
const EDIT_FIELDS: Record<DiagramEdit["action"], readonly string[]> = {
  draw: ["action", "name", "body"],
  add_node: ["action", "node"],
  remove_node: ["action", "target"],
  add_edge: ["action", "edge"],
  remove_edge: ["action", "target"],
  add_group: ["action", "group"],
  remove_group: ["action", "target"],
  relabel: ["action", "target", "label", "sub", "text"],
  move: ["action", "target", "x", "y"]
};

const NODE_FIELDS = ["id", "kind", "label", "sub", "x", "y", "group", "ref", "files", "text"];
const EDGE_FIELDS = ["id", "from", "to", "origin", "label", "evidence"];
const GROUP_FIELDS = ["id", "label", "x", "y", "w", "h"];
const BODY_FIELDS = ["groups", "nodes", "edges"];

const textOf = (value: unknown, limit: number): string => (typeof value === "string" ? value.trim().slice(0, limit) : "");
const optionalText = (value: unknown, limit: number): string | undefined => (typeof value === "string" ? value.trim().slice(0, limit) : undefined);
const coordOf = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
function noteExtras(entry: Record<string, unknown>, allowed: readonly string[], where: string, ignored: string[]): void {
  for (const key of Object.keys(entry)) if (!allowed.includes(key)) ignored.push(`${where}.${key}`);
}

function nodeFrom(raw: unknown, ignored: string[]): DiagramNode | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "node 要是一个对象：{ id, kind, label, x, y }，module 再带 ref，note 再带 text";
  const entry = raw as Record<string, unknown>;
  noteExtras(entry, NODE_FIELDS, "node", ignored);
  const id = textOf(entry.id, 60);
  const label = textOf(entry.label, 60);
  if (!id || !label) return "node 要有 id 和一个说得出口的名字：版本历史与「删掉这个节点」都靠 id 认，名字是读者唯一看得见的一格";
  if (entry.kind !== "module" && entry.kind !== "note") return "node 的 kind 必须写出来，只有 module 与 note 两种";
  const sub = optionalText(entry.sub, 20);
  const group = optionalText(entry.group, 60);
  const base: DiagramNode = { id, kind: entry.kind, label, x: coordOf(entry.x), y: coordOf(entry.y) };
  if (entry.kind === "module") {
    // 这里只校验 ref 是否给出，能否解析由 settleBody 判定。
    const ref = textOf(entry.ref, 200);
    if (!ref) return "kind=module 的节点要写 ref：file:<路径> / dir:<目录> / symbol:<路径>#<符号> / group:<id>";
    const files = Array.isArray(entry.files)
      ? entry.files.flatMap((item): string[] => (typeof item === "string" && item.trim() ? [item.trim().replaceAll("\\", "/").slice(0, 400)] : [])).slice(0, 500)
      : undefined;
    if (entry.files !== undefined && !files) return "node.files 要是字符串数组（仓库内相对路径）";
    return { ...base, ...(sub ? { sub } : {}), ...(group ? { group } : {}), ref, ...(files?.length ? { files } : {}) };
  }
  const text = optionalText(entry.text, 500);
  return { ...base, ...(sub ? { sub } : {}), ...(group ? { group } : {}), text: text ?? "" };
}

function edgeFrom(raw: unknown, ignored: string[]): DiagramEdge | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "edge 要是一个对象：{ id, from, to, origin }，可选 label 与 evidence";
  const entry = raw as Record<string, unknown>;
  noteExtras(entry, EDGE_FIELDS, "edge", ignored);
  const id = textOf(entry.id, 60);
  const from = textOf(entry.from, 60);
  const to = textOf(entry.to, 60);
  if (!id || !from || !to) return "edge 要有 id、from、to：id 是「删掉那条边」的句柄，两端必须是图上已有的节点 id";
  const origin = textOf(entry.origin, 12);
  if (origin !== "static" && origin !== "code" && origin !== "inferred") return "edge 的 origin 只有 static / code / inferred 三档，且要写出来：报低一档引擎不抬你，报高一档它会降你";
  const label = optionalText(entry.label, 30);
  const evidence = optionalText(entry.evidence, 160);
  return { id, from, to, origin, ...(label ? { label } : {}), ...(evidence ? { evidence } : {}) };
}

function groupFrom(raw: unknown, ignored: string[]): DiagramGroup | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "group 要是一个对象：{ id, label, x, y, w, h }";
  const entry = raw as Record<string, unknown>;
  noteExtras(entry, GROUP_FIELDS, "group", ignored);
  const id = textOf(entry.id, 60);
  const label = textOf(entry.label, 40);
  if (!id || !label) return "分组框要有 id 和名字：节点靠 id 声明自己在哪个框里，名字是读者唯一看得见的一格";
  return { id, label, x: coordOf(entry.x), y: coordOf(entry.y), w: coordOf(entry.w), h: coordOf(entry.h) };
}

/** draw 的整张结构；三个数组缺省视为空表。 */
function bodyFrom(raw: unknown, ignored: string[]): DiagramBody | string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "draw 要给 body：{ groups, nodes, edges }，一次把整张图画完";
  const entry = raw as Record<string, unknown>;
  noteExtras(entry, BODY_FIELDS, "body", ignored);
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  const nodes: DiagramNode[] = [];
  for (const item of list(entry.nodes)) {
    const node = nodeFrom(item, ignored);
    if (typeof node === "string") return node;
    nodes.push(node);
  }
  const edges: DiagramEdge[] = [];
  for (const item of list(entry.edges)) {
    const edge = edgeFrom(item, ignored);
    if (typeof edge === "string") return edge;
    edges.push(edge);
  }
  const groups: DiagramGroup[] = [];
  for (const item of list(entry.groups)) {
    const group = groupFrom(item, ignored);
    if (typeof group === "string") return group;
    groups.push(group);
  }
  return { groups, nodes, edges };
}

/** set_diagram 的完整约定：只在 action=help 或写错时返回。 */
export const DIAGRAM_TOOL_HELP = [
  "set_diagram 约定：",
  "- 动作：draw（给 name 与 body={groups,nodes,edges}）、add_node（给 node）、remove_node（给 target）、add_edge（给 edge）、remove_edge（给 target）、add_group（给 group）、remove_group（给 target）、relabel（给 target 与 label/sub/text）、move（给 target、x、y）。",
  "- 字段：node={id,kind:module|note,label,x,y,sub?,group?,ref?,text?}、edge={id,from,to,origin:static|code,label?,evidence?}、group={id,label,x,y,w,h}。",
  "- kind=module 的节点必须带 ref：file:<仓库内路径>、dir:<仓库内目录>、symbol:<仓库内路径>#<符号名>、group:<id>；分组还要给 files 清单。引擎按索引与依赖图核对，指不到会拒绝。",
  "- origin 只填 static 或 code；引擎逐条核验，核不到会降为 inferred 并写明原因。",
  "- diagram 省略时改画布上正打开的那张（没有打开的图才新建）；要另起一张传 \"new\"；图元 id 取上下文中的画布现场。",
  "- 位置由用户决定：除非用户明确要求，不移动已有节点。"
].join("\n");

/** 解析一次工具参数；返回 `help` 或 `error` 时不落盘。 */
export function parseDiagramEditArguments(raw: string): { request?: DiagramEditRequest; help?: string; ignored: string[]; error?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    return { ignored: [], error: "参数不是合法 JSON：应当是一个对象，形如 {\"edit\":{\"action\":\"add_edge\",…}}" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ignored: [], error: "参数不是一个对象" };
  const top = parsed as Record<string, unknown>;
  const nested = top.edit && typeof top.edit === "object" && !Array.isArray(top.edit) ? (top.edit as Record<string, unknown>) : undefined;
  const source = nested ?? (typeof top.action === "string" ? top : undefined);
  if (!source) return { ignored: Object.keys(top).filter((key) => key !== "diagram" && key !== "edit"), error: "缺 edit：动作、字段与图的约定传 {\"edit\":{\"action\":\"help\"}} 查看" };
  const action = textOf(source.action, 24);
  if (action === "help") return { help: DIAGRAM_TOOL_HELP, ignored: [] };
  const fields = EDIT_FIELDS[action as DiagramEdit["action"]];
  const ignored: string[] = [];
  if (!fields) return { ignored, error: `未知 action「${action.slice(0, 40)}」：只有 draw / add_node / remove_node / add_edge / remove_edge / add_group / remove_group / relabel / move 这九种；完整约定传 {"edit":{"action":"help"}} 查看` };
  for (const key of Object.keys(top)) {
    if (key === "diagram") continue;
    if (source === top ? !fields.includes(key) : key !== "edit") ignored.push(key);
  }
  for (const key of Object.keys(source)) if (!fields.includes(key) && key !== "diagram") ignored.push(key);
  const requested = optionalText(top.diagram ?? (source === top ? undefined : source.diagram), 120);
  const target = textOf(source.target, 60);
  const missing = (hint: string): { ignored: string[]; error: string } => ({ ignored, error: `${action} 要给出 ${hint}` });

  let edit: DiagramEdit;
  if (action === "draw") {
    const body = bodyFrom(source.body, ignored);
    if (typeof body === "string") return { ignored, error: body };
    const name = optionalText(source.name, DIAGRAM_NAME_LIMIT) ?? "";
    if (!name) return { ignored, error: "draw 要给 name：图库里的图靠名字认（人和模型都是），「未命名图」下次谁都找不回它" };
    edit = { action: "draw", name, body };
  } else if (action === "add_node") {
    const node = nodeFrom(source.node, ignored);
    if (typeof node === "string") return { ignored, error: node };
    edit = { action: "add_node", node };
  } else if (action === "add_edge") {
    const edge = edgeFrom(source.edge, ignored);
    if (typeof edge === "string") return { ignored, error: edge };
    edit = { action: "add_edge", edge };
  } else if (action === "add_group") {
    const group = groupFrom(source.group, ignored);
    if (typeof group === "string") return { ignored, error: group };
    edit = { action: "add_group", group };
  } else if (action === "remove_node" || action === "remove_edge" || action === "remove_group") {
    if (!target) return missing(`target（图上那个${action === "remove_node" ? "节点" : action === "remove_edge" ? "边" : "分组"}的 id）`);
    edit = { action, target };
  } else if (action === "relabel") {
    const label = optionalText(source.label, 60);
    const sub = optionalText(source.sub, 20);
    const text = optionalText(source.text, 500);
    if (!target) return missing("target（要改名的节点或分组 id）");
    if (label === undefined && sub === undefined && text === undefined) return { ignored, error: "relabel 至少给 label / sub / text 一个：三个都不给就等于什么都没改，却要存一版" };
    edit = { action: "relabel", target, ...(label ? { label } : {}), ...(sub !== undefined ? { sub } : {}), ...(text !== undefined ? { text } : {}) };
  } else {
    if (!target) return missing("target（要挪的那个节点 id）");
    if (typeof source.x !== "number" || typeof source.y !== "number") return { ignored, error: "move 要给 x 与 y 两个数字：这一格是引擎替用户挪东西，坐标含糊不能写盘" };
    edit = { action: "move", target, x: source.x, y: source.y };
  }
  return { request: { ...(requested ? { diagram: requested } : {}), edit }, ignored: [...new Set(ignored)] };
}

/** 读侧检查：模块节点的 ref 是否仍能解析到索引内容。 */
export function diagramWarnings(context: DiagramWriteContext, diagram: Diagram): { node: string; reason: string }[] {
  const index = refIndexOf(context.index, context.analysis);
  const out: { node: string; reason: string }[] = [];
  for (const node of diagram.body.nodes) {
    if (node.kind !== "module" || !node.ref) continue;
    const resolved = node.ref.startsWith("group:")
      ? (node.files?.length ? { files: node.files.filter((path) => index.files.has(path)), missing: node.files.filter((path) => !index.files.has(path)) } : { error: "group 节点没有 files 清单" })
      : resolveRef(node.ref, index);
    if ("error" in resolved) out.push({ node: node.id, reason: `${node.ref.slice(0, DIAGRAM_NAME_LIMIT)} 核不上：${resolved.error}` });
    else if (!resolved.files.length) out.push({ node: node.id, reason: `${node.ref.slice(0, DIAGRAM_NAME_LIMIT)} 没有可展示的已索引文件（改名、删文件或重分析过）` });
    else if ("missing" in resolved && resolved.missing.length) out.push({ node: node.id, reason: `${resolved.missing.length} 个关联文件已不在索引里（${resolved.missing.slice(0, 3).join("、")}）` });
  }
  return out;
}

export function diagramFilesByNode(context: DiagramWriteContext, diagram: Diagram): Record<string, { path: string; line: number }[]> {
  const index = refIndexOf(context.index, context.analysis);
  const out: Record<string, { path: string; line: number }[]> = {};
  for (const node of diagram.body.nodes) {
    if (node.kind !== "module") continue;
    out[node.id] = filesOfNode(node, index).map((path) => ({ path, line: 1 }));
  }
  return out;
}

/** 画布现场文本：图清单与正打开那张的图元。 */
export function diagramInventoryFor(context: DiagramWriteContext, openDiagramId?: string): string {
  const all = context.store.list();
  if (!all.length) return "画布现场：这个仓库还没有图。要画就用 draw 一次提交完整节点、边与分组，不逐格提交。";
  const lines = all.map((item) => `- ${item.name}（${item.id}，${item.source === "agent" ? "agent 画的" : "用户建的"}，${item.nodes} 节点 / ${item.edges} 边 / ${item.versions} 版，最后改动 ${versionStamp(item.updatedAt)}）${item.id === openDiagramId ? " ← 画布上正打开的这张" : ""}`);
  const open = openDiagramId ? context.store.read(openDiagramId) : undefined;
  const refs = refIndexOf(context.index, context.analysis);
  const detail = open
    ? `正打开的「${open.name}」图元清单：\n`
      + (open.body.nodes.length ? open.body.nodes.map((node) => {
        if (node.kind !== "module") return `  · ${node.id} = ${node.label}${node.sub ? `（${node.sub}）` : ""} 便签`;
        const files = filesOfNode(node, refs);
        return `  · ${node.id} = ${node.label}${node.sub ? `（${node.sub}）` : ""} 指 ${node.ref}${files.length ? `（${files.length} 个文件）` : ""}`;
      }).join("\n") : "  ·（还没有节点）")
      + "\n"
      + (open.body.edges.length ? open.body.edges.map((edge) => `  · ${edge.id}: ${edge.from} → ${edge.to} [${edge.origin}]${edge.label ? ` ${edge.label}` : ""}${edge.downgraded ? `（降档：${edge.downgraded}）` : ""}`).join("\n") : "  ·（还没有边）")
    : "";
  return `画布现场：\n${lines.join("\n")}\n${detail}\n改哪张就在 diagram 里给它的 id 或名字（draw 带目标 = 整张替换并记一版，不带 = 新建一张）；结构改动只有 set_diagram 这一条路，位置用户自己拖，不用你代劳。`;
}

export const SET_DIAGRAM_TOOL: LlmTool = {
  name: "set_diagram",
  description: "修改画布上的架构图结构；先传 {\"edit\":{\"action\":\"help\"}} 查看动作与字段约定。",
  parameters: {
    type: "object",
    properties: {
      diagram: { type: "string", description: "要改或要重画的那张图：id 或名字。draw 带目标 = 整张替换并记一版，不带 = 新建一张（重复调用会多出一张同名「（2）」）；其余动作省略时使用本仓库唯一的一张图" },
      edit: { type: "object", description: "一次改动：action 与对应字段；action=help 返回完整约定" }
    },
    required: ["edit"]
  }
};

export const SET_DIAGRAM_DEFINITION: ToolDefinition = {
  name: SET_DIAGRAM_TOOL.name,
  summary: SET_DIAGRAM_TOOL.description,
  schema: SET_DIAGRAM_TOOL.parameters,
  exposure: "always",
  effect: "write",
  origin: { kind: "internal" },
  scope: ["map"],
  available: (ctx) => Boolean(ctx.diagram),
  unavailable: "这个工作区没有修改架构图的权力。",
  describe: () => ({ label: "修改架构图" }),
  invoke: (args, ctx) => {
    if (!ctx.diagram) return { text: "这个工作区没有修改架构图的权力。", ok: false };
    ctx.onProgress?.({ type: "editing_diagram" });
    return { text: ctx.diagram.apply(JSON.stringify(args)) };
  }
};
