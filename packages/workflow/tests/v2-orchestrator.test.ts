import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { runAcquisitionV2, selectPresearchKeyword } from "../src/acquisition-v2/orchestrator.js";
import type { ResourceProvider } from "../src/ports.js";
import type { ResourceSnapshot } from "../src/domain.js";
import { FakeStorageExecutor } from "../src/fakes.js";
import type { JevJudge, JevJudgeInput } from "../src/jev-judge.js";

const USAGE = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
} as const;

function emptySnapshot(keyword: string): ResourceSnapshot {
  return { id: "snap_empty", provider: "pansou", keyword, candidates: [], createdAt: "2026-06-14T00:00:00.000Z" };
}

/** A model that immediately reports no-coverage after one search, then stops. */
function searchThenReportModel() {
  let i = 0;
  const tool = (name: string, input: unknown) => ({
    content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: name, input: JSON.stringify(input) }],
    finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
    usage: USAGE,
    warnings: [],
  });
  return new MockLanguageModelV3({
    doGenerate: async () => {
      i += 1;
      // Keyword must reference the title (the new title-guard); "Show" is the target.
      if (i === 1) return tool("searchResources", { keyword: "Show" });
      if (i === 2) return tool("reportNoCoverage", { reason: "no candidates" });
      return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
    },
  });
}

describe("runAcquisitionV2 — composition root wiring real adapters + sandbox + task agent", () => {
  it("seeds a TV task with the missing-episode need and drives the loop", async () => {
    const searched: string[] = [];
    const provider: ResourceProvider = {
      search: async ({ keyword }) => {
        searched.push(keyword);
        return emptySnapshot(keyword);
      },
    };
    const executor = new FakeStorageExecutor({ directories: { staging: [], season: [] } });

    const result = await runAcquisitionV2({
      provider,
      executor,
      model: searchThenReportModel(),
      workflowRunId: "run-1",
      target: { kind: "tv", title: "Show", aliases: [], seasons: [1], missingEpisodes: ["S01E01", "S01E02"], qualityPreference: "1080p" },
      stagingDirectoryId: "staging",
      targetSeasonDirectoryIds: { 1: "season" },
    });

    // The need came from the missing episodes; nothing landed → honestly unmet.
    expect(result.coverage.missing).toEqual(["S01E01", "S01E02"]);
    expect(searched).toEqual(["Show"]); // the real provider was driven through the adapter
    // The persistable trace is assembled from the adapters: one (empty) snapshot
    // observed, no transfers, so no decisions.
    expect(result.outcome.resourceSnapshots.map((s) => s.id)).toEqual(["snap_empty"]);
    expect(result.outcome.transferAttempts).toEqual([]);
    expect(result.outcome.decisions).toEqual([]);
  });

  it("seeds a movie task with the MOVIE need", async () => {
    const provider: ResourceProvider = { search: async ({ keyword }) => emptySnapshot(keyword) };
    const executor = new FakeStorageExecutor({ directories: { staging: [], movie: [] } });

    const result = await runAcquisitionV2({
      provider,
      executor,
      model: searchThenReportModel(),
      workflowRunId: "run-2",
      target: { kind: "movie", title: "Some Film", aliases: [], year: 2025, qualityPreference: "1080p" },
      stagingDirectoryId: "staging",
      targetMovieDirectoryId: "movie",
    });

    expect(result.coverage.missing).toEqual(["MOVIE"]);
  });
});

