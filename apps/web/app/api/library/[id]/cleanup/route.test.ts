import { NextRequest, NextResponse } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { backfillLibraryCompletions, cleanupQuarkWork, DEFAULT_ACCOUNT_ID, movieAnchorSeason, type PersistWorkflowRunSnapshotInput, type StorageExecutor } from "@media-track/workflow";
import { createSqliteWorkflowRepository } from "../../../../../../../packages/workflow/src/sqlite";
import { agentApiGuard } from "../../../../../lib/agent-api/guard";
import { cleanupLibraryWork, getWorkflowRepository } from "../../../../../lib/workflow-runtime";
import { POST } from "./route";

vi.mock("next/server", async (load) => ({ ...await load<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../../../../../lib/agent-api/guard", () => ({ agentApiGuard: vi.fn() }));
vi.mock("../../../../../lib/agent-api/owner", () => ({ getOwnerAccountId: vi.fn() }));
vi.mock("../../../../../lib/workflow-runtime", () => ({
  acquireLlmPreflightError: vi.fn(),
  cleanupLibraryWork: vi.fn(),
  getWorkflowRepository: vi.fn(),
}));

describe("POST /api/library/:id/cleanup", () => {
  const scope = { accountId: DEFAULT_ACCOUNT_ID, connectedStorageId: "quark" };
  const titleId = "tmdb_movie_42";
  const date = "2026-12-05T02:00:00.000Z";
  const season = movieAnchorSeason({ titleId, qualityPreference: "4K", storageDirectoryId: "target" });
  const request = () => new NextRequest(`https://scout.test/api/library/${titleId}/cleanup`, {
    method: "POST", body: JSON.stringify({ storageId: "quark" }),
  });
  const params = { params: Promise.resolve({ id: titleId }) };

  it.each([false, true])("archives the prior completion and removes only receipted direct files (gap reopened: %s)", async (reopened) => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const snapshot: PersistWorkflowRunSnapshotInput = {
        ...scope, season,
        title: { id: titleId, tmdbId: 42, title: "电影", originalTitle: "", type: "movie", year: 2026, aliases: [] },
        workflowRun: { id: "acquisition", kind: "movie_init", trackedSeasonId: season.id,
          status: "succeeded", startedAt: date, finishedAt: date, auditEvents: [] },
        episodes: [{ trackedSeasonId: season.id, episodeCode: "S00E01", airDate: null, title: "", obtained: true,
          airStatus: "aired", metadataStatus: "confirmed", verifiedFileIds: ["owned"] }],
        notifications: [], decisions: [],
        resourceSnapshots: [{ id: "found", provider: "test", keyword: "", createdAt: date, candidates: [
          { id: "candidate", snapshotId: "found", index: 0, type: "quark", title: "", source: "test", providerPayload: {} },
        ] }],
        transferAttempts: [{ id: "transfer", workflowRunId: "acquisition", candidateId: "candidate",
          status: "succeeded", providerMessage: "", materializedFileIds: ["owned"],
          savedQuarkFiles: [{ fileId: "owned", directoryId: "target", acquiredAt: date }] }],
      };
      await repository.saveWorkflowRunSnapshot(snapshot);
      if (reopened) {
        await backfillLibraryCompletions(repository);
        await repository.saveWorkflowRunSnapshot({
          ...snapshot,
          workflowRun: { ...snapshot.workflowRun, id: "reopened", startedAt: "2026-12-05T09:00:00.000Z", status: "failed" },
          episodes: snapshot.episodes.map((episode) => ({ ...episode, obtained: false, verifiedFileIds: [] })),
          resourceSnapshots: [], transferAttempts: [],
        });
      }
      const storage = {
        listTree: vi.fn<StorageExecutor["listTree"]>().mockResolvedValue([
          { providerFileId: "owned", path: "owned.mp4", sizeBytes: 100 },
          { providerFileId: "unrelated", path: "personal.mp4", sizeBytes: 100 },
        ]),
        getDirectoryLocation: vi.fn().mockResolvedValue({ name: "Season 01", parentId: "ROOT" }),
        removeDirectory: vi.fn().mockResolvedValue({ removed: false }),
        deleteFiles: vi.fn<StorageExecutor["deleteFiles"]>(async ({ fileIds }) => ({ deleted: fileIds })),
      };
      vi.mocked(agentApiGuard).mockResolvedValue({ accountId: scope.accountId });
      vi.mocked(getWorkflowRepository).mockReturnValue(repository);
      const now = new Date("2026-12-06T00:00:00.000Z");
      vi.mocked(cleanupLibraryWork).mockImplementation(async (accountId, connectedStorageId, id) =>
        cleanupQuarkWork({ repository, scope: { accountId, connectedStorageId }, titleId: id, storage, now,
          protectedDirectories: new Set(["root"]) }));
      const response = await POST(request(), params);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: "cleaned", deletedFiles: 1, removedSeasons: 1, completedAt: reopened ? null : date });
      expect(storage.deleteFiles).toHaveBeenCalledExactlyOnceWith({ directoryId: "target", fileIds: ["owned"] });
      expect(await repository.listTrackedSeasonStates(scope)).toEqual([]);
      expect(await repository.listMediaSaveHistory(scope.accountId)).toMatchObject([{ lastSavedAt: date, cleanedAt: now.toISOString() }]);
    } finally {
      repository.close();
    }
  });

  it("removes an unbound reservation with no files and leaves other workspaces intact", async () => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const snapshot = {
        accountId: scope.accountId, season,
        title: { id: titleId, tmdbId: 42, title: "预约", originalTitle: "", type: "movie" as const, year: 2030, aliases: [] },
        workflowRun: { id: "unbound", kind: "movie_init" as const, trackedSeasonId: season.id,
          status: "reserved" as const, startedAt: date, finishedAt: date, auditEvents: [] },
        episodes: [], notifications: [], decisions: [], resourceSnapshots: [], transferAttempts: [],
      };
      await repository.saveWorkflowRunSnapshot(snapshot);
      await repository.saveWorkflowRunSnapshot({ ...snapshot, ...scope, workflowRun: { ...snapshot.workflowRun, id: "bound" } });
      vi.mocked(agentApiGuard).mockResolvedValue({ accountId: scope.accountId });
      vi.mocked(getWorkflowRepository).mockReturnValue(repository);
      vi.mocked(cleanupLibraryWork).mockImplementation(async (accountId, connectedStorageId, id) =>
        cleanupQuarkWork({ repository, scope: { accountId, connectedStorageId }, titleId: id, storage: null,
          now: new Date(date), protectedDirectories: new Set() }));
      const response = await POST(new NextRequest(`https://scout.test/api/library/${season.id}/cleanup`, {
        method: "POST", body: "{}",
      }), { params: Promise.resolve({ id: season.id }) });
      // An unspecified drive cannot pick between identical records.
      expect(response.status).toBe(409);
      const unbound = await POST(new NextRequest(`https://scout.test/api/library/${season.id}/cleanup`, {
        method: "POST", body: JSON.stringify({ storageId: null }),
      }), { params: Promise.resolve({ id: season.id }) });
      expect(unbound.status).toBe(200);
      expect(await unbound.json()).toMatchObject({ status: "cleaned", removedSeasons: 1, deletedFiles: 0, completedAt: null });
      expect(await repository.listTrackedSeasonStates(scope.accountId)).toMatchObject([{ connectedStorageId: "quark" }]);
      const removeBound = await POST(request(), params);
      expect(removeBound.status).toBe(200);
      expect(await removeBound.json()).toMatchObject({ status: "cleaned", removedSeasons: 1, deletedFiles: 0 });
      expect(await repository.listMediaSaveHistory(scope.accountId)).toEqual([]);
    } finally {
      repository.close();
    }
  });

  it("enforces the agent access guard on the destructive endpoint", async () => {
    vi.mocked(agentApiGuard).mockResolvedValue(NextResponse.json({ error: "forbidden" }, { status: 403 }));
    vi.mocked(cleanupLibraryWork).mockClear();
    expect((await POST(request(), params)).status).toBe(403);
    expect(cleanupLibraryWork).not.toHaveBeenCalled();
  });

  it("scopes a pre-link AniList root season cleanup to that season", async () => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      const titleId = "anilist_anime_128712";
      const target = { ...season, id: `${titleId}_s1`, mediaTitleId: titleId, seasonNumber: 1 };
      await repository.saveWorkflowRunSnapshot({
        ...scope, season: target,
        title: { id: titleId, source: "anilist", anilistId: 128712, tmdbId: null, title: "侦探已死",
          originalTitle: "", type: "anime", year: 2021, aliases: [] },
        workflowRun: { id: "legacy", kind: "type2_init", trackedSeasonId: target.id, status: "succeeded",
          startedAt: date, finishedAt: date, auditEvents: [] },
        episodes: [], notifications: [], decisions: [], resourceSnapshots: [], transferAttempts: [],
      });
      vi.mocked(agentApiGuard).mockResolvedValue({ accountId: scope.accountId });
      vi.mocked(getWorkflowRepository).mockReturnValue(repository);
      vi.mocked(cleanupLibraryWork).mockClear().mockResolvedValue({ status: "cleaned", title: "侦探已死",
        completedAt: null, cleanedAt: date, deletedFiles: 0, removedSeasons: 1 });
      const response = await POST(request(), { params: Promise.resolve({ id: target.id }) });
      expect(response.status).toBe(200);
      expect(cleanupLibraryWork).toHaveBeenCalledExactlyOnceWith(scope.accountId, scope.connectedStorageId, titleId, 1);
    } finally { repository.close(); }
  });
});
