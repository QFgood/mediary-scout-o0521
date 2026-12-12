import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AniListClient } from "../../../../lib/anilist/client";
import { tomatoScore } from "../../../../lib/agent-api/discover";
import { discoverWindow } from "../../../../lib/agent-api/discover-ranking";
import { preheat } from "../../../../lib/agent-api/discover-cache";
import { GET } from "./route";

const mocks = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), tmdb: vi.fn(), library: vi.fn(), omdb: vi.fn(), anime: vi.fn() }));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("undici", () => ({ fetch: mocks.omdb }));
vi.mock("@media-track/workflow", async original => ({ ...await original<typeof import("@media-track/workflow")>(), fetchTmdbList: mocks.tmdb }));
vi.mock("../../../../lib/agent-api/guard", () => ({ agentApiGuard: async () => ({ accountId: "viewer" }) }));
vi.mock("../../../../lib/agent-api/owner", () => ({ getOwnerAccountId: vi.fn() }));
vi.mock("../../../../lib/workflow-runtime", () => ({
  getWorkflowRepository: () => ({ getDiscoverCache: mocks.read, putDiscoverCache: mocks.write, listTrackedMedia: mocks.library }),
  getAccountScopedSettings: () => ({ getSetting: async () => null }),
  getTmdbAccesses: async () => [],
}));
vi.mock("../../../../lib/anilist/server-client", () => ({ getAniListClient: async () => new AniListClient({ fetch: mocks.anime }) }));

const load = async (category: string) => (await GET(new NextRequest(
  "https://scout.test/api/agent/discover?storageId=drive&category=" + category,
))).json();

it.each(["movie", "tv"])("filters scoped %s after enriching a reusable snapshot", async category => {
  mocks.library.mockResolvedValue([{ title: { tmdbId: 1, type: category }, season: {} }]);
  const field = category === "movie" ? "release_date" : "first_air_date";
  const row = { [field]: discoverWindow().today, vote_count: 55, vote_average: 8.2 };
  mocks.tmdb.mockResolvedValueOnce({ results: [{ id: 1, ...row }, { id: 2, name: "测试", ...row }], total_pages: 1 })
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce(category === "movie" ? { runtime: 101 } : { number_of_seasons: 2 });
  const result = await load(category);
  const prefix = category === "movie" ? "primary_release_date" : "first_air_date";
  expect(mocks.tmdb).toHaveBeenCalledWith([], "discover/" + category, expect.objectContaining({
    [prefix + ".gte"]: discoverWindow().start, [prefix + ".lte"]: discoverWindow().today,
    "vote_average.gte": category === "movie" ? "6" : "6.5", "vote_count.gte": category === "movie" ? "50" : "30",
  }));
  expect(mocks.library).toHaveBeenCalledWith({ accountId: "viewer", connectedStorageId: "drive" });
  expect(result.items).toMatchObject([{ tmdbId: 2, mediaType: category, tmdbScore: 8.2, rottenTomatoes: null,
    ...(category === "movie" ? { runtime: 101 } : { seasonNumbers: [1, 2] }) }]);
});

it("maps anime scores and excludes tracked season ids", async () => {
  mocks.library.mockResolvedValue([{ title: { tmdbId: null }, season: { metadataOrigin: { anilistId: 7 } } }]);
  const [year, month, day] = discoverWindow().today.split("-").map(Number);
  mocks.anime.mockResolvedValueOnce(Response.json({ data: { Page: { pageInfo: { hasNextPage: false },
    media: [7, 8, 9, 10].map(id => ({ id, type: "ANIME", isAdult: false, countryOfOrigin: "JP",
      title: { native: "アニメ", english: "Anime", romaji: null }, synonyms: ["动画"], description: "概要",
      coverImage: null, startDate: { year: id === 9 ? 1999 : year, month, day }, seasonYear: year, season: "SPRING", episodes: 12,
      format: "TV", status: "FINISHED", popularity: id === 10 ? 1 : 4200, averageScore: 91, genres: ["Action"] })),
  } } }));
  expect((await load("anime")).items).toMatchObject([{ anilistId: 8, title: "动画", anilistScore: 91, episodeCount: 12 }]);
});

