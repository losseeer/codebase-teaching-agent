import type { DiagramBody } from "@codebase-tutor/domain";
import { describe, expect, it } from "vitest";

import { bodyToMarkdown, bodyToMermaid, bodyToSvg, estimateText, type ExportInput } from "./diagramExport";
import type { NodeBoxes } from "./diagramView";

/** 导出是纯函数：尺寸与折行都由传入的 boxes 与 measure 决定，测试不碰 DOM。 */

const boxesOf = (entries: [string, number, number][]): NodeBoxes => new Map(entries.map(([id, w, h]) => [id, { w, h }]));

const body = (overrides: Partial<DiagramBody> = {}): DiagramBody => ({
  groups: [],
  nodes: [{ id: "a", kind: "module", label: "跳转服务", sub: "入口", x: 0, y: 0 }],
  edges: [],
  ...overrides
});

const input = (patch: Partial<ExportInput> = {}): ExportInput => ({
  name: "请求链路",
  body: body(),
  boxes: boxesOf([["a", 160, 56]]),
  ...patch
});

describe("SVG 导出", () => {
  it("尺寸按内容边界加页边与标题区算，不随世界层的 240 边距膨胀", () => {
    const artifact = bodyToSvg({ ...input(), measure: estimateText });
    expect(artifact.width).toBe(160 + 32 * 2);
    expect(artifact.height).toBe(64 + 56 + 32 * 2);
    expect(artifact.svg).toContain('viewBox="0 0 224 184"');
  });

  it("节点、边、分组与标题都在里面", () => {
    const artifact = bodyToSvg({
      ...input({
        body: body({
          groups: [{ id: "g", label: "接入层", x: -20, y: -20, w: 260, h: 140 }],
          nodes: [
            { id: "a", kind: "module", label: "跳转服务", x: 0, y: 0 },
            { id: "b", kind: "module", label: "事件消费", x: 300, y: 0 }
          ],
          edges: [{ id: "e", from: "a", to: "b", origin: "static", evidence: "import" }]
        })
      }),
      boxes: boxesOf([["a", 160, 56], ["b", 160, 56]]),
      measure: estimateText
    });
    expect(artifact.svg).toContain("跳转服务");
    expect(artifact.svg).toContain("事件消费");
    expect(artifact.svg).toContain("接入层");
    expect(artifact.svg).toContain("<path");
    expect(artifact.svg).toContain("marker-end=\"url(#arrow-static)\"");
    expect(artifact.svg, "标题与统计要写在图里").toContain("节点 2 · 依赖 1 · 分组 1");
    // 分组框按成员包围盒重算（左上 -16,-24），负坐标要被平移进来：32-(-16)=48、64+32-(-24)=120
    expect(artifact.svg, "负坐标要被平移进画布").toContain('transform="translate(48 120)"');
  });

  it("标签里的尖括号与引号被转义，不让导出文件结构坏掉", () => {
    const artifact = bodyToSvg({
      ...input({ body: body({ nodes: [{ id: "a", kind: "module", label: 'Employee<T> & "quoted"', x: 0, y: 0 }] }) }),
      measure: estimateText
    });
    expect(artifact.svg).toContain("Employee&lt;T&gt;");
    expect(artifact.svg).toContain("&amp;");
    expect(artifact.svg).toContain("&quot;quoted&quot;");
    expect(artifact.svg).not.toContain("<T>");
  });

  it("便签用虚线框，正文按行数上限截断", () => {
    const artifact = bodyToSvg({
      ...input({
        body: body({
          nodes: [{ id: "a", kind: "note", label: "待确认", x: 0, y: 0, text: "这段取数逻辑和产品文档对不上，需要问一下后端是不是有缓存兜底再决定要不要改；如果确实有缓存，还要确认缓存失效时会不会把旧的点击量算进新窗口，这一条会直接影响对账口径" }]
        })
      }),
      boxes: boxesOf([["a", 160, 96]]),
      measure: estimateText
    });
    expect(artifact.svg).toContain('stroke-dasharray="5 4"');
    expect(artifact.svg, "超出行数的文本以省略号收尾").toMatch(/…<\/text>/);
  });

  it("字体栈不带引号：属性值里的裸引号会让整份 SVG 打不开", () => {
    const artifact = bodyToSvg({ ...input(), measure: estimateText });
    expect(artifact.svg).not.toContain('"PingFang SC"');
    expect(artifact.svg).toContain('font-family="-apple-system, PingFang SC');
  });

  it("空图也导得出来，尺寸不为零", () => {
    const artifact = bodyToSvg({ name: "空图", body: { groups: [], nodes: [], edges: [] }, boxes: new Map(), measure: estimateText });
    expect(artifact.width).toBeGreaterThan(0);
    expect(artifact.height).toBeGreaterThan(0);
    expect(artifact.svg).toContain("空图");
  });

  it("inferred 的边靠颜色区分，不加虚线", () => {
    const artifact = bodyToSvg({
      ...input({
        body: body({
          nodes: [
            { id: "a", kind: "module", label: "A", x: 0, y: 0 },
            { id: "b", kind: "module", label: "B", x: 300, y: 0 }
          ],
          edges: [{ id: "e", from: "a", to: "b", origin: "inferred" }]
        })
      }),
      boxes: boxesOf([["a", 160, 56], ["b", 160, 56]]),
      measure: estimateText
    });
    expect(artifact.svg).toContain('stroke="#B45309"');
    expect(artifact.svg).not.toContain('stroke-dasharray="6 5"');
    expect(artifact.svg).toContain("url(#arrow-inferred)");
  });
});

