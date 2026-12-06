import { describe, expect, it, vi } from "vitest";
import {
  backfillLibraryCompletions, backfillMediaCompletion, cleanupQuarkWork, cleanupSavedQuarkMedia, mediaCompletedAt, mediaCleanupSchedule,
  QuarkStorageExecutor, type QuarkCookieClient,
  seasonReleaseStatus, tmdbMediaIdentity, trackedSeasonProgress, workReleaseStatus,
  type PersistWorkflowRunSnapshotInput, type StorageExecutor,
} from "@media-track/workflow";
import { createSqliteWorkflowRepository } from "../../../../packages/workflow/src/sqlite";
import { refetchTrackedWork, retryTrackedSeason } from "./library-actions";
import { loadLibrarySearch } from "./library-search";

const scope = { accountId: "account", connectedStorageId: "quark" };
const saved = "2026-11-05T02:00:00.000Z";
const due = new Date("2026-12-05T02:00:00.000Z");

function work(id: number, options: { movie?: boolean; obtained?: boolean; owned?: boolean } = {}): PersistWorkflowRunSnapshotInput {
  const { movie = false, obtained = false, owned = false } = options;
  const key = `title-${id}`;
  const seasonId = `${key}-season`;
  const runId = `run-${id}`;
  const episode = (code: string, hasFile: boolean) => ({
    trackedSeasonId: seasonId, episodeCode: code, airDate: "2026-10-20", title: code,
    airStatus: "aired" as const, obtained: hasFile, metadataStatus: "confirmed" as const,
    verifiedFileIds: hasFile ? ["owned"] : [],
  });
  return {
    ...scope,
    title: { id: key, tmdbId: id, type: movie ? "movie" : "tv", title: key, originalTitle: key, year: 2026, aliases: [] },
    season: {
      id: seasonId, mediaTitleId: key, seasonNumber: movie ? 0 : 1, status: "active",
      storageDirectoryId: "target", totalEpisodes: movie ? 1 : 2, latestAiredEpisode: movie ? 1 : 2,
      qualityPreference: "4K", latestAiredSource: "metadata",
    },
    episodes: movie ? [episode("S00E01", obtained)] : [episode("S01E01", obtained), episode("S01E02", false)],
    workflowRun: { id: runId, kind: movie ? "movie_init" : "type2_init", trackedSeasonId: seasonId,
      startedAt: saved, finishedAt: saved, status: obtained ? "succeeded" : "failed", auditEvents: [] },
    notifications: [], decisions: [],
    resourceSnapshots: owned ? [{ id: `snapshot-${id}`, provider: "test", keyword: key, createdAt: saved, candidates: [
      { id: `candidate-${id}`, snapshotId: `snapshot-${id}`, index: 0, type: "quark", title: key, source: "test", providerPayload: {} },
    ] }] : [],
    transferAttempts: owned ? [{
      id: `transfer-${id}`, workflowRunId: runId, candidateId: `candidate-${id}`, providerMessage: "",
      status: "succeeded", materializedFileIds: ["owned"],
      savedQuarkFiles: [{ fileId: "owned", directoryId: "target", acquiredAt: saved }],
    }] : [],
  };
}