describe("runAcquisitionV2 — raw snapshot pre-warming integration", () => {
  it.each([
    ["リコリス・リコイル Friends are thieves of time.", ["リコリス", "莉可丽丝：短篇动画", "  莉可丽丝  "], "莉可丽丝"],
    ["Some English Title", ["另一个较长的电影别名", "中文主译名", "English"], "中文主译名"],
    ["鉄拳てつけん", ["鉄拳・アニメ", "铁拳"], "铁拳"],
    ["原始中文片名", ["短片"], "原始中文片名"],
    ["Some English Title", ["Another Title", "カタカナ"], "Some English Title"],
  ] as const)("chooses a raw keyword for %s", (title, aliases, expected) => {
    expect(selectPresearchKeyword({ title, aliases: [...aliases] })).toBe(expected);
  });

  it.each(["alias hit", "fallback hit", "fallback unavailable"] as const)(
    "handles %s in code before the first model turn",
    async (scenario) => {
      const searches: string[] = [];
      const title = "リコリス Friends are thieves of time.";
      const alias = "莉可丽丝";
      const model = new MockLanguageModelV3({ doGenerate: async ({ prompt }) => {
        const user = JSON.stringify(prompt.find(({ role }) => role === "user"));
        if (scenario === "fallback unavailable") expect(user).not.toContain("Pre-searched candidates");
        else expect(user).toContain(scenario === "alias hit" ? "alias release" : "fallback release");
        return { content: [{ type: "text", text: "done" }], finishReason: { unified: "stop", raw: "stop" }, usage: USAGE, warnings: [] };
      } });
      await runAcquisitionV2({
        workflowRunId: "raw-alias", model, presearchRetryDelayMs: 0,
        target: { kind: "tv", title, aliases: [alias], seasons: [1], missingEpisodes: ["S01E01"], qualityPreference: "1080p" },
        stagingDirectoryId: "staging", targetSeasonDirectoryIds: { 1: "season" },
        executor: new FakeStorageExecutor({ directories: { staging: [], season: [] } }),
        provider: { search: async ({ keyword }) => {
          searches.push(keyword);
          if (keyword === title && scenario === "fallback unavailable") throw new Error("PanSou unavailable");
          const snapshot = { ...emptySnapshot(keyword), id: keyword === alias ? "alias" : "primary" };
          if ((keyword === alias && scenario === "alias hit") || (keyword === title && scenario === "fallback hit")) {
            snapshot.candidates.push({
              id: "raw-candidate", snapshotId: snapshot.id, index: 0, title: keyword === alias ? "alias release" : "fallback release",
              type: "115", source: "pansou", providerPayload: {},
            });
          }
          return snapshot;
        } },
      });
      expect(searches).toEqual(scenario === "alias hit" ? [alias] : [alias, title]);
      expect(model.doGenerateCalls).toHaveLength(1);
    },
  );

  it("primes raw snapshot before building prompt, snapshot visible to agent", async () => {
    const searches: string[] = [];
    const provider: ResourceProvider = {
      search: async ({ keyword }) => {
        searches.push(keyword);
        // 预热搜索裸标题 "铁拳教育",返回候选
        if (keyword === "铁拳教育") {
          return {
            id: "snap_raw",
            provider: "pansou",
            keyword,
            candidates: [
              { id: "c1", snapshotId: "snap_raw", index: 0, title: "铁拳教育 S01", type: "115", source: "pansou", providerPayload: {} },
              { id: "c2", snapshotId: "snap_raw", index: 1, title: "铁拳教育 全集", type: "115", source: "pansou", providerPayload: {} },
            ],
            createdAt: "2026-06-29T00:00:00.000Z",
          };
        }
        return emptySnapshot(keyword);
      },
    };
    const executor = new FakeStorageExecutor({ directories: { staging: [], season: [] } });

    const model = new MockLanguageModelV3({
      doGenerate: async ({ prompt }) => {
        const system = JSON.stringify(prompt.find((part) => part.role === "system"));
        const user = JSON.stringify(prompt.find((part) => part.role === "user"));
        expect(system).not.toContain("RAW SNAPSHOT");
        expect(user).toContain("2 candidates");
        expect(user).toContain("[s1-1] 铁拳教育 S01");
        expect(user).toContain("[s1-2] 铁拳教育 全集");
        return {
          content: [{ type: "tool-call" as const, toolCallId: "c2", toolName: "reportNoCoverage", input: JSON.stringify({ reason: "test" }) }],
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
          usage: USAGE,
          warnings: [],
        };
      },
    });

    const result = await runAcquisitionV2({
      provider,
      executor,
      model,
      workflowRunId: "run-prime",
      target: { kind: "tv", title: "铁拳教育", aliases: [], seasons: [1], missingEpisodes: ["S01E01"], qualityPreference: "1080p" },
      stagingDirectoryId: "staging",
      targetSeasonDirectoryIds: { 1: "season" },
    });

    // 预热搜索应该发生在 agent loop 之前
    expect(searches[0]).toBe("铁拳教育"); // 第一次搜索是预热
    expect(result.steps).toBe(1); // candidates arrived without a tool round-trip
    // 预热的 snapshot 应该在 outcome 中
    expect(result.outcome.resourceSnapshots.some((s) => s.id === "snap_raw")).toBe(true);
  });

  it("gracefully degrades when pre-warming fails — workflow does not crash", async () => {
    let callCount = 0;
    const provider: ResourceProvider = {
      search: async ({ keyword }) => {
        callCount += 1;
        // 预热首搜 + 退避重试(各一次)都抛错,模拟 provider 持续故障。
        // 预搜现在会退避重试一次(源头自愈),所以「预热彻底失败」= 连挂两次。
        if (callCount <= 2) {
          throw new Error("Provider unavailable");
        }
        // 后续 agent 自己搜索时正常返回
        return emptySnapshot(keyword);
      },
    };
    const executor = new FakeStorageExecutor({ directories: { staging: [], season: [] } });

    const result = await runAcquisitionV2({
      provider,
      executor,
      model: searchThenReportModel(),
      workflowRunId: "run-degrade",
      target: { kind: "tv", title: "Show", aliases: [], seasons: [1], missingEpisodes: ["S01E01"], qualityPreference: "1080p" },
      stagingDirectoryId: "staging",
      targetSeasonDirectoryIds: { 1: "season" },
      presearchRetryDelayMs: 0,
    });

    // 工作流应该成功完成(虽然没有预热)
    expect(result.coverage.missing).toEqual(["S01E01"]);
    // 预热尝试了两次(首搜 + 重试),agent 自己也搜索了
    expect(callCount).toBeGreaterThanOrEqual(3);
  });

  it("movie task also gets raw snapshot pre-warming", async () => {
    const searches: string[] = [];
    const provider: ResourceProvider = {
      search: async ({ keyword }) => {
        searches.push(keyword);
        if (keyword === "流浪地球") {
          return {
            id: "snap_movie_raw",
            provider: "pansou",
            keyword,
            candidates: [{ id: "m1", snapshotId: "snap_movie_raw", index: 0, title: "流浪地球 4K", type: "115", source: "pansou", providerPayload: {} }],
            createdAt: "2026-06-29T00:00:00.000Z",
          };
        }
        return emptySnapshot(keyword);
      },
    };
    const executor = new FakeStorageExecutor({ directories: { staging: [], movie: [] } });

    let promptChecked = false;
    const model = new MockLanguageModelV3({
      doGenerate: async ({ prompt }) => {
        if (!promptChecked) {
          const user = JSON.stringify(prompt.find((part) => part.role === "user"));
          expect(user).toContain("1 candidates");
          expect(user).toMatch(/RAW SNAPSHOT|活期文档/);
          promptChecked = true;
        }
        return {
          content: [{ type: "tool-call" as const, toolCallId: "c1", toolName: "reportNoCoverage", input: JSON.stringify({ reason: "test" }) }],
          finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const },
          usage: USAGE,
          warnings: [],
        };
      },
    });

    await runAcquisitionV2({
      provider,
      executor,
      model,
      workflowRunId: "run-movie-prime",
      target: { kind: "movie", title: "流浪地球", aliases: [], year: 2019, qualityPreference: "4K" },
      stagingDirectoryId: "staging",
      targetMovieDirectoryId: "movie",
    });

    expect(searches[0]).toBe("流浪地球"); // 预热
    expect(promptChecked).toBe(true);
  });

  it("auditEvents surface from sandbox through orchestrator (病4)", async () => {
    const provider: ResourceProvider = { search: async ({ keyword }) => emptySnapshot(keyword) };
    const executor = new FakeStorageExecutor({ directories: { staging: [], season: [] } });

    const result = await runAcquisitionV2({
      provider,
      executor,
      model: searchThenReportModel(),
      workflowRunId: "test-audit",
      target: {
        kind: "tv",
        title: "Show",
        aliases: [],
        seasons: [1],
        missingEpisodes: ["S01E01"],
        qualityPreference: "high",
      },
      stagingDirectoryId: "staging_dir",
      targetSeasonDirectoryIds: { 1: "season1_dir" },
    });

    // The agent searches "Show" which was pre-warmed, hitting dedup → search_dedup event.
    // This proves audit events flow from sandbox → orchestrator → workflow → bridge.
    expect(result.auditEvents.some((e) => e.type === "search_dedup")).toBe(true);
    expect(result.auditEvents[0]?.message).toContain("重复搜索");
  });
});

