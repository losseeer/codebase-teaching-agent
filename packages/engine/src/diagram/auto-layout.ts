/**
  未布局的图自动排一次版。

  `draw` 允许节点不带 x/y（`clampCoord` 收成 0），agent 常常整张图都不给坐标，
  结果 21 个节点全叠在 (0,0)、7 个分组框也叠在一点——画布看起来就是"一团卡片"。
  这里只在**明显没排过版**时动手：分组按声明顺序自上而下，组内按声明的先后从左到右、
  每行最多 5 个。已经有坐标的图（用户拖过、或 agent 自己给了位置）一律不动。
*/
import type { DiagramBody, DiagramGroup, DiagramNode } from "@codebase-tutor/domain";

/** 画布节点宽 148–232、高度按文字自适应；这里给格子留余量，避免标题两行时压住下一行。 */
const CELL_W = 264;
const CELL_H = 112;
const COL_GAP = 32;
const ROW_GAP = 32;
const GROUP_TITLE = 32;
const GROUP_PAD = 28;
const GROUP_GAP = 28;
const MAX_COLS = 5;
const ORIGIN = 80;

/** 坐标高度重复（不同坐标不超过节点数的三分之一）就认为没排过版。 */
export function needsLayout(body: DiagramBody): boolean {
  if (body.nodes.length < 2) return false;
  const distinct = new Set(body.nodes.map((node) => `${node.x},${node.y}`));
  return distinct.size <= Math.max(1, Math.floor(body.nodes.length / 3));
}

const cellOf = (index: number, originX: number, originY: number): { x: number; y: number } => ({
  x: originX + Math.floor(index % MAX_COLS) * (CELL_W + COL_GAP),
  y: originY + Math.floor(index / MAX_COLS) * (CELL_H + ROW_GAP)
});

/** 按分组分行排开；没有 group 或指向已删分组的节点排在最后一块空白处。 */
export function layoutDiagram(body: DiagramBody): DiagramBody {
  const placed = new Map<string, { x: number; y: number }>();
  const groups: DiagramGroup[] = [];
  let cursorY = ORIGIN;

  for (const group of body.groups) {
    const members = body.nodes.filter((node) => node.group === group.id);
    const cols = Math.min(MAX_COLS, Math.max(1, members.length));
    const rows = Math.max(1, Math.ceil(members.length / MAX_COLS));
    const w = cols * CELL_W + (cols - 1) * COL_GAP + GROUP_PAD * 2;
    const h = GROUP_TITLE + rows * CELL_H + (rows - 1) * ROW_GAP + GROUP_PAD;
    groups.push({ ...group, x: ORIGIN, y: cursorY, w, h });
    members.forEach((node, index) => {
      placed.set(node.id, cellOf(index, ORIGIN + GROUP_PAD, cursorY + GROUP_TITLE));
    });
    cursorY += h + GROUP_GAP;
  }

  const known = new Set(body.groups.map((group) => group.id));
  const orphans = body.nodes.filter((node) => !node.group || !known.has(node.group));
  const orphanBase = body.groups.length ? cursorY + GROUP_TITLE : ORIGIN;
  orphans.forEach((node, index) => {
    placed.set(node.id, cellOf(index, ORIGIN, orphanBase));
  });

  return { ...body, groups, nodes: body.nodes.map((node) => ({ ...node, ...(placed.get(node.id) ?? {}) })) };
}

/** 落盘前的统一入口：需要排版才排，返回是否真的动过。 */
export function layoutIfUnplaced(body: DiagramBody): { body: DiagramBody; applied: boolean } {
  if (!needsLayout(body)) return { body, applied: false };
  return { body: layoutDiagram(body), applied: true };
}

