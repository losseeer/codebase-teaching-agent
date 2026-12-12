import { DiagramEdge, DiagramNode } from "@codebase-tutor/domain";
import type { DiagramBody } from "@codebase-tutor/domain";

import {describe, expect, it } from "vitest";
import {
  DEFAULT_VIEW,
  EDGE_ORIGINS,
  NODE_H,
  NODE_W,
  ORIGIN_SHORT,
  WORLD_MIN_H,
  WORLD_MIN_W,
  ZOOM_MAX,
  ZOOM_MIN,
  boundsOf,
  edgeClusters,
  edgeGeometry,
  boxOf,
  edgePoints,
  fitView,
  groupMembers,
  groupRects,
  notePreview,
  relativeTime,
  safeFileName,
  subLineOf,
  versionTime,
  worldSizeOf,
  zoomAt,
  type NodeBoxes
} from "./diagramView";

/** 画布几何与读数口径均为纯函数。 */

const node = (id: string, x: number, y: number, kind: DiagramNode["kind"] = "module", sub?: string): DiagramNode => ({ id, kind, label: id, x, y, ...(sub === undefined ? {} : { sub }), ref: kind === "module" ? id : undefined });
const body = (nodes: DiagramNode[], edges: DiagramEdge[] = [], groups: DiagramBody["groups"] = []): DiagramBody => ({ nodes, edges, groups });
const edge = (from: string, to: string): DiagramEdge => ({ id: `${from}->${to}`, from, to, origin: "static" });const boxes = (entries: [string, { w: number; h: number }][]): NodeBoxes => new Map(entries);

describe("节点盒子的兜底", () => {
  it("量不到（首帧）用定宽与兜底高，量到了就用量到的", () => {
    expect(boxOf(new Map(), "a")).toEqual({ w: NODE_W, h: NODE_H });
    expect(boxOf(boxes([["a", { w: 300, h: 90 }]]), "a")).toEqual({ w: 300, h: 90 });
  });

  it("边从卡片的那一面进出：横向为主时接左右边，折线正交", () => {
    const diagram = body([node("a", 0, 0), node("b", 400, 200)]);
    const points = edgePoints(diagram, edge("a", "b"), boxes([["a", { w: 200, h: 100 }], ["b", { w: 100, h: 50 }]])) ?? [];
    expect(points[0]).toEqual({ x: 200, y: 50 });
    expect(points.at(-1)).toEqual({ x: 400, y: 225 });
    // 拐点落在两卡片之间的某处（位置按边 id 定值散开，不固定取正中），但两条竖段必须同一条 x。
    expect(points[1]!.x).toBeGreaterThan(200);
    expect(points[1]!.x).toBeLessThan(400);
    expect(points[1]!.x).toBe(points[2]!.x);
  });

  it("竖向为主时接底边与顶边：线不许压在两端卡片身上", () => {
    const diagram = body([node("a", 60, 160), node("b", 60, 280)]);
    const points = edgePoints(diagram, edge("a", "b"), boxes([["a", { w: 132, h: 90 }], ["b", { w: 132, h: 90 }]])) ?? [];
    expect(points[0]).toEqual({ x: 126, y: 250 });
    expect(points.at(-1)).toEqual({ x: 126, y: 280 });
    expect(points.every((point) => point.x === 126), "同一列的上下两级该是一条竖线，不该有横段").toBe(true);
  });

  it("反向的边接顶边与底边（依赖方向不改变走线规则）", () => {
    const diagram = body([node("a", 60, 280), node("b", 60, 160)]);
    const points = edgePoints(diagram, edge("a", "b"), boxes([["a", { w: 132, h: 90 }], ["b", { w: 132, h: 90 }]])) ?? [];
    expect(points[0]).toEqual({ x: 126, y: 280 });
    expect(points.at(-1)).toEqual({ x: 126, y: 250 });
  });

  it("同一水平带的两张卡片：连线绕到它们下方，不横穿中间那张", () => {
    const diagram = body([node("a", 60, 160), node("c", 230, 160), node("b", 400, 160)]);
    const points = edgePoints(diagram, edge("a", "b"), boxes([["a", { w: 132, h: 60 }], ["b", { w: 132, h: 60 }]])) ?? [];
    expect(points[0]).toEqual({ x: 126, y: 220 });
    expect(points.at(-1)).toEqual({ x: 466, y: 220 });
    expect(points[1]!.y, "中间段要在卡片底边之下").toBeGreaterThan(220);
    expect(points[2]!.y).toBe(points[1]!.y);
  });

  it("端点缺一律不画：agent 刚删掉那个节点时不画到空气里", () => {
    const diagram = body([node("a", 0, 0)]);
    expect(edgePoints(diagram, edge("a", "gone"), new Map())).toBeNull();
    expect(edgePoints(diagram, edge("gone", "a"), new Map())).toBeNull();
  });

  it("同一对节点的两条边完全重合：宁可看起来是一条，也不拆成一束", () => {
    const diagram = body([node("a", 60, 160), node("b", 60, 280)], [edge("a", "b"), edge("b", "a")]);
    const box = boxes([["a", { w: 132, h: 90 }], ["b", { w: 132, h: 90 }]]);
    const first = edgePoints(diagram, diagram.edges[0]!, box) ?? [];
    const second = edgePoints(diagram, diagram.edges[1]!, box) ?? [];
    expect(first[0]!.x).toBe(second[0]!.x);
  });
});

