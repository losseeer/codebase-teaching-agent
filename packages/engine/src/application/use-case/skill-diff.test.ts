import { describe, expect, it } from "vitest";

import { diffLines, hunksOf } from "./skill-diff.js";

describe("技能差异", () => {
  it("内容一致时没有差异行段", () => {
    const lines = ["a", "b", "c"];
    expect(hunksOf(diffLines(lines, [...lines]))).toEqual([]);
  });

  it("改一行：旧行标删、新行标增，两侧各留两行上下文", () => {
    const before = ["1", "2", "3", "旧", "5", "6", "7"];
    const after = ["1", "2", "3", "新", "5", "6", "7"];
    const hunks = hunksOf(diffLines(before, after));
    expect(hunks).toHaveLength(1);
    expect(hunks[0]!.map((line) => `${line.kind}:${line.text}`)).toEqual([
      "same:2", "same:3", "del:旧", "add:新", "same:5", "same:6"
    ]);
  });

  it("相隔很远的改动切成两段，不把中间整段带出来", () => {
    const before = Array.from({ length: 20 }, (_, index) => `line${index}`);
    const after = [...before];
    after[2] = "改这里";
    after[17] = "还有这里";
    const hunks = hunksOf(diffLines(before, after));
    expect(hunks).toHaveLength(2);
    expect(hunks[0]!.length, "只带前后各两行").toBeLessThanOrEqual(6);
  });
});
