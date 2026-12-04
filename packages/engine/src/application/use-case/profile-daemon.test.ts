import { describe, expect, it } from "vitest";

import { pickRecent } from "./profile-daemon.js";

describe("画像整理的输入取舍", () => {
  it("预算够时全留，且保持时间顺序", () => {
    expect(pickRecent(["最早", "中间", "最新"], 100)).toEqual(["最早", "中间", "最新"]);
  });

  it("超预算时丢最旧的，保留最近的", () => {
    const questions = ["一".repeat(10), "二".repeat(10), "三".repeat(10)];
    const picked = pickRecent(questions, 25);
    expect(picked).toEqual(["二".repeat(10), "三".repeat(10)]);
  });

  it("最新一条就超预算时返回空，而不是塞半条", () => {
    expect(pickRecent(["长".repeat(50)], 10)).toEqual([]);
  });

  it("空输入返回空", () => {
    expect(pickRecent([], 100)).toEqual([]);
  });
});