it("never waits for OMDb, skips missing keys and reuses successful scores", async () => {
  expect(tomatoScore("tt123", undefined)).toBeNull();
  expect(mocks.omdb).not.toHaveBeenCalled();
  mocks.omdb.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json({
    Ratings: [{ Source: "Rotten Tomatoes", Value: "92%" }],
  }));
  expect(tomatoScore("tt111", "key")).toBeNull();
  expect(tomatoScore("tt123", "key")).toBeNull();
  await vi.waitFor(() => expect(tomatoScore("tt123", "key")).toBe("92%"));
  expect(mocks.omdb).toHaveBeenCalledTimes(2);
});

it("rolls over at local 04:00 and clamps the 18-month window at month end", () => {
  vi.stubEnv("TZ", "Asia/Shanghai");
  try {
    expect(discoverWindow(new Date("2026-08-31T03:59:00+08:00"))).toMatchObject({
      cycleDate: "2026-08-30", expiresAt: "2026-08-30T20:00:00.000Z", start: "2025-02-28",
    });
    expect(discoverWindow(new Date("2026-08-31T04:01:00+08:00")).cycleDate).toBe("2026-08-31");
  } finally { vi.unstubAllEnvs(); }
});

it("ranks recent popular films first, caches ratings and filters newly tracked media on every hit", async () => {
  const { start, today } = discoverWindow();
  const row = { release_date: today, vote_count: 60, vote_average: 8, popularity: 100 };
  mocks.write.mockClear();
  const cache = new Map<string, string>();
  mocks.read.mockImplementation((_, category) => cache.get(category));
  mocks.write.mockImplementation((_, category, data) => cache.set(category, data));
  mocks.tmdb.mockImplementation(async (_, path, params) => {
    if (path === "discover/movie") {
      expect(params).toMatchObject({ "primary_release_date.gte": start, "primary_release_date.lte": today });
      return { total_pages: 1, results: [
        { ...row, id: 1, release_date: start, vote_average: 9 },
        { ...row, id: 2 }, { ...row, id: 3, release_date: "1990-01-01" },
        { ...row, id: 4, vote_count: 49 }, { ...row, id: 5, vote_average: 5 },
        { ...row, id: 6, release_date: "2099-01-01" },
      ] };
    }
    if (path === "discover/tv") throw new Error("offline");
    return { external_ids: { imdb_id: "tt00001" } };
  });
  mocks.anime.mockRejectedValue(new Error("offline"));
  mocks.omdb.mockImplementation(async () => Response.json({ Ratings: [{ Source: "Rotten Tomatoes", Value: "90%" }] }));
  vi.stubEnv("OMDB_API_KEY", "secret");
  try {
    await preheat("viewer");
    expect(cache.get("movie")).not.toContain("secret");
    mocks.tmdb.mockClear();
    mocks.library.mockResolvedValue([]);
    expect((await load("movie")).items).toMatchObject([{ tmdbId: 2, rottenTomatoes: "90%" }, { tmdbId: 1 }]);
    mocks.library.mockResolvedValue([{ title: { tmdbId: 2, type: "movie" }, season: {} }]);
    expect((await load("movie")).items).toMatchObject([{ tmdbId: 1 }]);
    expect(mocks.tmdb).not.toHaveBeenCalled();
    mocks.tmdb.mockRejectedValue(new Error("offline"));
    await preheat("viewer", true);
    expect((await load("movie&refresh=1")).items).toMatchObject([{ tmdbId: 1 }]);
    expect(mocks.write).toHaveBeenCalledTimes(1);
  } finally { vi.unstubAllEnvs(); }
});