describe("分组框实际画多大", () => {
  const group = (id: string, x: number, y: number, w: number, h: number): DiagramBody["groups"][number] => ({ id, label: id, x, y, w, h });

  it("框按成员的实际包围盒画，四边用同一组留白——模型给多大都不影响", () => {
    const small = body([node("n1", 60, 160)], [], [group("g1", 20, 140, 900, 80)]);
    const loose = body([node("n1", 60, 160)], [], [group("g1", 0, 0, 2000, 1200)]);
    const size = boxes([["n1", { w: 132, h: 96 }]]);
    const tight = groupRects(small, size)[0]!;
    // n1 在 (60,160)、宽 132 高 96：左右各 16，顶留给标签 24，底 16
    expect(tight).toMatchObject({ x: 44, y: 136, w: 164, h: 136 });
    expect(groupRects(loose, size)[0], "存进去的框再大也不改变画出来的大小").toEqual(tight);
  });

  it("写了 group 归属的节点即使坐标在框外也拉进来；不在框里的不误收", () => {
    const diagram = body([{ ...node("n1", 60, 900), group: "g1" }, node("n2", 2000, 2000)], [], [group("g1", 20, 140, 900, 80)]);
    const [rect] = groupRects(diagram, boxes([["n1", { w: 132, h: 48 }], ["n2", { w: 132, h: 48 }]]));
    expect(rect?.y + rect?.h).toBe(900 + 48 + 16);
    expect(rect?.x + rect?.w, "离群的那个节点不该被这个框收走").toBeLessThan(2000);
  });

  it("锚点与成员一起平移时，框整体跟着走、尺寸不变", () => {
    const before = body([{ ...node("n1", 60, 160), group: "g1" }, { ...node("n2", 300, 180), group: "g1" }], [], [group("g1", 20, 140, 500, 100)]);
    const boxesForGroup = boxes([["n1", { w: 132, h: 48 }], ["n2", { w: 132, h: 48 }]]);
    const [original] = groupRects(before, boxesForGroup);
    const dx = 200;
    const dy = 120;
    const after = body([
      { ...node("n1", 60 + dx, 160 + dy), group: "g1" },
      { ...node("n2", 300 + dx, 180 + dy), group: "g1" }
    ], [], [group("g1", 20 + dx, 140 + dy, 500, 100)]);
    const [moved] = groupRects(after, boxesForGroup);
    expect(moved).toMatchObject({ x: original.x + dx, y: original.y + dy, w: original.w, h: original.h });
  });

  it("分组成员判据：坐标落在框内也算，渲染与拖动共用同一份", () => {
    const diagram = body([node("n-inside", 60, 160), { ...node("n-outside", 2000, 2000), group: "other" }], [], [group("g1", 20, 140, 500, 100)]);
    expect(groupMembers(diagram, diagram.groups[0]).map((item) => item.id)).toEqual(["n-inside"]);
  });

  it("空框与没有成员时原样保留（用户手动拖大的框不被缩小）", () => {
    const [rect] = groupRects(body([], [], [group("g1", 20, 140, 900, 300)]), new Map());
    expect(rect).toMatchObject({ x: 20, y: 140, w: 900, h: 300 });
  });
});

