import { expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { AniListClient } from "../../../../lib/anilist/client";
import { tomatoScore } from "../../../../lib/agent-api/discover";
import { GET } from "./route";

const mocks = vi.hoisted(() => ({ tmdb: vi.fn(), library: vi.fn(), omdb: vi.fn(), anime: vi.fn() }));
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("undici", () => ({ fetch: mocks.omdb }));
vi.mock("@media-track/workflow", async original => ({ ...await original<typeof import("@media-track/workflow")>(), fetchTmdbList: mocks.tmdb }));
vi.mock("../../../../lib/agent-api/guard", () => ({ agentApiGuard: async () => ({ accountId: "viewer" }) }));
vi.mock("../../../../lib/agent-api/owner", () => ({ getOwnerAccountId: vi.fn() }));
vi.mock("../../../../lib/workflow-runtime", () => ({
  getWorkflowRepository: () => ({ listTrackedSeasonStates: mocks.library }),
  getAccountScopedSettings: () => ({ getSetting: async () => null }),
  getTmdbAccesses: async () => [],
}));
vi.mock("../../../../lib/anilist/server-client", () => ({ getAniListClient: async () => new AniListClient({ fetch: mocks.anime }) }));

const load = async (category: string) => (await GET(new NextRequest(
  "https://scout.test/api/agent/discover?storageId=drive&category=" + category,
))).json();

it.each(["movie", "tv"])("filters scoped %s and enriches only remaining candidates", async category => {
  mocks.library.mockResolvedValue([{ title: { tmdbId: 1, type: category }, season: {} }]);
  mocks.tmdb.mockResolvedValueOnce({ results: [{ id: 1 }, { id: 2, name: "测试", vote_average: 8.2 }], total_pages: 2 })
    .mockResolvedValueOnce(category === "movie" ? { runtime: 101 } : { number_of_seasons: 2 });
  const result = await load(category);
  expect(mocks.library).toHaveBeenCalledWith({ accountId: "viewer", connectedStorageId: "drive" });
  expect(result.items).toMatchObject([{ tmdbId: 2, mediaType: category, tmdbScore: 8.2, rottenTomatoes: null,
    ...(category === "movie" ? { runtime: 101 } : { seasonNumbers: [1, 2] }) }]);
});

it("maps anime scores and excludes tracked season ids", async () => {
  mocks.library.mockResolvedValue([{ title: { tmdbId: null }, season: { metadataOrigin: { anilistId: 7 } } }]);
  mocks.anime.mockResolvedValue(Response.json({ data: { Page: { pageInfo: { hasNextPage: false },
    media: [7, 8].map(id => ({ id, type: "ANIME", isAdult: false, countryOfOrigin: "JP",
      title: { native: "アニメ", english: "Anime", romaji: null }, synonyms: ["动画"], description: "概要",
      coverImage: null, startDate: null, seasonYear: 2026, season: "SPRING", episodes: 12,
      format: "TV", status: "FINISHED", popularity: 42, averageScore: 91, genres: ["Action"] })),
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
