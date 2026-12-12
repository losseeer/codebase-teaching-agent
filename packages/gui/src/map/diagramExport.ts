import type { DiagramBody, DiagramEdge, DiagramNode } from "@codebase-tutor/domain";

import { boxOf, boundsOf, edgeOffsets, edgePoints, groupRects, sameBandLanes, type NodeBoxes } from "./diagramView.js";

/**
  画布导出：图元数据 → SVG / Markdown / PNG。
  节点尺寸取屏幕实测值，所以导出在浏览器侧做；配色固定浅色（进文档用），与界面主题无关。
*/

export interface ExportInput {
  name: string;
  body: DiagramBody;
  boxes: NodeBoxes;
}

/** 文本宽度测量：浏览器传 canvas 版，测试传估算版。 */
export type TextMeasure = (text: string, font: string) => number;

export interface SvgArtifact {
  svg: string;
  width: number;
  height: number;
}

/** 导出配色：只服务文件，不参与主题切换。 */
const INK = "#1F2328";
const MUTED = "#6B7280";
const BORDER = "#D1D5DB";
const PAPER = "#FFFFFF";
const GROUP_FILL = "#F6F7F9";
const GROUP_BORDER = "#E1E4EA";
const NOTE_FILL = "#FFFBEB";
const NOTE_BORDER = "#D9C48A";
const ORIGIN_INK: Record<DiagramEdge["origin"], string> = { static: "#15803D", code: "#1D4ED8", inferred: "#B45309" };
/** 字体栈不带引号：属性值里出现裸引号会让整份 SVG 解析失败。 */
const FONT_STACK = "-apple-system, PingFang SC, Microsoft YaHei, Segoe UI, sans-serif";

const PAD = 32;
const HEADER = 64;
const NODE_PAD_X = 12;
const NODE_PAD_Y = 10;
const LABEL_SIZE = 12;
const LABEL_LINE = 17;
const SUB_SIZE = 10;
const SUB_LINE = 13;
const NOTE_LINES = 3;

/** 按字符类别估宽：中文按一个字身，ASCII 按 0.55 字身。 */
export const estimateText: TextMeasure = (text, font) => {
  const size = Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? LABEL_SIZE);
  let width = 0;
  for (const char of text) width += /[\u2e80-\u9fff\uff00-\uffef]/.test(char) ? size : size * 0.55;
  return width;
};