describe("runAcquisitionV2 — Jev prefilter wiring", () => {
  function twoCandidateProvider(): ResourceProvider {
    return {
      search: async ({ keyword }) => ({
        id: `snap_${keyword}`, provider: "pansou", keyword, createdAt: "2026-09-19T00:00:00.000Z",
        candidates: [
          { id: `${keyword}_a`, snapshotId: `snap_${keyword}`, index: 0, title: "铁拳教育 S01", type: "115", source: "pansou", providerPayload: {} },
          { id: `${keyword}_b`, snapshotId: `snap_${keyword}`, index: 1, title: "无敌少侠 全4季", type: "115", source: "pansou", providerPayload: {} },
        ],
      }),
    };
  }
  function viewThenSearchThenReportModel() {
    let i = 0;
    const tool = (name: string, input: unknown) => ({
      content: [{ type: "tool-call" as const, toolCallId: `c${i}`, toolName: name, input: JSON.stringify(input) }],
      finishReason: { unified: "tool-calls" as const, raw: "tool-calls" as const }, usage: USAGE, warnings: [],
    });
    return new MockLanguageModelV3({
      doGenerate: async () => {
        i += 1;
        if (i === 1) return tool("viewResourceSnapshot", {});
        if (i === 2) return tool("searchResources", { keyword: "铁拳教育 全集" });
        if (i === 3) return tool("reportNoCoverage", { reason: "test" });
        return { content: [{ type: "text" as const, text: "done" }], finishReason: { unified: "stop" as const, raw: "stop" as const }, usage: USAGE, warnings: [] };
      },
    });
  }

  it("filters BOTH the pre-warm search and the agent's searchResources through the judge, with the tv target", async () => {
    const seen: JevJudgeInput[] = [];
    const jevJudge: JevJudge = {
      judgeCandidates: async (input) => {
        seen.push(input);
        return { scores: Object.fromEntries(input.candidates.map((c) => [c.id, c.title.startsWith("铁拳") ? 0.95 : 0.05])), model: "m" };
      },
    };
    const result = await runAcquisitionV2({
      provider: twoCandidateProvider(), executor: new FakeStorageExecutor({ directories: { staging: [], season: [] } }),
      model: viewThenSearchThenReportModel(), workflowRunId: "run-jev",
      target: { kind: "tv", title: "铁拳教育", aliases: ["Iron Fist"], year: 2024, seasons: [1], missingEpisodes: ["S01E01"], qualityPreference: "1080p" },
      stagingDirectoryId: "staging", targetSeasonDirectoryIds: { 1: "season" },
      jevJudge,
    });
    expect(seen).toHaveLength(2); // pre-warm + agent search
    // The tv year must reach the judge — its 「早2年及以上判否」 rule is dormant without it.
    expect(seen[0]!.target).toEqual({ kind: "tv", title: "铁拳教育", aliases: ["Iron Fist"], year: 2024 });
    expect(result.outcome.resourceSnapshots).toHaveLength(2);
    for (const snap of result.outcome.resourceSnapshots) {
      expect(snap.candidates.map((c) => c.title)).toEqual(["铁拳教育 S01"]);
      expect(snap.prefilter?.status).toBe("applied");
      expect(snap.prefilter?.dropped).toHaveLength(1);
    }
  });

  it("without jevJudge the provider is used bare (no prefilter metadata)", async () => {
    const result = await runAcquisitionV2({
      provider: twoCandidateProvider(), executor: new FakeStorageExecutor({ directories: { staging: [], season: [] } }),
      model: viewThenSearchThenReportModel(), workflowRunId: "run-nojev",
      target: { kind: "tv", title: "铁拳教育", aliases: [], seasons: [1], missingEpisodes: ["S01E01"], qualityPreference: "1080p" },
      stagingDirectoryId: "staging", targetSeasonDirectoryIds: { 1: "season" },
    });
    for (const snap of result.outcome.resourceSnapshots) {
      expect(snap.candidates).toHaveLength(2);
      expect(snap.prefilter).toBeUndefined();
    }
  });

  it("movie target passes kind=movie and year to the judge", async () => {
    const seen: JevJudgeInput[] = [];
    const jevJudge: JevJudge = { judgeCandidates: async (input) => { seen.push(input); return { scores: {}, model: "m" }; } };
    await runAcquisitionV2({
      provider: twoCandidateProvider(), executor: new FakeStorageExecutor({ directories: { staging: [], movie: [] } }),
      model: viewThenSearchThenReportModel(), workflowRunId: "run-jev-movie",
      target: { kind: "movie", title: "沙丘", aliases: ["Dune"], year: 2021, qualityPreference: "4K" },
      stagingDirectoryId: "staging", targetMovieDirectoryId: "movie",
      jevJudge,
    });
    expect(seen).toHaveLength(2); // pre-warm + agent search
    for (const call of seen) expect(call.target).toEqual({ kind: "movie", title: "沙丘", aliases: ["Dune"], year: 2021 });
  });

  it("a year of 0 (unknown release year) never reaches the judge", async () => {
    const seen: JevJudgeInput[] = [];
    const jevJudge: JevJudge = { judgeCandidates: async (input) => { seen.push(input); return { scores: {}, model: "m" }; } };
    await runAcquisitionV2({
      provider: twoCandidateProvider(), executor: new FakeStorageExecutor({ directories: { staging: [], movie: [] } }),
      model: viewThenSearchThenReportModel(), workflowRunId: "run-jev-year0",
      target: { kind: "movie", title: "沙丘", aliases: ["Dune"], year: 0, qualityPreference: "4K" },
      stagingDirectoryId: "staging", targetMovieDirectoryId: "movie",
      jevJudge,
    });
    // year 0 would trip the year rule against every dated candidate. Pin the call
    // count too: without it, seen[0] could be an unrelated call and the ! would hide
    // an empty array entirely.
    expect(seen).toHaveLength(2);
    for (const call of seen) {
      expect(call.target).toEqual({ kind: "movie", title: "沙丘", aliases: ["Dune"] });
      expect("year" in call.target).toBe(false);
    }
  });
});