describe("Mermaid 导出", () => {
  const mermaidBody = body({
    groups: [{ id: "g1", label: "接入层", x: 0, y: 0, w: 200, h: 120 }],
    nodes: [
      { id: "a", kind: "module", label: "跳转服务", sub: "入口", x: 0, y: 0, group: "g1" },
      { id: "b", kind: "module", label: '事件消费 "listener"', x: 300, y: 0 },
      { id: "c", kind: "note", label: "待确认", x: 300, y: 120 }
    ],
    edges: [
      { id: "e1", from: "a", to: "b", origin: "static" },
      { id: "e2", from: "b", to: "c", origin: "inferred" }
    ]
  });

  it("分组转 subgraph，组员在组内声明，组外节点在顶层", () => {
    const mmd = bodyToMermaid({ name: "图", body: mermaidBody, boxes: new Map() });
    expect(mmd.startsWith("flowchart LR")).toBe(true);
    expect(mmd).toContain('subgraph ng1["接入层"]');
    expect(mmd, "组员缩进在 subgraph 内").toContain('    na("跳转服务<br/>入口")');
    expect(mmd, "组外节点不缩进").toContain('  nb("事件消费 #quot;listener#quot;")');
    expect(mmd.match(/end/g)?.length).toBe(1);
  });

  it("边按 origin 分实线与虚线，并按序号着色", () => {
    const mmd = bodyToMermaid({ name: "图", body: mermaidBody, boxes: new Map() });
    expect(mmd).toContain("na --> nb");
    expect(mmd).toContain("nb -.-> nc");
    expect(mmd).toContain("linkStyle 0 stroke:#15803D");
    expect(mmd).toContain("linkStyle 1 stroke:#B45309");
    expect(mmd.match(/linkStyle/g)?.length).toBe(2);
  });

  it("便签用旁注形，与模块的圆角矩形区分", () => {
    const mmd = bodyToMermaid({ name: "图", body: mermaidBody, boxes: new Map() });
    expect(mmd).toContain('nc>"待确认"]');
    expect(mmd).toContain('nb("事件消费');
  });

  it("空图不崩，留一行注释", () => {
    const mmd = bodyToMermaid({ name: "空图", body: { groups: [], nodes: [], edges: [] }, boxes: new Map() });
    expect(mmd.startsWith("flowchart LR")).toBe(true);
    expect(mmd).toContain("空图：没有任何节点");
  });
});

describe("Markdown 导出", () => {
  it("三张表齐全，缺字段落破折号", () => {
    const md = bodyToMarkdown({
      name: "请求链路",
      body: body({
        groups: [{ id: "g", label: "接入层", x: 0, y: 0, w: 100, h: 100 }],
        nodes: [
          { id: "a", kind: "module", label: "跳转服务", sub: "入口", x: 0, y: 0, ref: "file:src/jump.ts", group: "g" },
          { id: "b", kind: "module", label: "事件消费", x: 300, y: 0 }
        ],
        edges: [{ id: "e", from: "a", to: "b", origin: "code", evidence: "调用" }]
      }),
      boxes: new Map()
    });
    expect(md).toContain("| 模块 | 类型 | 角色 | 依据 |");
    expect(md).toContain("| 从 | 到 | 依据 | 说明 |");
    expect(md).toContain("| 分组 | 成员 |");
    expect(md).toContain("file:src/jump.ts");
    expect(md).toContain("| 事件消费 | 模块 | — | — |");
    expect(md).toContain("| 跳转服务 | 事件消费 | code | — |");
    expect(md).toContain("| 接入层 | 跳转服务 |");
  });

  it("没有分组与便签时不出空表", () => {
    const md = bodyToMarkdown(input());
    expect(md).not.toContain("## 分组");
    expect(md).not.toContain("## 便签");
    expect(md).toContain("节点 1 · 依赖 0 · 分组 0");
  });

  it("单元格里的竖线被转义，表格不会被内容截断", () => {
    const md = bodyToMarkdown({ name: "图", body: body({ nodes: [{ id: "a", kind: "module", label: "a|b", x: 0, y: 0 }] }), boxes: new Map() });
    expect(md).toContain("a\\|b");
  });
});