const escapeXml = (text: string): string =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 先按空格分词，单个词仍超宽再逐字切：中文逐字，英文尽量不断词。 */
function wrap(text: string, maxWidth: number, font: string, measure: TextMeasure): string[] {
  const lines: string[] = [];
  let current = "";
  const flush = (): void => {
    if (current.trim()) lines.push(current.trim());
    current = "";
  };
  for (const word of text.split(/(\s+)/)) {
    if (!word) continue;
    const candidate = current + word;
    if (measure(candidate, font) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (!current.trim()) {
      for (const char of word) {
        if (current && measure(current + char, font) > maxWidth) {
          lines.push(current);
          current = "";
        }
        current += char;
      }
      continue;
    }
    flush();
    if (measure(word, font) > maxWidth) {
      for (const char of word) {
        if (current && measure(current + char, font) > maxWidth) {
          lines.push(current);
          current = "";
        }
        current += char;
      }
    } else {
      current = word.trim() ? word : "";
    }
  }
  flush();
  return lines;
}

/** 超出行数就在末行加省略号。 */
function clipLines(lines: string[], limit: number, measure: TextMeasure, font: string, maxWidth: number): string[] {
  if (lines.length <= limit) return lines;
  const kept = lines.slice(0, limit);
  let last = kept[limit - 1] ?? "";
  while (last && measure(`${last}…`, font) > maxWidth) last = last.slice(0, -1);
  kept[limit - 1] = `${last}…`;
  return kept;
}

function nodeText(node: DiagramNode, box: { w: number; h: number }, measure: TextMeasure): { lines: string[]; sub?: string; note: string[] } {
  const width = Math.max(40, box.w - NODE_PAD_X * 2);
  const labelFont = `650 ${LABEL_SIZE}px ${FONT_STACK}`;
  const labelLines = wrap(node.label, width, labelFont, measure);
  const sub = node.sub?.trim();
  const subLines = sub ? wrap(sub, width, `400 ${SUB_SIZE}px ${FONT_STACK}`, measure).slice(0, 1) : [];
  const noteFont = `400 ${SUB_SIZE}px ${FONT_STACK}`;
  const noteRaw = node.kind === "note" && node.text ? wrap(node.text.replace(/\s+/g, " ").trim(), width, noteFont, measure) : [];
  const noteBudget = Math.max(0, Math.floor((box.h - NODE_PAD_Y * 2 - subLines.length * SUB_LINE) / SUB_LINE) - 1);
  const note = noteRaw.length ? clipLines(noteRaw, Math.min(NOTE_LINES, Math.max(1, noteBudget)), measure, noteFont, width) : [];
  const labelBudget = Math.max(1, Math.floor((box.h - NODE_PAD_Y * 2 - subLines.length * SUB_LINE - note.length * SUB_LINE) / LABEL_LINE));
  return { lines: clipLines(labelLines, labelBudget, measure, labelFont, width), ...(subLines[0] ? { sub: subLines[0] } : {}), note };
}

/** 折线 → path；少于两个点不画。 */
function pathOf(points: { x: number; y: number }[] | null): string | undefined {
  if (!points || points.length < 2) return undefined;
  return points.map((point, index) => `${index ? "L" : "M"}${Math.round(point.x)} ${Math.round(point.y)}`).join(" ");
}

export function bodyToSvg(input: ExportInput & { measure?: TextMeasure }): SvgArtifact {
  const measure = input.measure ?? estimateText;
  const bounds = boundsOf(input.body, input.boxes);
  const contentW = bounds ? Math.ceil(bounds.maxX - bounds.minX) : 320;
  const contentH = bounds ? Math.ceil(bounds.maxY - bounds.minY) : 200;
  const width = contentW + PAD * 2;
  const height = HEADER + contentH + PAD * 2;
  const offsetX = PAD - (bounds?.minX ?? 0);
  const offsetY = HEADER + PAD - (bounds?.minY ?? 0);

  const lanes = edgeOffsets(input.body);
  const bands = sameBandLanes(input.body, input.boxes);
  const groupLabelFont = `500 11px ${FONT_STACK}`;
  const parts: string[] = [];

  for (const group of groupRects(input.body, input.boxes)) {
    parts.push(`<rect x="${group.x}" y="${group.y}" width="${group.w}" height="${group.h}" rx="14" fill="${GROUP_FILL}" stroke="${GROUP_BORDER}" stroke-width="1" stroke-dasharray="6 4"/>`);
    const labels = wrap(group.label, Math.max(40, group.w - 20), groupLabelFont, measure).slice(0, 1);
    if (labels[0]) parts.push(`<text x="${group.x + 10}" y="${group.y + 18}" font-family="${FONT_STACK}" font-size="11" font-weight="500" fill="${MUTED}">${escapeXml(labels[0])}</text>`);
  }

  for (const edge of input.body.edges) {
    const points = edgePoints(input.body, edge, input.boxes, (lanes.get(edge.id) ?? 0) + (bands.get(edge.id) ?? 0));
    const path = pathOf(points);
    if (!path) continue;
    const ink = ORIGIN_INK[edge.origin] ?? MUTED;
    const dash = edge.origin === "inferred" ? ' stroke-dasharray="6 5"' : "";
    parts.push(`<path d="${path}" fill="none" stroke="${ink}" stroke-width="2" marker-end="url(#arrow-${edge.origin})"${dash}/>`);
  }

  for (const node of input.body.nodes) {
    const box = boxOf(input.boxes, node.id);
    const isNote = node.kind === "note";
    const fill = isNote ? NOTE_FILL : PAPER;
    const stroke = isNote ? NOTE_BORDER : BORDER;
    const dash = isNote ? ' stroke-dasharray="5 4"' : "";
    parts.push(`<rect x="${node.x}" y="${node.y}" width="${box.w}" height="${box.h}" rx="10" fill="${fill}" stroke="${stroke}" stroke-width="1.5"${dash}/>`);
    const text = nodeText(node, box, measure);
    let cursor = node.y + NODE_PAD_Y + LABEL_SIZE;
    for (const line of text.lines) {
      parts.push(`<text x="${node.x + NODE_PAD_X}" y="${cursor}" font-family="${FONT_STACK}" font-size="${LABEL_SIZE}" font-weight="650" fill="${INK}">${escapeXml(line)}</text>`);
      cursor += LABEL_LINE;
    }
    if (text.sub) {
      parts.push(`<text x="${node.x + NODE_PAD_X}" y="${cursor + 1}" font-family="${FONT_STACK}" font-size="${SUB_SIZE}" fill="${MUTED}">${escapeXml(text.sub)}</text>`);
      cursor += SUB_LINE;
    }
    for (const line of text.note) {
      parts.push(`<text x="${node.x + NODE_PAD_X}" y="${cursor + 3}" font-family="${FONT_STACK}" font-size="${SUB_SIZE}" fill="${INK}">${escapeXml(line)}</text>`);
      cursor += SUB_LINE;
    }
  }

  const markers = (Object.keys(ORIGIN_INK) as DiagramEdge["origin"][])
    .map((origin) => `<marker id="arrow-${origin}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 Z" fill="${ORIGIN_INK[origin]}"/></marker>`)
    .join("");

  const subtitle = `节点 ${input.body.nodes.length} · 依赖 ${input.body.edges.length} · 分组 ${input.body.groups.length}`;
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT_STACK}">`,
    `<defs>${markers}</defs>`,
    `<rect width="${width}" height="${height}" fill="${PAPER}"/>`,
    `<text x="${PAD}" y="30" font-size="17" font-weight="650" fill="${INK}">${escapeXml(input.name)}</text>`,
    `<text x="${PAD}" y="49" font-size="11" fill="${MUTED}">${escapeXml(subtitle)} · 由 Codebase Tutor 导出</text>`,
    `<g transform="translate(${offsetX} ${offsetY})">`,
    ...parts,
    `</g>`,
    `</svg>`
  ].join("");
  return { svg, width, height };
}

