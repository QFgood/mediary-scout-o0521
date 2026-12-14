import { MockLanguageModelV3 } from "ai/test";
import { runMovieAcquisitionV2 } from "../src/movie-workflow-v2.js";
import { describe, expect, it } from "vitest";
import { QuarkStorageExecutor } from "../src/index.js";
import type { ResourceCandidate } from "../src/index.js";

/**
 * A fake QuarkCookieClient: an in-memory tree of dirs/files keyed by fid, plus a
 * scripted share for transfer. Records the call sequence so transfer's
 * token→detail→save→poll order can be asserted.
 */
interface FakeFile {
  fid: string;
  file_name: string;
  dir: boolean;
  size: number;
  pdir_fid: string;
}

function makeFakeClient(opts?: {
  share?: { items: Array<{ fid: string; share_fid_token: string; file_name: string; dir: boolean; size: number }> };
  shareTokenError?: Error;
  saveReceipt?: string[];
}) {
  const files = new Map<string, FakeFile>();
  const calls: string[] = [];
  let nextId = 1;
  // seed the write-scope root + a staging dir under it
  files.set("ROOT", { fid: "ROOT", file_name: "media-track", dir: true, size: 0, pdir_fid: "0" });
  files.set("STAGE", { fid: "STAGE", file_name: "Movie (2020)", dir: true, size: 0, pdir_fid: "ROOT" });

  const client = {
    async listItems({ directoryId }: { directoryId: string }) {
      calls.push(`listItems:${directoryId}`);
      return [...files.values()]
        .filter((f) => f.pdir_fid === directoryId)
        .map((f) => ({ fid: f.fid, file_name: f.file_name, dir: f.dir, size: f.size }));
    },
    async getFileInfo(fid: string) {
      const f = files.get(fid);
      if (!f) throw new Error(`no such fid ${fid}`);
      return { fid: f.fid, file_name: f.file_name, pdir_fid: f.pdir_fid, dir: f.dir };
    },
    async createFolder({ name, parentId }: { name: string; parentId: string }) {
      const fid = `dir_${nextId++}`;
      files.set(fid, { fid, file_name: name, dir: true, size: 0, pdir_fid: parentId });
      return fid;
    },
    async getShareToken() {
      calls.push("getShareToken");
      if (opts?.shareTokenError) throw opts.shareTokenError;
      return "STOKEN";
    },
    async listShareDetail() {
      calls.push("listShareDetail");
      return opts?.share?.items ?? [];
    },
    async saveShare({ to_pdir_fid }: { to_pdir_fid: string }) {
      calls.push(`saveShare:${to_pdir_fid}`);
      // materialize the share's files into the destination dir
      for (const item of opts?.share?.items ?? []) {
        files.set(item.fid, {
          fid: item.fid,
          file_name: item.file_name,
          dir: item.dir,
          size: item.size,
          pdir_fid: to_pdir_fid,
        });
      }
      return "TASK1";
    },
    async pollTask(_id: string, options?: { onSaved?: (ids: string[]) => void }) {
      calls.push("pollTask");
      if (opts?.saveReceipt) options?.onSaved?.(opts.saveReceipt);
      return true;
    },
    async deleteFiles(fids: string[]) {
      calls.push(`deleteFiles:${fids.join(",")}`);
      for (const fid of fids) files.delete(fid);
    },
    async moveFiles({ fids, to }: { fids: string[]; to: string }) {
      calls.push(`moveFiles:${fids.join(",")}->${to}`);
      for (const fid of fids) {
        const f = files.get(fid);
        if (f) f.pdir_fid = to;
      }
    },
    async renameFile({ fid, name }: { fid: string; name: string }) {
      calls.push(`renameFile:${fid}=${name}`);
      const f = files.get(fid);
      if (f) f.file_name = name;
    },
  };
  return { client, files, calls };
}

function quarkExecutor(client: unknown, files?: Map<string, FakeFile>) {
  return new QuarkStorageExecutor({
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    client: client as any,
    writeScopeDirectoryIds: ["ROOT"],
    minVideoSizeBytes: 1,
  });
}