describe("single-work actions and retention", () => {
  it("queues only the selected season, preserves obtained episodes, and queues its Agent feedback", async () => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const selected = work(42, { obtained: true });
      await repository.saveWorkflowRunSnapshot(selected);
      await repository.saveWorkflowRunSnapshot(work(43));
      const state = (await repository.getTrackedSeasonState(selected.season.id, scope))!;
      expect(await retryTrackedSeason(repository, state)).toMatchObject({ status: "queued" });
      const runs = await repository.listActiveWorkflowRuns(scope);
      expect(runs.map((run) => [run.title.tmdbId, run.workflowRun.kind, run.obtainedEpisodes]))
        .toEqual([[42, "type2_init", ["S01E01"]]]);
      expect(await retryTrackedSeason(repository, state)).toMatchObject({ status: "already_running" });
      const other = work(44, { obtained: true, movie: true });
      await repository.saveWorkflowRunSnapshot(other);
      const movie = (await repository.getTrackedSeasonState(other.season.id, scope))!;
      expect(await refetchTrackedWork(repository, movie, "无中字")).toMatchObject({ status: "queued" });
      expect((await repository.listActiveWorkflowRuns(scope)).map((run) => run.workflowRun.kind)).toContain("replace_request");
    } finally {
      repository.close();
    }
  });

  it("keeps Quark tracking and the save date through workflow history pruning", async () => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const film = work(11, { movie: true, obtained: true, owned: true });
      await repository.saveWorkflowRunSnapshot(film);
      await repository.pruneFinishedWorkflowRuns(due.toISOString());
      expect(await repository.getTrackedSeasonState(film.season.id, scope)).not.toBeNull();
      const states = await repository.listTrackedSeasonStates(scope);
      expect(mediaCleanupSchedule(mediaCompletedAt(states), { enabled: true, autoCleanupDays: 30 }, new Date(saved))).toEqual({
        completedAt: saved, scheduledCleanupAt: due.toISOString(), cleanupRemainingDays: 30,
      });
      expect(await repository.listMediaSaveHistory(scope.accountId)).toEqual([]);
    } finally {
      repository.close();
    }
  });

  it("at 30 days, deletes only verified Quark files, keeps history, and restores the search acquire state", async () => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const film = work(11, { movie: true, obtained: true, owned: true });
      const legacy = work(12, { movie: true, obtained: true });
      await repository.saveWorkflowRunSnapshot(film);
      await repository.saveWorkflowRunSnapshot(legacy);
      const identity = tmdbMediaIdentity(11, "movie");
      const before = await loadLibrarySearch(repository, scope.accountId, scope.connectedStorageId);
      expect(await before(identity)).toEqual({ libraryStatus: "acquired", lastSavedAt: saved });
      const storage = {
        listTree: vi.fn<StorageExecutor["listTree"]>().mockResolvedValue([
          { providerFileId: "owned", path: "saved.mkv", sizeBytes: 100 },
          { providerFileId: "other", path: "personal.mkv", sizeBytes: 200 },
        ]),
        getDirectoryLocation: vi.fn().mockResolvedValue({ name: "Season 01", parentId: "ROOT" }),
        removeDirectory: vi.fn().mockResolvedValue({ removed: false }),
        deleteFiles: vi.fn<StorageExecutor["deleteFiles"]>(async ({ fileIds }) => ({ deleted: fileIds })),
      };
      const shared = { repository, scope, storage, days: 30, protectedDirectories: new Set(["ROOT", "0"]) };
      expect(await cleanupSavedQuarkMedia({ ...shared, now: new Date(due.getTime() - 1) })).toEqual([]);
      expect(storage.deleteFiles).not.toHaveBeenCalled();
      expect(await cleanupSavedQuarkMedia({ ...shared, now: due, protectedDirectories: new Set(["target"]) })).toEqual([]);
      expect(storage.listTree).not.toHaveBeenCalled();
      expect(await cleanupSavedQuarkMedia({ ...shared, now: due })).toEqual(["title-11"]);
      expect(storage.deleteFiles).toHaveBeenCalledExactlyOnceWith({ directoryId: "target", fileIds: ["owned"] });
      expect(await repository.getTrackedSeasonState(film.season.id, scope)).toBeNull();
      expect(await repository.getTrackedSeasonState(legacy.season.id, scope)).not.toBeNull();
      expect(await repository.listMediaSaveHistory(scope.accountId)).toEqual([
        expect.objectContaining({ source: "tmdb", externalId: "movie:11", lastSavedAt: saved, cleanedAt: due.toISOString() }),
      ]);
      const after = await loadLibrarySearch(repository, scope.accountId, scope.connectedStorageId);
      expect(await after(identity)).toEqual({ libraryStatus: "none", lastSavedAt: saved });
      expect(await after(tmdbMediaIdentity(11, "tv"))).toEqual({ libraryStatus: "none", lastSavedAt: null });
    } finally {
      repository.close();
    }
  });
  it.each(["tv", "anime"] as const)("starts the %s clock only when the ended title's final gap is filled", async (type) => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const first = work(33, { obtained: true, owned: true });
      first.title.type = type;
      if (type === "anime") {
        first.title.tmdbId = null;
        first.title.anilistId = 33;
        first.title.anilistStatus = "RELEASING";
      }
      const storage = {
        listTree: vi.fn<StorageExecutor["listTree"]>().mockResolvedValue([
          { providerFileId: "owned", path: "episode.mkv", sizeBytes: 100 },
        ]),
        getDirectoryLocation: vi.fn().mockResolvedValue({ name: "Season 01", parentId: "ROOT" }),
        removeDirectory: vi.fn().mockResolvedValue({ removed: false }),
        deleteFiles: vi.fn<StorageExecutor["deleteFiles"]>(async ({ fileIds }) => ({ deleted: fileIds })),
      };
      const settings = { enabled: true, autoCleanupDays: 30 };
      const shared = { repository, scope, storage, days: 30, protectedDirectories: new Set<string>() };
      await repository.saveWorkflowRunSnapshot(first);
      const ongoing = await repository.listTrackedSeasonStates(scope);
      ongoing[0]!.season.latestAiredEpisode = 1;
      ongoing[0]!.episodes[1] = { ...ongoing[0]!.episodes[1]!, obtained: true, obtainedAt: saved };
      expect(mediaCompletedAt(ongoing)).toBeNull();
      const current = async () => mediaCompletedAt(await repository.listTrackedSeasonStates(scope));
      expect(await current()).toBeNull();
      expect(await cleanupSavedQuarkMedia({ ...shared, now: due })).toEqual([]);

      const ended = structuredClone(first);
      if (type === "anime") ended.title.anilistStatus = "FINISHED";
      else ended.title.finalSeasonEpisodes = { 1: 2 };
      await repository.saveWorkflowRunSnapshot(ended);
      expect(await current()).toBeNull();
      expect(await cleanupSavedQuarkMedia({ ...shared, now: due })).toEqual([]);
      expect(storage.deleteFiles).not.toHaveBeenCalled();

      const completedAt = "2026-12-05T03:00:00.000Z";
      ended.workflowRun.finishedAt = completedAt;
      ended.episodes[1]!.obtained = true;
      ended.transferAttempts[0]!.savedQuarkFiles![0]!.acquiredAt = completedAt;
      await repository.saveWorkflowRunSnapshot(ended);
      expect(await current()).toBe(completedAt);
      if (type === "tv") {
        const incompleteCatalog = await repository.listTrackedSeasonStates(scope);
        incompleteCatalog[0]!.title.finalSeasonEpisodes = { 1: 2, 2: 1 };
        expect(mediaCompletedAt(incompleteCatalog)).toBe(completedAt);
        const firstState = incompleteCatalog[0]!;
        incompleteCatalog.push({ ...firstState, season: { ...firstState.season, seasonNumber: 2, latestAiredEpisode: 0 },
          episodes: [] });
        expect(mediaCompletedAt(incompleteCatalog)).toBeNull();
      }
      const schedule = mediaCleanupSchedule(await current(), settings, new Date(completedAt));
      expect(schedule).toEqual({ completedAt, scheduledCleanupAt: "2027-01-04T03:00:00.000Z", cleanupRemainingDays: 30 });
      expect(mediaCleanupSchedule(completedAt, { ...settings, enabled: false })).toMatchObject({ scheduledCleanupAt: null });
      // Recording a later acquisition while already complete (a replacement) does not move the clock.
      ended.workflowRun.finishedAt = "2026-12-06T03:00:00.000Z";
      ended.transferAttempts[0]!.savedQuarkFiles![0]!.acquiredAt = ended.workflowRun.finishedAt;
      await repository.saveWorkflowRunSnapshot(ended);
      expect(await current()).toBe(completedAt);
      expect(await cleanupSavedQuarkMedia({ ...shared, now: new Date("2027-01-04T02:59:59.999Z") })).toEqual([]);
      expect(await cleanupSavedQuarkMedia({ ...shared, now: new Date(schedule.scheduledCleanupAt!) })).toEqual(["title-33"]);
      expect(await repository.listMediaSaveHistory(scope.accountId)).toMatchObject([{ lastSavedAt: completedAt, completionVerified: 1 }]);
    } finally {
      repository.close();
    }
  });

  it("backfills at startup and reads dates for an old movie and all tracked seasons of a Returning Series", async () => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const movie = work(40, { movie: true, obtained: true });
      movie.workflowRun.finishedAt = null;
      movie.season.updatedAt = saved;
      movie.season.createdAt = "2025-01-01T00:00:00Z";
      await repository.saveWorkflowRunSnapshot(movie);
      await backfillLibraryCompletions(repository);
      const movieStates = (await repository.listTrackedSeasonStates(scope)).filter((state) => state.title.id === movie.title.id);
      expect(movieStates[0]?.season.legacyCompletedAt).toBe(saved);
      expect(mediaCleanupSchedule(mediaCompletedAt(movieStates), { enabled: true, autoCleanupDays: 30 }, new Date(saved)))
        .toMatchObject({ completedAt: saved, scheduledCleanupAt: due.toISOString(), cleanupRemainingDays: 30 });

      const one = work(41, { obtained: true });
      one.title.tmdbStatus = "Returning Series";
      one.workflowRun.finishedAt = null;
      one.season.createdAt = "2026-10-01T00:00:00Z";
      one.episodes[1]!.obtained = true;
      await repository.saveWorkflowRunSnapshot(one);
      const two = structuredClone(one);
      two.season = { ...two.season, id: "second-season", seasonNumber: 2, updatedAt: saved };
      two.workflowRun = { ...two.workflowRun, id: "second-run", trackedSeasonId: two.season.id };
      two.episodes = two.episodes.map((episode) => ({ ...episode, trackedSeasonId: two.season.id, episodeCode: episode.episodeCode.replace("S01", "S02") }));
      await repository.saveWorkflowRunSnapshot(two);

      const lookup = await loadLibrarySearch(repository, scope.accountId, scope.connectedStorageId);
      expect(await lookup(tmdbMediaIdentity(41, "tv"))).toMatchObject({ lastSavedAt: saved });
      await backfillLibraryCompletions(repository);
      const group = (await repository.listTrackedSeasonStates(scope)).filter((state) => state.title.id === one.title.id);
      expect(group.map((state) => state.season.legacyCompletedAt).sort()).toEqual(["2026-10-01T00:00:00.000Z", saved]);
      expect(workReleaseStatus(group)).toBe("completed");
      expect(mediaCleanupSchedule(mediaCompletedAt(group), { enabled: true, autoCleanupDays: 30 }, new Date(saved)))
        .toMatchObject({ completedAt: saved, scheduledCleanupAt: due.toISOString(), cleanupRemainingDays: 30 });
      group[1]!.episodes[0]!.obtained = false;
      expect(await backfillMediaCompletion(repository, group, [])).toBeNull();
    } finally {
      repository.close();
    }
  });

  it.each([{ anime: true, total: 23 }, { anime: false, total: 1 }])(
    "backfills a legacy $total/$total title and persists its 30-day cleanup date", async ({ anime, total }) => {
      const repository = createSqliteWorkflowRepository({ path: ":memory:" });
      try {
        const snapshot = work(45, { movie: !anime, obtained: true });
        snapshot.workflowRun.finishedAt = null;
        snapshot.season = { ...snapshot.season, status: "completed", totalEpisodes: total,
          latestAiredEpisode: total, ...(anime ? { acquiredAt: saved, updatedAt: "2026-11-06T02:00:00.000Z" } : {}) };
        if (anime) {
          snapshot.title = { ...snapshot.title, type: "anime", tmdbId: null, anilistId: 45, anilistStatus: "FINISHED" };
        }
        snapshot.episodes = Array.from({ length: total }, (_, index) => ({
          ...snapshot.episodes[0]!, episodeCode: `S00E${String(index + 1).padStart(2, "0")}`,
        }));
        await repository.saveWorkflowRunSnapshot(snapshot);
        let states = await repository.listTrackedSeasonStates(scope);
        expect(states[0]?.season.legacyCompletedAt).toBeUndefined();
        expect(trackedSeasonProgress(states[0]!)).toEqual({ totalEpisodes: total, obtainedCount: total, missingAired: [] });
        const completedAt = await backfillMediaCompletion(repository, states, [], new Date(saved));
        expect(mediaCleanupSchedule(completedAt, { enabled: true, autoCleanupDays: 30 }, new Date(saved)))
          .toEqual({ completedAt: saved, scheduledCleanupAt: due.toISOString(), cleanupRemainingDays: 30 });
        states = await repository.listTrackedSeasonStates(scope);
        expect(states[0]?.season.legacyCompletedAt).toBe(saved);
        expect(await backfillMediaCompletion(repository, states, [], due)).toBe(saved);
      } finally {
        repository.close();
      }
    },
  );

  it.each([
    { anilistStatus: "NOT_YET_RELEASED" }, { tmdbStatus: "Planned" }, { year: 2027 },
  ])("maps a reservation to upcoming from %j even if the legacy season said completed", (metadata) => {
    const snapshot = work(42, { movie: true });
    const state = { ...scope, title: { ...snapshot.title, ...metadata },
      season: { ...snapshot.season, status: "completed" as const }, episodes: snapshot.episodes };
    expect(seasonReleaseStatus(state, due)).toBe("upcoming");
    expect(workReleaseStatus([state], due)).toBe("upcoming");
    expect(mediaCompletedAt([state], [], due)).toBeNull();
  });

});