const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\n/g, " ").trim();

export function bodyToMarkdown(input: ExportInput): string {
  const { body, name } = input;
  const refOf = (node: DiagramNode): string => {
    const pieces = [node.ref, ...(node.files ?? [])].filter((value): value is string => Boolean(value));
    return pieces.length ? pieces.join("、") : "—";
  };
  const lines: string[] = [`# ${name}`, "", `节点 ${body.nodes.length} · 依赖 ${body.edges.length} · 分组 ${body.groups.length}`, ""];

  lines.push("## 模块", "", "| 模块 | 类型 | 角色 | 依据 |", "| --- | --- | --- | --- |");
  for (const node of body.nodes) {
    lines.push(`| ${cell(node.label)} | ${node.kind === "note" ? "便签" : "模块"} | ${cell(node.sub ?? "—")} | ${cell(refOf(node))} |`);
  }

  lines.push("", "## 依赖", "", "| 从 | 到 | 依据 | 说明 |", "| --- | --- | --- | --- |");
  const labelOf = (id: string): string => body.nodes.find((node) => node.id === id)?.label ?? id;
  for (const edge of body.edges) {
    const detail = [edge.downgraded ? `降档：${edge.downgraded}` : "", edge.label ?? ""].filter(Boolean).join("；") || "—";
    lines.push(`| ${cell(labelOf(edge.from))} | ${cell(labelOf(edge.to))} | ${edge.origin} | ${cell(detail)} |`);
  }

  if (body.groups.length) {
    lines.push("", "## 分组", "", "| 分组 | 成员 |", "| --- | --- |");
    for (const group of body.groups) {
      const members = body.nodes.filter((node) => node.group === group.id).map((node) => node.label);
      lines.push(`| ${cell(group.label)} | ${cell(members.join("、") || "—")} |`);
    }
  }

  const notes = body.nodes.filter((node) => node.kind === "note" && node.text?.trim());
  if (notes.length) {
    lines.push("", "## 便签", "");
    for (const note of notes) lines.push(`- **${cell(note.label)}**：${cell(note.text ?? "")}`);
  }
  return `${lines.join("\n")}\n`;
}