function shareCandidate(url: string, password = ""): ResourceCandidate {
  return {
    id: "cand_1",
    snapshotId: "snap_1",
    index: 0,
    title: "Movie 2020",
    type: "manual",
    source: "pansou",
    providerPayload: { url, password },
  };
}

describe("QuarkStorageExecutor", () => {
  it("records task-confirmed IDs and excludes preexisting files and unrelated uploads", async () => {
    const { client, files } = makeFakeClient({
      share: { items: [
        { fid: "saved", share_fid_token: "t1", file_name: "movie.mkv", dir: false, size: 500 },
        { fid: "unconfirmed", share_fid_token: "t2", file_name: "other.mkv", dir: false, size: 500 },
      ] },
      saveReceipt: ["saved", "existing", "ROOT"],
    });
    files.set("existing", { fid: "existing", file_name: "personal.mkv", dir: false, size: 500, pdir_fid: "STAGE" });
    const attempt = await quarkExecutor(client).transfer({
      workflowRunId: "retention", directoryId: "STAGE", candidate: shareCandidate("https://pan.quark.cn/s/abc123"),
    });
    expect(attempt.materializedFileIds).toEqual(["saved", "unconfirmed"]);
    expect(attempt.quarkSaveReceipt).toEqual({ fileIds: ["saved"], acquiredAt: expect.any(String) });
  });

  it("transfer runs token→detail→save→poll and reports the materialized file", async () => {
    const { client, calls } = makeFakeClient({
      share: { items: [{ fid: "shared_mkv", share_fid_token: "t1", file_name: "Movie.2020.1080p.mkv", dir: false, size: 5_000_000_000 }] },
    });
    const exec = quarkExecutor(client);

    const attempt = await exec.transfer({
      workflowRunId: "run_1",
      directoryId: "STAGE",
      candidate: shareCandidate("https://pan.quark.cn/s/abc123", "pw"),
    });

    expect(calls).toEqual(
      expect.arrayContaining(["getShareToken", "listShareDetail", "saveShare:STAGE", "pollTask"]),
    );
    // order: token before detail before save before poll
    expect(calls.indexOf("getShareToken")).toBeLessThan(calls.indexOf("listShareDetail"));
    expect(calls.indexOf("listShareDetail")).toBeLessThan(calls.indexOf("saveShare:STAGE"));
    expect(calls.indexOf("saveShare:STAGE")).toBeLessThan(calls.indexOf("pollTask"));
    expect(attempt.status).toBe("succeeded");
    expect(attempt.materializedFileIds).toEqual(["shared_mkv"]);
    expect(attempt.workflowRunId).toBe("run_1");
    expect(attempt.candidateId).toBe("cand_1");
  });

  it("transfer fails loud (status failed) on a dead share, never silent success", async () => {
    const { client } = makeFakeClient({ shareTokenError: new Error("QUARK_SHARE_TOKEN_FAILED: code=41006 分享不存在") });
    const exec = quarkExecutor(client);

    const attempt = await exec.transfer({
      workflowRunId: "run_1",
      directoryId: "STAGE",
      candidate: shareCandidate("https://pan.quark.cn/s/dead"),
    });

    expect(attempt.status).toBe("failed");
    expect(attempt.providerMessage).toContain("分享不存在");
    expect(attempt.materializedFileIds).toEqual([]);
  });

  it("transfer THROWS QUARK_NO_MAGNET for a magnet candidate", async () => {
    const { client } = makeFakeClient();
    const exec = quarkExecutor(client);
    const magnet: ResourceCandidate = { ...shareCandidate("magnet:?xt=urn:btih:deadbeef"), type: "magnet" };

    await expect(
      exec.transfer({ workflowRunId: "run_1", directoryId: "STAGE", candidate: magnet }),
    ).rejects.toThrow("QUARK_NO_MAGNET");
  });

  it("listVideoFiles filters to videos and parses episode codes", async () => {
    const { client, files } = makeFakeClient();
    files.set("v1", { fid: "v1", file_name: "Show.S01E03.1080p.mkv", dir: false, size: 2_000_000_000, pdir_fid: "STAGE" });
    files.set("v2", { fid: "v2", file_name: "poster.jpg", dir: false, size: 100, pdir_fid: "STAGE" });
    files.set("v3", { fid: "v3", file_name: "Movie.2020.mp4", dir: false, size: 3_000_000_000, pdir_fid: "STAGE" });
    const exec = quarkExecutor(client);

    const videos = await exec.listVideoFiles("STAGE");
    expect(videos.map((v) => v.name).sort()).toEqual(["Movie.2020.mp4", "Show.S01E03.1080p.mkv"]);
    const ep = videos.find((v) => v.name.includes("S01E03"));
    expect(ep?.episodeCode).toBe("S01E03");
    const movie = videos.find((v) => v.name.includes("Movie"));
    expect(movie?.episodeCode).toBeNull();
  });

  it("createDirectory is find-or-create (reuses a same-named dir)", async () => {
    const { client, files } = makeFakeClient();
    files.set("existing", { fid: "existing", file_name: "Season 1", dir: true, size: 0, pdir_fid: "ROOT" });
    const exec = quarkExecutor(client);

    await expect(exec.createDirectory({ name: "Season 1", parentId: "ROOT" })).resolves.toBe("existing");
    await expect(exec.createDirectory({ name: "Season 2", parentId: "ROOT" })).resolves.toMatch(/^dir_/);
  });

  it("removeDirectory refuses a write-scope root (safety)", async () => {
    const { client } = makeFakeClient();
    const exec = quarkExecutor(client);
    await expect(exec.removeDirectory("ROOT")).rejects.toThrow(/SAFETY_VIOLATION/);
  });

  it("write-scope guard walks pdir_fid up and rejects a dir outside scope", async () => {
    const { client, files } = makeFakeClient();
    // a dir whose ancestry never reaches ROOT
    files.set("OUT", { fid: "OUT", file_name: "elsewhere", dir: true, size: 0, pdir_fid: "0" });
    const exec = quarkExecutor(client);
    await expect(exec.moveFiles({ fileIds: ["x"], targetDirectoryId: "OUT" })).rejects.toThrow(
      /WRITE_SCOPE_VIOLATION/,
    );
  });

  it("moveFiles into an in-scope staging dir succeeds", async () => {
    const { client, files, calls } = makeFakeClient();
    files.set("f9", { fid: "f9", file_name: "x.mkv", dir: false, size: 9, pdir_fid: "ROOT" });
    const exec = quarkExecutor(client);
    await expect(exec.moveFiles({ fileIds: ["f9"], targetDirectoryId: "STAGE" })).resolves.toEqual({
      moved: ["f9"],
    });
    expect(calls).toContain("moveFiles:f9->STAGE");
  });
  it("deleteFiles deletes a subtitle (non-video) file inside the staging dir", async () => {
    const { client, files, calls } = makeFakeClient();
    files.set("sub1", { fid: "sub1", file_name: "多余字幕.srt", dir: false, size: 77944, pdir_fid: "STAGE" });
    const exec = quarkExecutor(client);
    await expect(exec.deleteFiles({ directoryId: "STAGE", fileIds: ["sub1"] })).resolves.toEqual({
      deleted: ["sub1"],
    });
    expect(calls).toContain("deleteFiles:sub1");
  });

  it("deleteFiles still refuses ids that are nowhere in the directory tree", async () => {
    const { client, files, calls } = makeFakeClient();
    files.set("sub1", { fid: "sub1", file_name: "多余字幕.srt", dir: false, size: 77944, pdir_fid: "STAGE" });
    const exec = quarkExecutor(client);
    await expect(exec.deleteFiles({ directoryId: "STAGE", fileIds: ["ghost"] })).rejects.toThrow(
      /SAFETY_VIOLATION/,
    );
    expect(calls.filter((c) => c.startsWith("deleteFiles:"))).toEqual([]);
  });
});