describe("Quark retention directory cleanup", () => {
  it.each([
    { type: "movie", extra: "none" },
    { type: "movie", extra: "file" },
    { type: "movie", extra: "folder" },
    { type: "tv", extra: "none" },
    { type: "tv", extra: "file" },
    { type: "tv", extra: "folder" },
    { type: "anime", extra: "none" },
    { type: "anime", extra: "protected parent" },
  ] as const)("cleans $type with $extra remaining", async ({ type, extra }) => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const movie = type === "movie";
      const tracking = work(42, { movie, obtained: true, owned: true });
      tracking.title.type = type;
      if (type === "anime") {
        tracking.title.tmdbId = null;
        tracking.title.anilistId = 42;
        tracking.title.anilistStatus = "FINISHED";
      }
      const category = movie ? "Movies" : type === "anime" ? "Anime" : "TV";
      const folderName = movie ? "阿凡达：水之道 (2022) {tmdb-42}"
        : type === "anime" ? "动画 (2026) {anilist-42}" : "剧集 (2026) {tmdb-42}";
      const workDir = movie ? "target" : "work-dir";
      const items = new Map<string, { fid: string; file_name: string; dir: boolean; pdir_fid: string }>();
      const add = (fid: string, file_name: string, pdir_fid: string, dir = true) =>
        items.set(fid, { fid, file_name, pdir_fid, dir });
      add("ROOT", "Mediary Scout", "0");
      for (const name of ["Movies", "TV", "Anime"]) add(name, name, "ROOT");
      add(workDir, folderName, category);
      if (!movie) add("target", "Season 01", workDir);
      add("owned", "saved.mkv", "target", false);
      if (extra === "file") add("personal", "personal.txt", workDir, false);
      if (extra === "folder") add("personal", "Other empty folder", workDir);
      const protectedDirectories = new Set(["0", "ROOT", "Movies", "TV", "Anime"]);
      if (extra === "protected parent") protectedDirectories.add(workDir);

      const deleteFiles = vi.fn(async (ids: string[]) => {
        for (const id of ids) items.delete(id);
      });
      const client = {
        deleteFiles,
        listItems: async ({ directoryId }: { directoryId: string }) =>
          [...items.values()].filter(({ pdir_fid }) => pdir_fid === directoryId),
        getFileInfo: async (id: string) => items.get(id)!,
      } as unknown as QuarkCookieClient;
      const storage = new QuarkStorageExecutor({ client, writeScopeDirectoryIds: ["ROOT", "Movies", "TV", "Anime"] });
      const remove = vi.spyOn(storage, "removeDirectory");
      await repository.saveWorkflowRunSnapshot(tracking);
      const context = { repository, scope, storage, now: due, protectedDirectories };
      if (movie) {
        expect(await cleanupSavedQuarkMedia({ ...context, days: 30 })).toEqual([tracking.title.title]);
      } else {
        expect(await cleanupQuarkWork({ ...context, titleId: tracking.title.id }))
          .toMatchObject({ status: "cleaned", deletedFiles: 1 });
      }
      expect(await repository.listTrackedSeasonStates(scope)).toEqual([]);
      expect(items.has("owned")).toBe(false);
      expect(items.has(workDir)).toBe(extra !== "none");
      if (!movie) expect(items.has("target")).toBe(false);
      if (extra === "file" || extra === "folder") expect(items.has("personal")).toBe(true);
      expect(deleteFiles.mock.calls[0]).toEqual([["owned"]]);
      if (!movie && extra === "none") expect(deleteFiles.mock.calls).toEqual([[["owned"]], [["target"]], [[workDir]]]);
      for (const id of protectedDirectories) {
        expect(remove.mock.calls.some(([directoryId]) => directoryId === id)).toBe(false);
        if (id !== "0") expect(items.has(id)).toBe(true);
      }
    } finally {
      repository.close();
    }
  });
});