/**
  分层排版：按边的方向把节点分成上下层，层内按重心排序。

  正交折线在"同层并排"时会让所有同层边落在同一条水平线上（完全重合），
  实测 32 节点 / 35 边的图里，单条通道最多压了 5 条边。分层后同层节点变少、
  跨层边的主方向变成竖直，重合与交叉都随之下降。

  有环时用有限轮松弛代替拓扑排序：三轮之内层号单调上升，环上节点自然落到
  下游层，不会因为环而排不出来。分组框按成员的实际位置重算包围盒。
*/
export function layoutLayered(body: DiagramBody): { body: DiagramBody; applied: boolean } {
  if (body.nodes.length < 2) return { body, applied: false };
  const ids = new Set(body.nodes.map((node) => node.id));
  const edges = body.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to);
  if (!edges.length) return { body, applied: false };

  const layer = new Map<string, number>(body.nodes.map((node) => [node.id, 0]));
  for (let round = 0; round < 3; round += 1) {
    for (const edge of edges) {
      const from = layer.get(edge.from) ?? 0;
      const to = layer.get(edge.to) ?? 0;
      if (to <= from) layer.set(edge.to, from + 1);
    }
  }
  const minLayer = Math.min(...layer.values());
  for (const [id, value] of layer) layer.set(id, value - minLayer);

  // 层内初始顺序沿用模型给的坐标（y 先、x 后），再按邻居重心微调
  const rows = new Map<number, DiagramNode[]>();
  for (const node of [...body.nodes].sort((a, b) => (a.y - b.y) || (a.x - b.x))) {
    const index = layer.get(node.id) ?? 0;
    rows.set(index, [...(rows.get(index) ?? []), node]);
  }
  const incoming = new Map<string, string[]>();
  for (const edge of edges) incoming.set(edge.to, [...(incoming.get(edge.to) ?? []), edge.from]);

  for (let pass = 0; pass < 2; pass += 1) {
    for (const index of [...rows.keys()].sort((a, b) => a - b)) {
      const row = rows.get(index)!;
      const weightOf = new Map<string, number>();
      row.forEach((node, position) => {
        const parents = (incoming.get(node.id) ?? []).filter((id) => (layer.get(id) ?? -1) < index);
        const weights = parents.map((id) => {
          for (const [otherIndex, otherRow] of rows) {
            if (otherIndex >= index) continue;
            const found = otherRow.findIndex((item) => item.id === id);
            if (found >= 0) return found;
          }
          return undefined;
        }).filter((value): value is number => value !== undefined);
        weightOf.set(node.id, weights.length ? weights.reduce((sum, value) => sum + value, 0) / weights.length : position);
      });
      rows.set(index, [...row].sort((a, b) => (weightOf.get(a.id) ?? 0) - (weightOf.get(b.id) ?? 0)));
    }
  }

  const widest = Math.max(...[...rows.values()].map((row) => row.length));
  const placed = new Map<string, { x: number; y: number }>();
  for (const [index, row] of [...rows.entries()].sort((a, b) => a[0] - b[0])) {
    const offset = ((widest - row.length) * (CELL_W + COL_GAP)) / 2;
    row.forEach((node, position) => {
      placed.set(node.id, {
        x: ORIGIN + offset + position * (CELL_W + COL_GAP),
        y: ORIGIN + index * (CELL_H + ROW_GAP)
      });
    });
  }

  const nodes = body.nodes.map((node) => ({ ...node, ...(placed.get(node.id) ?? {}) }));
  // 分组框跟着成员重算：分层之后成员不再整齐成行，框按包围盒包住它们
  const groups = body.groups.flatMap((group) => {
    const members = nodes.filter((node) => node.group === group.id);
    if (!members.length) return [];
    const minX = Math.min(...members.map((node) => node.x));
    const minY = Math.min(...members.map((node) => node.y));
    const maxX = Math.max(...members.map((node) => node.x + CELL_W));
    const maxY = Math.max(...members.map((node) => node.y + CELL_H));
    return [{
      ...group,
      x: minX - GROUP_PAD,
      y: minY - GROUP_TITLE,
      w: maxX - minX + GROUP_PAD * 2,
      h: maxY - minY + GROUP_TITLE + GROUP_PAD
    }];
  });

  return { body: { ...body, nodes, groups }, applied: true };
}
