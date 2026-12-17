import { createRequire } from "node:module";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backfillLibraryCompletions, createPostgresWorkflowRepositorySync, mediaCleanupSchedule, type SavedMediaRecord } from "@media-track/workflow";
import { SqliteWorkflowRepository } from "../../../../packages/workflow/src/sqlite";
import { GET as list } from "../../app/api/agent/library/route";
import { GET as detail } from "../../app/api/agent/library/[id]/route";
import { GET as listAlias } from "../../app/api/library/route";
import { GET as detailAlias } from "../../app/api/library/[id]/route";
import { getWorkflowRepository } from "../workflow-runtime";

vi.mock("next/server", async (load) => ({ ...await load<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("./guard", () => ({ agentApiGuard: async () => ({ accountId: "acct_default" }) }));
vi.mock("./owner", () => ({ getOwnerAccountId: vi.fn() }));
vi.mock("../workflow-runtime", () => ({
  getWorkflowRepository: vi.fn(),
  getAccountScopedSettings: () => ({ getSetting: async () => null }),
}));

const requireNative = createRequire(import.meta.url);
const scope = { accountId: "acct_default", connectedStorageId: "quark" };
const saved = "2025-01-02T00:00:00.000Z";
const scheduled = "2025-02-01T00:00:00.000Z";
const expected = { completedAt: saved, scheduledCleanupAt: scheduled };
const request = (path: string) => new NextRequest(`https://scout.test/api/${path}?storageId=quark`);
const params = (id: string) => ({ params: Promise.resolve({ id }) });

function openLegacySqlite() {
  const Database = requireNative("better-sqlite3") as typeof import("better-sqlite3");
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE media_saved_files (
      account_id TEXT, storage_id TEXT, title_key TEXT, file_id TEXT,
      PRIMARY KEY (account_id, storage_id, title_key, file_id)
    );
    CREATE TABLE media_save_history (
      account_id TEXT, source TEXT, external_id TEXT, last_saved_at TEXT,
      PRIMARY KEY (account_id, source, external_id)
    );
    INSERT INTO media_save_history VALUES ('acct_default', 'tmdb', 'movie:7', '${saved}');
  `);
  new SqliteWorkflowRepository(db); // Verify rerunning initialization is safe.
  const repository = new SqliteWorkflowRepository(db);
  const title = db.prepare("INSERT INTO media_titles (id, payload) VALUES (?, ?)");
  const season = db.prepare("INSERT INTO tracked_seasons (id, media_title_id, account_id, connected_storage_id, payload) VALUES (?, ?, ?, ?, ?)");
  const episode = db.prepare("INSERT INTO episode_states (tracked_season_id, connected_storage_id, episode_code, payload) VALUES (?, ?, ?, ?)");
  title.run("film", JSON.stringify({ title: "Found film", type: "movie", tmdbId: 42, releaseDate: "invalid", aliases: null }));
  title.run("empty", JSON.stringify({ title: "Empty TV", type: "tv", tmdbId: 43, year: 2024 }));
  const legacyEpisode = { episodeCode: "S00E01", obtained: true, obtainedAt: "not a date", verifiedFileIds: "[]", airDate: null };
  season.run("film-anchor", "film", scope.accountId, scope.connectedStorageId, JSON.stringify({
    completedAt: "broken", acquired_at: "", updatedAt: saved, createdAt: null,
    episodes: JSON.stringify([null, legacyEpisode]), seasons: null,
  }));
  season.run("empty-season", "empty", scope.accountId, scope.connectedStorageId, "null");
  season.run("orphan", "missing-title", scope.accountId, scope.connectedStorageId, "{}");
  episode.run("film-anchor", scope.connectedStorageId, "bad-code", JSON.stringify([{ episodeCode: "invalid" }, null]));
  db.prepare("INSERT INTO media_saved_files (account_id, storage_id, title_key, file_id, directory_id, season_number, acquired_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(scope.accountId, scope.connectedStorageId, "film", "owned", "directory", 0, "not a date");
  vi.mocked(getWorkflowRepository).mockReturnValue(repository);
  return { db, repository };
}

afterEach(() => vi.restoreAllMocks());

describe("library reads and completion backfill", () => {
  it("returns movie dates, season premieres, season-only years and null for undated entries", async () => {
    const { db, repository } = openLegacySqlite();
    try {
      db.prepare("DELETE FROM tracked_seasons WHERE id = 'orphan'").run();
      db.prepare("UPDATE media_titles SET payload = ? WHERE id = 'film'").run(JSON.stringify({
        type: "movie", title: "Film", tmdbId: 42, releaseDate: "2027-04-03",
      }));
      db.prepare("INSERT INTO media_titles (id, payload) VALUES ('series', ?)").run(JSON.stringify({
        title: "Series", type: "anime", source: "anilist", anilistId: 10, tmdbId: null, year: 2009, releaseDate: "2009-04-01",
      }));
      const insert = db.prepare("INSERT INTO tracked_seasons (id, media_title_id, account_id, connected_storage_id, payload) VALUES (?, 'series', ?, ?, ?)");
      for (const seasonNumber of [2, 3, 4]) {
        insert.run("s" + seasonNumber, scope.accountId, scope.connectedStorageId, JSON.stringify({
          seasonNumber, metadataOrigin: {
            source: "anilist", anilistId: 10 + seasonNumber, year: 2027,
            releaseDate: seasonNumber === 2 ? "2027-05-04" : null,
          },
        }));
      }
      db.prepare("INSERT INTO episode_states (tracked_season_id, connected_storage_id, episode_code, payload) VALUES ('s3', ?, 'S03E01', ?)").run(
        scope.connectedStorageId, JSON.stringify({ episodeCode: "S03E01", airDate: "2027-07-01" }));
      const response = await list(request("agent/library"));
      expect(response.status).toBe(200);
      expect((await response.json()).items).toEqual(expect.arrayContaining([
        expect.objectContaining({ libraryId: "film-anchor", releaseDate: "2027-04-03" }),
        expect.objectContaining({ libraryId: "s2", releaseDate: "2027-05-04" }),
        expect.objectContaining({ libraryId: "s3", releaseDate: "2027-07-01" }),
        expect.objectContaining({ libraryId: "s4", releaseDate: "2027" }),
        expect.objectContaining({ libraryId: "empty-season", releaseDate: null }),
      ]));
    } finally {
      repository.close();
    }
  });

  it("serves list and detail from an upgraded legacy SQLite schema even when writes are prohibited", async () => {
    const { db, repository } = openLegacySqlite();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((db.pragma("table_info(tracked_seasons)") as { name: string }[]).map(({ name }) => name)).not.toContain("completed_at");
      expect(await repository.listMediaSaveHistory(scope.accountId)).toMatchObject([{ lastSavedAt: saved, completionVerified: 0 }]);
      db.pragma("query_only = ON");
      const write = vi.spyOn(repository, "recordMediaCompletion");
      for (const getList of [list, listAlias]) {
        const response = await getList(request("agent/library"));
        expect(response.status).toBe(200);
        const data = await response.json();
        expect(data.count).toBe(2);
        expect(data.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ libraryId: "film-anchor", acquiredAt: null, obtainedCount: 1, ...expected }),
          expect.objectContaining({ libraryId: "empty-season", obtainedCount: 0, completedAt: null, scheduledCleanupAt: null }),
        ]));
      }
      for (const getDetail of [detail, detailAlias]) {
        const response = await getDetail(request("agent/library/film"), params("film"));
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ item: { libraryId: "film-anchor", ...expected } });
      }
      vi.spyOn(repository, "listSavedMediaFiles").mockResolvedValueOnce(JSON.stringify([null, {
        file_id: "owned", directory_id: "directory", season_number: "0", acquired_at: "2025-01-03T00:00:00.000Z",
      }]) as unknown as SavedMediaRecord[]);
      const legacyFiles = await detail(request("agent/library/film"), params("film"));
      expect(legacyFiles.status).toBe(200);
      expect(await legacyFiles.json()).toMatchObject({ item: {
        acquiredAt: "2025-01-03T00:00:00.000Z", completedAt: "2025-01-03T00:00:00.000Z",
      } });
      expect(write).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("[library] invalid or missing media title", "missing-title", "orphan");
    } finally {
      repository.close();
    }
  });

  it("isolates a backfill write failure and still returns the calculated date", async () => {
    const { db, repository } = openLegacySqlite();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      db.exec(`
        INSERT INTO media_titles SELECT 'second-film', payload FROM media_titles WHERE id = 'film';
        INSERT INTO tracked_seasons SELECT 'second-anchor', 'second-film', account_id, connected_storage_id, payload
          FROM tracked_seasons WHERE id = 'film-anchor';
        CREATE TRIGGER fail_one_backfill BEFORE UPDATE ON tracked_seasons WHEN NEW.id = 'film-anchor'
          BEGIN SELECT RAISE(ABORT, 'fixture backfill write failure'); END;
      `);
      await backfillLibraryCompletions(repository);
      expect(log).toHaveBeenCalledWith("[media-completion] backfill write failed", expect.any(String),
        "film-anchor", expect.stringContaining("fixture backfill write failure"));
      expect((await repository.getTrackedSeasonState("second-anchor", scope))?.season.legacyCompletedAt).toBe(saved);
      const response = await detail(request("agent/library/film-anchor"), params("film-anchor"));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ item: expected });
      expect(mediaCleanupSchedule("invalid", { enabled: true, autoCleanupDays: 30 }))
        .toEqual({ completedAt: null, scheduledCleanupAt: null, cleanupRemainingDays: null });
      expect(mediaCleanupSchedule("+275760-09-13T00:00:00.000Z", { enabled: true, autoCleanupDays: 30 }).scheduledCleanupAt).toBeNull();
    } finally {
      repository.close();
    }
  });

  it("logs the stack of an operational failure and exposes a short JSON error", async () => {
    const { repository } = openLegacySqlite();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      vi.spyOn(repository, "listTrackedSeasonStates").mockRejectedValue(new Error("database unavailable\ninternal details"));
      const response = await list(request("agent/library"));
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ ok: false, error: "database unavailable" });
      expect(log).toHaveBeenCalledWith("[library] request failed", "list", expect.stringContaining("internal details"));
    } finally {
      repository.close();
    }
  });

  it.skipIf(!process.env.MEDIA_TRACK_POSTGRES_URL)("persists a completion with PostgreSQL's bound parameters", async () => {
    const repository = createPostgresWorkflowRepositorySync({ connectionString: process.env.MEDIA_TRACK_POSTGRES_URL! });
    const title = { id: "library-regression-film", title: "Postgres film", originalTitle: "", type: "movie" as const, tmdbId: 9354391, aliases: [], year: 2024 };
    const season = { id: "library-regression-anchor", mediaTitleId: title.id, seasonNumber: 0, totalEpisodes: 1,
      latestAiredEpisode: 1, latestAiredSource: "metadata" as const, status: "completed" as const,
      updatedAt: saved, qualityPreference: "", storageDirectoryId: "" };
    try {
      await repository.saveWorkflowRunSnapshot({
        ...scope, title, season,
        episodes: [{ trackedSeasonId: season.id, episodeCode: "S00E01", title: "", obtained: true, airDate: null,
          airStatus: "aired", metadataStatus: "confirmed", verifiedFileIds: [] }],
        workflowRun: { id: "library-regression-run", trackedSeasonId: season.id, kind: "movie_init", status: "succeeded",
          startedAt: saved, finishedAt: null, auditEvents: [] },
        resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
      });
      const state = await repository.getTrackedSeasonState(season.id, scope);
      expect(state).not.toBeNull();
      await repository.recordMediaCompletion(state!, saved, saved);
      expect((await repository.getTrackedSeasonState(season.id, scope))?.season).toMatchObject({
        legacyCompletedAt: saved, lastWorkCompletedAt: saved,
      });
      vi.mocked(getWorkflowRepository).mockReturnValue(repository);
      const response = await detail(request(`agent/library/${season.id}`), params(season.id));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ item: expected });
    } finally {
      await repository.untrackTitle(title.tmdbId, scope, "movie");
      await repository.close();
    }
  });
});
