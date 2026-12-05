import { describe, expect, it, vi } from "vitest";
import type { NotificationEvent } from "@media-track/workflow";
import { finishPatrol } from "./patrol-digest";

const notice: NotificationEvent = {
  id: "report", workflowRunId: "patrol", kind: "acquired", trigger: "scheduled",
  title: "巡检", body: "", createdAt: "2026-12-05T02:00:00.000Z",
  report: { titleName: "新剧", seasonLabel: null, status: "complete",
    lines: [], newlyObtained: ["S01E12"], realMissing: [] },
};

describe("daily patrol digest", () => {
  it("collects acquisitions after patrol, runs cleanup, then sends one combined push per account", async () => {
    const operations: string[] = [];
    const publish = vi.fn(async () => { operations.push("push"); });
    await finishPatrol({
      collect: async () => {
        operations.push("collect");
        return new Map([["account", [notice]]]);
      },
      cleanup: async () => {
        operations.push("cleanup");
        return new Map([["account", { titles: ["老电影"], days: 30 }]]);
      },
      publish,
    });
    expect(operations).toEqual(["collect", "cleanup", "push"]);
    expect(publish).toHaveBeenCalledExactlyOnceWith("account",
      "新增/补齐：\n新剧：S01E12\n\n满30天已清理：老电影（已释放网盘并归档记录）", notice);
  });

  it("supports cleanup alone and stays quiet when both stages are empty", async () => {
    const publish = vi.fn(async () => {});
    const collect = async () => new Map();
    await finishPatrol({ collect, cleanup: async () => new Map(), publish });
    expect(publish).not.toHaveBeenCalled();
    await finishPatrol({ collect, cleanup: async () => new Map([["account", { titles: ["电影"], days: 30 }]]), publish });
    expect(publish).toHaveBeenCalledExactlyOnceWith("account", "满30天已清理：电影（已释放网盘并归档记录）", undefined);
  });
});
