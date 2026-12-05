import { NextRequest, NextResponse } from "next/server";
import { describe, expect, it, vi } from "vitest";
import { cleanupQuarkWork, DEFAULT_ACCOUNT_ID, movieAnchorSeason, type StorageExecutor } from "@media-track/workflow";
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

  it("removes only receipted direct files and keeps the completion date in the archive", async () => {
    const repository = createSqliteWorkflowRepository({ path: ":memory:" });
    try {
      await repository.saveWorkflowRunSnapshot({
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
      });
      const storage = {
        listTree: vi.fn<StorageExecutor["listTree"]>().mockResolvedValue([
          { providerFileId: "owned", path: "owned.mp4", sizeBytes: 100 },
          { providerFileId: "unrelated", path: "personal.mp4", sizeBytes: 100 },
        ]),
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
      expect(await response.json()).toMatchObject({ status: "cleaned", deletedFiles: 1, removedSeasons: 1, completedAt: date });
      expect(storage.deleteFiles).toHaveBeenCalledExactlyOnceWith({ directoryId: "target", fileIds: ["owned"] });
      expect(await repository.listTrackedSeasonStates(scope)).toEqual([]);
      expect(await repository.listMediaSaveHistory(scope.accountId)).toMatchObject([{ lastSavedAt: date, cleanedAt: now.toISOString() }]);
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
});