const movieTarget = { title: "饥饿游戏：收获日出", aliases: ["Sunrise on the Reaping"], year: 2026 };
const trial = (file_name: string, dir = false) => ({ fid: "new", share_fid_token: "t", file_name, dir, size: 500 });
const transferMovie = {
  workflowRunId: "movie", directoryId: "STAGE", candidate: shareCandidate("https://pan.quark.cn/s/abc123"), movieTarget,
};

describe("Quark movie trial saves", () => {
  it.each(["极限职业.mkv", "H涩会 1-2合集", "饥饿游戏：收获日出 (1998).mp4"])("blocks %s before save", async name => {
    const { client, calls } = makeFakeClient({ share: { items: [trial(name, !name.includes("."))] } });
    const result = await quarkExecutor(client).transfer(transferMovie);
    expect(result).toMatchObject({ status: "failed", providerMessage: expect.stringContaining("QUARK_SHARE_MISMATCH") });
    expect(calls.filter(c => c.startsWith("saveShare"))).toHaveLength(0);
  });

  it.each(["HDTC中英双字.mkv", "4K", "REMUX", "正片", "Sunrise.on.the.Reaping.2026.mkv"])("allows %s", async name => {
    const { client, calls } = makeFakeClient({ share: { items: [trial(name)] } });
    await quarkExecutor(client).transfer(transferMovie);
    expect(calls).toContain("saveShare:STAGE");
  });

  it("looks through an anonymous root folder", async () => {
    const { client, calls } = makeFakeClient();
    let first = true;
    client.listShareDetail = async () => {
      if (!first) return [trial("极限职业.mp4")];
      first = false;
      return [trial("4K", true)];
    };
    await quarkExecutor(client).transfer(transferMovie);
    expect(calls).not.toContain("saveShare:STAGE");
  });

  it("can roll back a wrapper even if the post-save read fails", async () => {
    const { client, files } = makeFakeClient({ share: { items: [trial("收获日出", true)] }, saveReceipt: ["new"] });
    const list = client.listItems;
    let failed = false;
    client.listItems = async input => {
      if (files.has("new") && !failed) { failed = true; throw new Error("offline"); }
      return list(input);
    };
    let rollback: (() => Promise<void>) | undefined;
    await expect(quarkExecutor(client).transfer({ ...transferMovie, movieTarget: { ...movieTarget, aliases: ["收获日出"] },
      onMovieSave: fn => { rollback = fn; },
    })).rejects.toThrow("offline");
    await rollback!();
    expect(files.has("new")).toBe(false);
  });

  it("reclaims only the lifted contents of a verified wrapper after flattenMovie", async () => {
    const { client, files, calls } = makeFakeClient({
      share: { items: [trial("Sunrise.on.the.Reaping", true)] }, saveReceipt: ["new"],
    });
    files.set("lifted", { fid: "lifted", file_name: "正片.mkv", pdir_fid: "new", dir: false, size: 500 });
    const exec = quarkExecutor(client);
    let rollback: (() => Promise<void>) | undefined;
    await exec.transfer({ ...transferMovie, onMovieSave: fn => { rollback = fn; } });
    await exec.moveFiles({ fileIds: ["lifted"], targetDirectoryId: "STAGE" });
    await exec.removeDirectory("new");
    files.set("mine", { fid: "mine", file_name: "个人.mkv", pdir_fid: "STAGE", dir: false, size: 500 });
    await rollback!();
    expect(calls.filter(c => c.startsWith("deleteFiles:"))).toEqual(["deleteFiles:new", "deleteFiles:lifted"]);
    expect(files.has("mine")).toBe(true);
  });

  it("does not infer ownership from a directory diff when Quark omits the receipt", async () => {
    const { client, calls } = makeFakeClient({ share: { items: [trial("正片.mkv")] } });
    let rollback: (() => Promise<void>) | undefined;
    await quarkExecutor(client).transfer({ ...transferMovie, onMovieSave: fn => { rollback = fn; } });
    await rollback!();
    expect(calls).toContain("saveShare:STAGE");
    expect(calls.some(call => call.startsWith("deleteFiles:"))).toBe(false);
  });

  it.each(["unmarked", "unreported", "accepted", "replaced", "second"])("rolls back only receipt-owned, unconfirmed transfers (%s)", async mode => {
    const share = { items: [trial("正片.mkv"), { ...trial("4K.mkv"), fid: "concurrent" }] };
    const saveReceipt = ["old", "new", "ROOT", "STAGE"];
    const { client, files, calls } = makeFakeClient({ share, saveReceipt });
    const candidates = [transferMovie.candidate];
    if (mode === "second") {
      candidates.push({ ...shareCandidate("https://pan.quark.cn/s/second"), index: 1, title: "Movie 2020 4K", id: "cand_2" });
      const poll = client.pollTask;
      client.pollTask = async (id, options) => {
        await poll(id, options);
        share.items = [{ ...trial("Original.2020.4K.mkv"), fid: "better" }];
        saveReceipt.splice(0, saveReceipt.length, "better");
        return true;
      };
    }
    files.set("old", { fid: "old", file_name: "old.mkv", dir: false, size: 500, pdir_fid: "STAGE" });
    const replace = mode === "unreported" || mode === "replaced";
    const accepted = mode === "accepted" || mode === "replaced";
    const steps = [
      ...(replace ? [{ tool: "rejectCurrentSource", args: { rejections: [{ episode: "MOVIE", fileIds: ["old"] }], reason: "错误版本" } }] : []),
      { tool: "searchResources", args: { keyword: "Movie" } },
      { tool: "transferCandidate", args: { candidateId: "s1-1", snapshotId: "s1" } },
      ...(mode === "second" ? [{ tool: "transferCandidate", args: { candidateId: "s1-2", snapshotId: "s1" } }] : []),
      ...(mode === "unmarked" ? [] : [{ tool: "markObtained", args: { codes: ["MOVIE"],
        ...(mode === "second" ? { candidateId: "s1-2" } : {}),
      } }]),
      ...(mode === "replaced" ? [{ tool: "reportReplacement", args: { results: [{
        episode: "MOVIE", outcome: "replaced", candidateId: "s1-1", fileIds: ["new"], note: "已核对",
      }] } }] : []),
      { tool: "finish", args: {} },
    ];
    const model = new MockLanguageModelV3({ doGenerate: async () => {
      const step = steps.shift();
      return {
        content: step ? [{ type: "tool-call" as const, toolCallId: "call" + steps.length,
          toolName: step.tool, input: JSON.stringify(step.args) }] : [{ type: "text" as const, text: "done" }],
        finishReason: { unified: step ? "tool-calls" as const : "stop" as const, raw: "stop" },
        usage: { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: undefined, text: undefined, reasoning: undefined } }, warnings: [],
      };
    } });
    const result = await runMovieAcquisitionV2({
      title: { id: "tmdb_movie_7", title: "Movie", originalTitle: "Original", aliases: [], year: 2020, tmdbId: 7, type: "movie" },
      storage: quarkExecutor(client), storageProvider: "quark", workflowRunId: "trial", moviesParentDirectoryId: "ROOT",
      model, resourceProvider: { search: async ({ keyword }) => ({
        id: "snap_1", provider: "pansou", keyword, candidates, createdAt: new Date().toISOString(),
      }) },
      ...(replace ? { priorObtained: true, userRequest: { requestedEpisodes: ["MOVIE"],
        prompt: { messages: [{ body: "换源", episodeTags: ["MOVIE"], createdAt: new Date().toISOString() }], rejected: [], pending: [] },
        rejectedStore: { list: async () => [], add: async () => undefined },
      } } : {}),
    });
    expect(calls).toContain("saveShare:STAGE");
    expect(files.has("new")).toBe(accepted);
    if (mode === "second") expect(files.has("better")).toBe(true);
    expect(files.has("old") && files.has("concurrent") && files.has("STAGE") && files.has("ROOT")).toBe(true);
    expect(calls.filter(c => c.startsWith("deleteFiles:"))).toEqual(accepted ? [] : ["deleteFiles:new"]);
    if (replace) expect(result.episodes[0]?.obtained).toBe(true);
  });
});