describe("包围盒与世界层", () => {
  it("空图没有包围盒，也没有世界层（调用方因此能退回默认视野）", () => {
    expect(boundsOf(body([]), new Map())).toBeNull();
    expect(worldSizeOf(body([]), new Map())).toEqual({ w: WORLD_MIN_W, h: WORLD_MIN_H });
  });

  it("分组框算进包围盒——它没有节点，但它是内容", () => {
    const diagram = body([], [], [{ id: "g", label: "服务", x: 10, y: 20, w: 500, h: 300 }]);
    expect(boundsOf(diagram, new Map())).toEqual({ minX: 10, minY: 20, maxX: 510, maxY: 320 });
  });

  it("节点往右下拖多远，世界层就长多大（左侧不扩：世界坐标没有负的那一侧）", () => {
    const size = worldSizeOf(body([node("a", 5000, 3000)]), boxes([["a", { w: NODE_W, h: NODE_H }]]));
    expect(size.w).toBeGreaterThanOrEqual(5000 + NODE_W);
    expect(size.h).toBeGreaterThanOrEqual(3000 + NODE_H);
    expect(worldSizeOf(body([node("a", -800, -900)]), new Map())).toEqual({ w: WORLD_MIN_W, h: WORLD_MIN_H });
  });
});

describe("视野：适应与锚点缩放", () => {
  it("没有视口尺寸时不动视野（首帧量不到容器，不该乱缩放）", () => {
    expect(fitView(body([node("a", 0, 0)]), new Map(), { w: 0, h: 0 })).toEqual(DEFAULT_VIEW);
    expect(fitView(body([]), new Map(), { w: 800, h: 600 })).toEqual(DEFAULT_VIEW);
  });

  it("三五个节点的小图不撑满整屏：适应缩放有上限", () => {
    const view = fitView(body([node("a", 0, 0), node("b", 200, 100)]), new Map(), { w: 1600, h: 1200 });
    expect(view.z).toBeLessThanOrEqual(1.2);
    expect(view.z).toBeGreaterThanOrEqual(ZOOM_MIN);
  });

  it("远处的内容能被缩到看得见：缩放夹在 [ZOOM_MIN, ZOOM_MAX] 内", () => {
    const view = fitView(body([node("a", 0, 0), node("b", 6000, 4000)]), new Map(), { w: 1000, h: 800 });
    expect(view.z).toBe(ZOOM_MIN);
  });

  it("以视口内那点为锚缩放：那点下面的世界坐标在缩放前后不动", () => {
    const view = { x: -120, y: -60, z: 1 };
    const anchor = { x: 300, y: 200 };
    const worldBefore = { x: (anchor.x - view.x) / view.z, y: (anchor.y - view.y) / view.z };
    const next = zoomAt(view, anchor, 1.5);
    expect(next.z).toBe(1.5);
    expect({ x: (anchor.x - next.x) / next.z, y: (anchor.y - next.y) / next.z }).toEqual(worldBefore);
  });

  it("已经夹到边界就原样交出同一个对象：不产生无意义的新视野", () => {
    const atMax = { x: 0, y: 0, z: ZOOM_MAX };
    expect(zoomAt(atMax, { x: 10, y: 10 }, 2)).toBe(atMax);
    const atMin = { x: 0, y: 0, z: ZOOM_MIN };
    expect(zoomAt(atMin, { x: 10, y: 10 }, 0.5)).toBe(atMin);
  });
});