describe("linked AniList season retention", () => {
  it.each(["manual", "automatic"])("preserves sibling season files and tracking with %s cleanup", async (mode) => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const root = work(128712, { obtained: true, owned: true });
      root.title = { ...root.title, type: "anime", tmdbId: null, anilistId: 128712, source: "anilist", anilistStatus: "FINISHED" };
      const configure = (snapshot: PersistWorkflowRunSnapshotInput, number: number, aniListId: number, when: string) => {
        const key = `linked-s${number}`, file = `owned-${number}`, dir = `dir-${number}`;
        return { ...snapshot, season: { ...snapshot.season, id: key, seasonNumber: number, totalEpisodes: 1, latestAiredEpisode: 1,
          storageDirectoryId: dir, metadataOrigin: { source: "anilist" as const, anilistId: aniListId, title: key, aliases: [], episodeCount: 1,
            evidenceUrl: `https://anilist.co/anime/${aniListId}`, status: "FINISHED" } },
          episodes: [{ ...snapshot.episodes[0]!, trackedSeasonId: key, episodeCode: `S0${number}E01`, obtained: true, obtainedAt: when, verifiedFileIds: [file] }],
          workflowRun: { ...snapshot.workflowRun, id: `run-${number}`, trackedSeasonId: key, startedAt: when, finishedAt: when },
          resourceSnapshots: [{ ...snapshot.resourceSnapshots[0]!, id: `snap-${number}`,
            candidates: [{ ...snapshot.resourceSnapshots[0]!.candidates[0]!, id: `candidate-${number}`, snapshotId: `snap-${number}` }] }],
          transferAttempts: [{ ...snapshot.transferAttempts[0]!, id: `transfer-${number}`, workflowRunId: `run-${number}`, candidateId: `candidate-${number}`,
            materializedFileIds: [file], savedQuarkFiles: [{ fileId: file, directoryId: dir, acquiredAt: when }] }],
        };
      };
      await repository.saveWorkflowRunSnapshot(configure(root, 1, 128712, saved));
      await repository.saveWorkflowRunSnapshot(configure(root, 2, 152677, "2026-12-01T00:00:00.000Z"));
      const directories = new Set(["title-root", "dir-1", "dir-2"]);
      const owned = new Set(["owned-1", "owned-2"]);
      const storage = {
        getDirectoryLocation: vi.fn(async (dir: string) => dir === "title-root"
          ? { name: "探偵 (2021) {anilist-128712}", parentId: "Anime" } : { name: `Season 0${dir.at(-1)}`, parentId: "title-root" }),
        listTree: vi.fn<StorageExecutor["listTree"]>(async ({ directoryId }) => {
          const id = `owned-${directoryId.at(-1)}`;
          return owned.has(id) ? [{ providerFileId: id, path: "episode.mkv", sizeBytes: 1 }] : [];
        }),
        deleteFiles: vi.fn<StorageExecutor["deleteFiles"]>(async ({ fileIds }) => ({ deleted: fileIds.filter((id) => owned.delete(id)) })),
        removeDirectory: vi.fn(async (id: string) => ({ removed: id !== "title-root" && directories.delete(id) })),
      };
      const context = { storage, repository, scope, now: due, protectedDirectories: new Set(["Anime"]) };
      if (mode === "manual") {
        expect(await cleanupQuarkWork({ ...context, titleId: root.title.id, seasonNumber: 1 })).toMatchObject({ status: "cleaned", removedSeasons: 1 });
      } else {
        expect(await cleanupSavedQuarkMedia({ ...context, days: 30 })).toEqual([`${root.title.title} 第 1 季`]);
      }
      expect(owned).toEqual(new Set(["owned-2"]));
      expect(directories).toEqual(new Set(["title-root", "dir-2"]));
      expect(storage.removeDirectory.mock.calls.map(([id]) => id)).toEqual(["dir-1", "title-root"]);
      expect((await repository.listTrackedSeasonStates(scope)).map(({ season }) => season.seasonNumber)).toEqual([2]);
      expect((await repository.listSavedMediaFiles(scope.accountId, scope.connectedStorageId, root.title.id)).map(({ fileId }) => fileId)).toEqual(["owned-2"]);
      expect(await repository.listMediaSaveHistory(scope.accountId)).toMatchObject([{ source: "anilist", externalId: "128712", lastSavedAt: saved }]);
    } finally { repository.close(); }
  });
});
