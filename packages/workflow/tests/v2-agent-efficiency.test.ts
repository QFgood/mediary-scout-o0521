import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { buildSandboxToolSet, runAcquisitionAgent } from "../src/acquisition-v2/agent-loop.js";
import { FakeResourceProviderV2 } from "../src/acquisition-v2/fake-provider.js";
import { TaskSandbox } from "../src/acquisition-v2/sandbox.js";
import { Storage115Simulator } from "../src/acquisition-v2/storage-115-simulator.js";

const usage = {
  inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: undefined, text: undefined, reasoning: undefined },
};
const tool = (name: string, input: unknown, step: number) => ({
  content: [{ type: "tool-call" as const, toolCallId: `c${step}`, toolName: name, input: JSON.stringify(input) }],
  finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
  usage,
  warnings: [],
});
const done = {
  content: [{ type: "text" as const, text: "done" }],
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage,
  warnings: [],
};

async function fixture(replace?: ConstructorParameters<typeof TaskSandbox>[0]["replace"]) {
  const candidates = Array.from({ length: 150 }, (_, i) => ({ id: `c${i}`, title: `Title ${i} S01E01` }));
  const { id, title } = candidates[149]!;
  const provider = { search: async (keyword: string) => ({
    id: "s1", keyword, candidates: [...candidates, { id, title }],
    prefilterScores: { c149: 0.99 },
  }) };
  const storage = new Storage115Simulator({ packs: { [id]: { files: [{ path: "Title.S01E01.mkv", sizeBytes: 9 }] } } });
  const stagingDirectoryId = await storage.createDirectory({ name: "staging", parentId: "root" });
  const season = await storage.createDirectory({ name: "Season 1", parentId: "root" });
  const sandbox = new TaskSandbox({
    provider, storage, stagingDirectoryId, targetSeasonDirectoryIds: { 1: season },
    need: ["S01E01"], ...(replace ? { replace } : {}),
  });
  return { sandbox, storage, stagingDirectoryId };
}