describe("读数不许编", () => {
  it("坏时间串原样显示，不编一个时刻出来", () => {
    expect(relativeTime("刚刚还好好的")).toBe("刚刚还好好的");
    expect(versionTime("not-a-date")).toBe("not-a-date");
  });

  it("1 分钟内叫「刚刚」，之后按分/时/天递进，满 7 天换成绝对时间", () => {
    const at = (msAgo: number): string => new Date(Date.now() - msAgo).toISOString();
    expect(relativeTime(at(20_000))).toBe("刚刚");
    expect(relativeTime(at(5 * 60_000))).toBe("5 分钟前");
    expect(relativeTime(at(3 * 3_600_000))).toBe("3 小时前");
    expect(relativeTime(at(2 * 86_400_000))).toBe("2 天前");
    expect(versionTime(at(30 * 86_400_000))).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(relativeTime(at(30 * 86_400_000))).toBe(versionTime(at(30 * 86_400_000)));
  });

  it("图名里全是不能当文件名的字符时退回 diagram，不交出一个空文件名", () => {
    expect(safeFileName("  ???  ")).toBe("diagram");
    expect(safeFileName('a/b\\c:d*e?f"g<h>i|j k')).toBe("a-b-c-d-e-f-g-h-i-j-k");
  });

  it("模块节点没有角色小字就什么都不补；便签才补「便签」", () => {
    expect(subLineOf(node("m", 0, 0, "module"))).toBe("");
    expect(subLineOf(node("m", 0, 0, "module", "核心"))).toBe("核心");
    expect(subLineOf({ id: "n", kind: "note", label: "n", x: 0, y: 0, text: "正文" })).toBe("便签");
  });

  it("便签正文只露一行里的这么多字，多余的交给抽屉", () => {
    const preview = notePreview("  第一行\n  第二行   尾   ");
    expect(preview).toBe("第一行 第二行 尾");
    const long = notePreview(`${"字".repeat(50)}`);
    expect(long.length).toBe(43);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("边级可信度的说法只有一份", () => {
  it("词表与三档枚举对齐：新增一档而这里没补措辞就红", () => {
    expect(EDGE_ORIGINS).toEqual(Object.keys(ORIGIN_SHORT));
    for (const origin of EDGE_ORIGINS) expect(ORIGIN_SHORT[origin].length).toBeGreaterThan(0);
  });
});

describe("同向多条边合并", () => {
  const edgeOf = (id: string, from: string, to: string, origin: DiagramEdge["origin"]): DiagramEdge => ({ id, from, to, origin });

  it("同一对节点只留依据最强的一条，反向也合并成一条", () => {
    const diagram = body(
      [node("a", 60, 120), node("b", 60, 320)],
      [edgeOf("e1", "a", "b", "inferred"), edgeOf("e2", "a", "b", "static"), edgeOf("e3", "b", "a", "code")]
    );
    const clusters = edgeClusters(diagram);
    expect(clusters.size, "不分方向：互相依赖也只画一条").toBe(1);
    expect(clusters.get("e2")?.members.map((item) => item.id).sort()).toEqual(["e1", "e2", "e3"]);
    expect(clusters.get("e2")?.rep.id, "static 压过 code 与 inferred").toBe("e2");
  });

  it("几何只算代表边：并排贴着的几根线不见了", () => {
    const diagram = body(
      [node("a", 60, 120), node("b", 60, 320)],
      [edgeOf("e1", "a", "b", "inferred"), edgeOf("e2", "a", "b", "code")]
    );
    const layout = edgeGeometry(diagram, boxes([["a", { w: 132, h: 90 }], ["b", { w: 132, h: 90 }]]));
    expect([...layout.edges.keys()]).toEqual(["e2"]);
    expect(layout.marks).toEqual([]);
  });

  it("两条不同源的边汇入同一目标：共用一个端点，标成汇合点而不是交叉", () => {
    const diagram = body(
      [node("a", 60, 120), node("b", 400, 120), node("t", 200, 520)],
      [edgeOf("e1", "a", "t", "static"), edgeOf("e2", "b", "t", "static")]
    );
    const layout = edgeGeometry(diagram, boxes([["a", { w: 132, h: 90 }], ["b", { w: 132, h: 90 }], ["t", { w: 200, h: 80 }]]));
    const ends = [...layout.edges.values()].map((item) => item.points.at(-1)!);
    expect(ends[0], "同一侧进入的边共用边沿中点").toEqual(ends[1]);
    const merge = layout.marks.find((mark) => mark.kind === "merge");
    expect(merge?.count, "两条依赖在这里汇成一条主干").toBe(2);
  });
});