/** Mermaid 节点 id：只留字母数字下划线，加前缀避免以数字开头。 */
const mermaidId = (id: string): string => `n${id.replace(/[^A-Za-z0-9_]/g, "_")}`;
/** 标签里的引号与尖括号转成 Mermaid 实体；`<br/>` 留作换行。 */
const mermaidText = (text: string): string => text.replace(/"/g, "#quot;").replace(/</g, "#lt;").replace(/>/g, "#gt;");

/** 图的文本表示：分组转 subgraph，便签用旁注形，边按 origin 用实线/虚线并用 linkStyle 着色。 */
export function bodyToMermaid(input: ExportInput): string {
  const { body } = input;
  const lines: string[] = ["flowchart LR"];
  const labelOf = (node: DiagramNode): string => {
    const sub = node.sub?.trim();
    return sub ? `${mermaidText(node.label)}<br/>${mermaidText(sub)}` : mermaidText(node.label);
  };
  const blockOf = (node: DiagramNode): string => (node.kind === "note" ? `${mermaidId(node.id)}>"${labelOf(node)}"]` : `${mermaidId(node.id)}("${labelOf(node)}")`);

  const grouped = new Set<string>();
  for (const group of body.groups) {
    const members = body.nodes.filter((node) => node.group === group.id);
    if (!members.length) continue;
    lines.push(`  subgraph ${mermaidId(group.id)}["${mermaidText(group.label)}"]`);
    for (const node of members) {
      lines.push(`    ${blockOf(node)}`);
      grouped.add(node.id);
    }
    lines.push("  end");
  }
  for (const node of body.nodes) if (!grouped.has(node.id)) lines.push(`  ${blockOf(node)}`);

  body.edges.forEach((edge, index) => {
    lines.push(`  ${mermaidId(edge.from)} ${edge.origin === "inferred" ? "-.->" : "-->"} ${mermaidId(edge.to)}`);
    lines.push(`  linkStyle ${index} stroke:${ORIGIN_INK[edge.origin] ?? MUTED},stroke-width:2px`);
  });
  if (!body.nodes.length) lines.push("  %% 空图：没有任何节点");
  return `${lines.join("\n")}\n`;
}

/** SVG 字符串 → PNG。浏览器里跑：先给 Image 解码，再按倍率光栅化。 */export async function svgToPng(artifact: SvgArtifact, scale = 2): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([artifact.svg], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("SVG 没能解码成图片，换浏览器或改用 SVG 导出"));
      image.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(artifact.width * scale);
    canvas.height = Math.round(artifact.height * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("拿不到 2D 上下文，PNG 导出不可用");
    context.fillStyle = PAPER;
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG 编码失败"))), "image/png");
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 浏览器里的精确测量；拿不到 canvas 就回退到估算（导出仍可用，行断得粗一点）。 */
export function canvasMeasure(): TextMeasure {
  if (typeof document === "undefined") return estimateText;
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return estimateText;
  return (text, font) => {
    context.font = font;
    return context.measureText(text).width;
  };
}