describe("acquisition model context and safe shortcuts", () => {
  it("caps and deduplicates search rows, keeps ranked candidates, and transfers a returned handle", async () => {
    const { sandbox } = await fixture();
    const snapshot = await sandbox.searchResources("Title");
    expect(snapshot.snapshot?.candidates).toHaveLength(60);
    const search = buildSandboxToolSet(sandbox).searchResources!;
    const result = await search.execute!({ keyword: "Title" }, { toolCallId: "search", messages: [] }) as {
      snapshotId: string; candidateCount: number; document: string;
    };
    expect(result.candidateCount).toBe(150);
    expect(result.document.match(/^\[c\d+\]/gm)).toHaveLength(60);
    expect(result.document).toMatch(/^\[c149\] Title 149/);
    expect(result.document).toContain("还有 90 条");
    expect(result).not.toHaveProperty("snapshot");
    await expect(sandbox.transferCandidate({ snapshotId: result.snapshotId, candidateId: "c149" }))
      .resolves.toMatchObject({ attempt: { status: "succeeded" } });
  });

  it("compacts old evidence in the actual model prompt without touching the latest two steps or the system", async () => {
    const { sandbox } = await fixture();
    await sandbox.primeRawSnapshot("Title");
    const actions = [
      ["viewResourceSnapshot", {}],
      ["searchResources", { keyword: "Title original" }],
      ["inspectStaging", {}],
      ["inspectTargetDir", { season: 1 }],
      ["inspectStaging", {}],
      ["inspectTargetDir", { season: 1 }],
    ] as const;
    let calls = 0;
    const model = new MockLanguageModelV3({ doGenerate: async ({ prompt }) => {
      expect(prompt.find(({ role }) => role === "system")?.content).toBe("Static system");
      if (calls === actions.length) {
        const outputs = new Map(prompt.flatMap((message) =>
          message.role === "tool" ? message.content.flatMap((part) =>
            part.type === "tool-result" ? [[part.toolCallId, part.output] as const] : []) : []));
        expect(outputs.get("c0")).toMatchObject({ type: "text", value: expect.stringContaining("关键词=Title") });
        expect(outputs.get("c1")).toMatchObject({ type: "text", value: expect.stringContaining("共 150 条") });
        expect(outputs.get("c2")).toMatchObject({ type: "text", value: expect.stringContaining("暂存") });
        expect(outputs.get("c3")).toMatchObject({ type: "text", value: expect.stringContaining("第 1 季") });
        expect(outputs.get("c4")).toEqual({ type: "json", value: [] });
        expect(outputs.get("c5")).toEqual({ type: "json", value: [] });
        expect(prompt.at(-1)?.role).toBe("user");
        expect(JSON.stringify(prompt.at(-1))).toContain("网盘调用提醒");
        return done;
      }
      const [name, args] = actions[calls]!;
      return tool(name, args, calls++);
    } });
    await runAcquisitionAgent({
      sandbox, model, system: "Static system", prompt: "Acquire Title",
      apiCallCount: () => calls === actions.length ? 250 : 0,
    });
    expect(model.doGenerateCalls).toHaveLength(7);
  });

  it("preserves the latest successful tree for each target season", async () => {
    const provider = new FakeResourceProviderV2();
    const storage = new Storage115Simulator({ packs: {} });
    const first = await storage.createDirectory({ name: "Season 1", parentId: "root" });
    const second = await storage.createDirectory({ name: "Season 2", parentId: "root" });
    const sandbox = new TaskSandbox({ provider, storage, targetSeasonDirectoryIds: { 1: first, 2: second } });
    const actions = [1, 2, 2, 2];
    let calls = 0;
    const model = new MockLanguageModelV3({ doGenerate: async ({ prompt }) => {
      if (calls < actions.length) return tool("inspectTargetDir", { season: actions[calls] }, calls++);
      const serialized = JSON.stringify(prompt);
      expect(serialized).toContain("已折叠历史目录树：第 2 季");
      expect(serialized).not.toContain("已折叠历史目录树：第 1 季");
      return done;
    } });
    await runAcquisitionAgent({ sandbox, model, system: "Static", prompt: "Inspect" });
    expect(model.doGenerateCalls).toHaveLength(5);
  });

  it("marks, discards and stops in the same model step after verified placement", async () => {
    const { sandbox, storage, stagingDirectoryId } = await fixture();
    await sandbox.primeRawSnapshot("Title");
    const transfer = await sandbox.transferCandidate({ snapshotId: "s1", candidateId: "c149" });
    const fileId = transfer.staging[0]!.id;
    await sandbox.moveToSeason({ moves: [{ season: 1, fileIds: [fileId] }] });
    const model = new MockLanguageModelV3({
      doGenerate: [tool("markObtained", { codes: ["S01E01"], discardStaging: true, finish: true }, 0), done],
    });
    const result = await runAcquisitionAgent({ sandbox, model, system: "Static", prompt: "Finalize" });
    expect(result.coverage).toMatchObject({ coverageMet: true, obtained: ["S01E01"] });
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(sandbox.stagingDiscarded()).toBe(true);
    await expect(storage.listTree({ directoryId: stagingDirectoryId })).rejects.toThrow();
    expect((await sandbox.inspectTargetDir({ season: 1 })).map(({ id }) => id)).toEqual([fileId]);
  });

  it("refuses combined finish before reportReplacement and keeps staging intact", async () => {
    const { sandbox } = await fixture({
      requestedEpisodes: ["S01E01"], hasMessages: true, untaggedMessages: 0,
      onReject: async () => undefined, onReport: async () => undefined,
    });
    const mark = buildSandboxToolSet(sandbox).markObtained!;
    await expect(mark.execute!({ codes: ["S01E01"], discardStaging: true, finish: true }, { toolCallId: "mark", messages: [] }))
      .resolves.toEqual({ error: expect.stringContaining("SANDBOX_REPORT_REQUIRED") });
    expect(sandbox.stagingDiscarded()).toBe(false);
  });

  it("does not replay pre-search titles when recovering from content filtering", async () => {
    const { sandbox } = await fixture();
    await sandbox.primeRawSnapshot("Title");
    let calls = 0;
    const model = new MockLanguageModelV3({ doGenerate: async ({ prompt, tools }) => {
      expect(prompt.find(({ role }) => role === "system")?.content).toBe("Static system");
      if (calls++ === 0) {
        expect(JSON.stringify(prompt)).toContain("Title 149");
        return tool("transferCandidate", { snapshotId: "s1", candidateId: "c149" }, 0);
      }
      if (calls === 2) return { ...done, finishReason: { unified: "content-filter", raw: "content-filter" } };
      expect(JSON.stringify(prompt)).not.toContain("Title 149");
      expect(JSON.stringify(prompt)).toContain("上一次回答被模型内容过滤中断");
      expect(tools?.map(({ name }) => name)).not.toContain("transferCandidate");
      return done;
    } });
    const result = await runAcquisitionAgent({
      sandbox, model, system: "Static system", prompt: "Acquire Title",
      prefetchedSnapshot: sandbox.viewResourceSnapshot().document,
    });
    expect(model.doGenerateCalls).toHaveLength(3);
    expect(result.hadError).toBe(true);
  });

  it("keeps the separate tools and refuses the combined shortcut in staging recovery", async () => {
    const { sandbox } = await fixture();
    const tools = buildSandboxToolSet(sandbox, { movie: false, stagingRecovery: true });
    expect(tools.searchResources).toBeUndefined();
    expect(tools.transferCandidate).toBeUndefined();
    expect(tools.finish).toBeDefined();
    expect(tools.discardStaging).toBeDefined();
    await expect(tools.markObtained!.execute!({ codes: ["S01E01"], discardStaging: true, finish: true }, { toolCallId: "mark", messages: [] }))
      .resolves.toEqual({ error: expect.stringContaining("SANDBOX_INVALID_WRAP_UP") });
    expect(sandbox.stagingDiscarded()).toBe(false);
  });
});
