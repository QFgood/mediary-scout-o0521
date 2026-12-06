import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { getAgentMediaSearchProvider } from "../../../../lib/agent-api/search";
import { getAniListSearchView } from "../../../../lib/anilist/search";
import { getAniListClient } from "../../../../lib/anilist/server-client";
import { AniListClient } from "../../../../lib/anilist/client";
import { GET } from "./route";

vi.mock("next/server", async () => {
  const actual = await vi.importActual<typeof import("next/server")>("next/server");
  return { ...actual, connection: vi.fn().mockResolvedValue(undefined) };
});
vi.mock("../../../../lib/agent-api/guard", () => ({ agentApiGuard: vi.fn() }));
vi.mock("../../../../lib/agent-api/owner", () => ({ getOwnerAccountId: vi.fn() }));
vi.mock("../../../../lib/workflow-runtime", () => ({ getWorkflowRepository: vi.fn() }));
vi.mock("../../../../lib/agent-api/search", () => ({ getAgentMediaSearchProvider: vi.fn() }));

vi.mock("../../../../lib/anilist/search", () => ({ getAniListSearchView: vi.fn() }));
vi.mock("../../../../lib/anilist/server-client", () => ({ getAniListClient: vi.fn() }));

describe("GET /api/agent/search", () => {
  const searchMedia = vi.fn();
  const request = (params: Record<string, string>) =>
    new NextRequest("https://scout.example/api/agent/search?" + new URLSearchParams(params));

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getWorkflowRepository).mockReturnValue(new InMemoryWorkflowRepository());
    vi.mocked(agentApiGuard).mockResolvedValue({ accountId: null });
    vi.mocked(getOwnerAccountId).mockResolvedValue("owner");
    vi.mocked(getAgentMediaSearchProvider).mockResolvedValue({ searchMedia });
  });

  it("requires the agent token before looking up an account or provider", async () => {
    vi.mocked(agentApiGuard).mockResolvedValue(NextResponse.json({ error: "unauthorized" }, { status: 401 }));
    const response = await GET(request({ query: "Test" }));
    expect(response.status).toBe(401);
    expect(getOwnerAccountId).not.toHaveBeenCalled();
    expect(searchMedia).not.toHaveBeenCalled();
  });

  it("uses the signed-in account scope for cookie requests", async () => {
    vi.mocked(agentApiGuard).mockResolvedValue({ accountId: "member" });
    searchMedia.mockResolvedValue([]);
    expect((await GET(request({ query: "Test" }))).status).toBe(200);
    expect(getAgentMediaSearchProvider).toHaveBeenCalledWith("member");
    expect(getOwnerAccountId).not.toHaveBeenCalled();
  });

  it("returns even a single matching title with its identity and seasons", async () => {
    searchMedia.mockResolvedValue([
      { tmdbId: 1, title: "Same title", originalTitle: "Film", mediaType: "movie", year: 2024, overview: "", seasons: [] },
      { tmdbId: 2, title: "Same title", originalTitle: "Series", mediaType: "tv", year: 2025, overview: "Synopsis", posterPath: "/series.jpg",
        seasons: [{ seasonNumber: 2 }, { seasonNumber: 1 }, { seasonNumber: 2 }] },
    ]);
    const response = await GET(request({ query: "  Same title  ", type: "tv" }));
    expect(response.status).toBe(200);
    expect(getAgentMediaSearchProvider).toHaveBeenCalledWith("owner");
    expect(searchMedia).toHaveBeenCalledWith({ query: "Same title" });
    expect(await response.json()).toEqual({ items: [
      { tmdbId: 2, title: "Same title", originalTitle: "Series", type: "tv", year: 2025, overview: "Synopsis", posterPath: "/series.jpg",
        seasonNumbers: [1, 2], libraryStatus: "none", lastSavedAt: null },
    ] });
  });

  it("shows a retained date for a cleaned movie while offering acquisition again", async () => {
    const repository = vi.mocked(getWorkflowRepository)();
    const date = "2026-12-05T03:00:00.000Z";
    vi.spyOn(repository, "listMediaSaveHistory").mockResolvedValue([{
      source: "tmdb", externalId: "movie:1", mediaType: "movie", title: "Saved film",
      lastSavedAt: date, cleanedAt: "2027-01-04T03:00:00.000Z",
    }]);
    searchMedia.mockResolvedValue([
      { tmdbId: 1, title: "Saved film", originalTitle: "Saved film", mediaType: "movie", year: 2025, overview: "", seasons: [] },
    ]);
    const response = await GET(request({ query: "Saved film" }));
    expect(await response.json()).toMatchObject({
      items: [{ tmdbId: 1, libraryStatus: "none", lastSavedAt: date }],
    });
  });

  it("uses the owner's AniList client and identifies results and reservations", async () => {
    vi.mocked(getAniListSearchView).mockResolvedValue({
      query: "作品",
      state: "ready",
      candidates: [{
        source: "anilist", anilistId: 42, title: "作品", originalTitle: "作品",
        mediaType: "anime", year: 2027, aliases: [], posterUrl: "https://example.test/poster.jpg",
        overview: "简介", episodeCount: 12, status: "NOT_YET_RELEASED",
      }],
    });
    const response = await GET(request({ query: "作品", source: "anilist" }));
    expect(getAniListClient).toHaveBeenCalledWith("owner");
    expect(searchMedia).not.toHaveBeenCalled();
    expect(await response.json()).toEqual({ source: "anilist", items: [{
      anilistId: 42, title: "作品", originalTitle: "作品", type: "anime", year: 2027,
      overview: "简介", posterUrl: "https://example.test/poster.jpg", episodeCount: 12, reserve: true, libraryStatus: "none", lastSavedAt: null,
    }] });
  });

  it("reports an AniList provider failure without falling back to TMDB", async () => {
    vi.mocked(getAniListSearchView).mockResolvedValue({ query: "Test", state: "provider_error", candidates: [] });
    expect((await GET(request({ query: "Test", source: "anilist" }))).status).toBe(502);
    expect(searchMedia).not.toHaveBeenCalled();
  });

  it.each([1, 2, 3])("folds SAKAMOTO DAYS without detail requests, with %s acquired seasons", async (acquired) => {
    const entry = (id: number, name: string, format: string, year: number) => ({
      id, type: "ANIME", isAdult: false, countryOfOrigin: "JP", title: { native: name, romaji: null, english: null },
      description: null, coverImage: null, startDate: { year }, seasonYear: year, season: null,
      episodes: 2, format, status: "FINISHED", popularity: null,
    });
    const first = entry(1, "SAKAMOTO DAYS", "TV", 2025);
    const partTwo = entry(2, "SAKAMOTO DAYS 第 2 クール", "ONA", 2025);
    const sequel = entry(3, "SAKAMOTO DAYS 第2期", "TV_SHORT", 2026);
    const film = entry(4, "SAKAMOTO DAYS 劇場版", "MOVIE", 2026);
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      expect(JSON.parse(String(init?.body)).query).toContain("relations { edges { relationType node { id format startDate");
      return Response.json({ data: { Page: { media: [
        { ...sequel, relations: { edges: [{ relationType: "PREQUEL", node: partTwo }] } },
        { ...film, relations: { edges: [{ relationType: "PREQUEL", node: first }] } },
        { ...partTwo, relations: { edges: [{ relationType: "PREQUEL", node: first }] } },
        { ...first, relations: { edges: [{ relationType: "SEQUEL", node: film }] } },
      ] } } });
    });
    const real = await vi.importActual<typeof import("../../../../lib/anilist/search")>("../../../../lib/anilist/search");
    vi.mocked(getAniListSearchView).mockImplementationOnce(real.getAniListSearchView);
    vi.mocked(getAniListClient).mockResolvedValue(new AniListClient({ fetch }));
    const repo = vi.mocked(getWorkflowRepository)();
    const saved = "2026-02-03T00:00:00.000Z";
    for (const [index, media] of [first, partTwo, sequel].entries()) {
      const titleId = `anilist_anime_${media.id}`;
      const seasonId = `${titleId}_s1`;
      const date = index === 0 ? saved : "2026-01-01T00:00:00.000Z";
      await repo.saveWorkflowRunSnapshot({ accountId: "owner",
        title: { id: titleId, tmdbId: null, source: "anilist", anilistId: media.id, type: "anime", title: media.title.native,
          originalTitle: media.title.native, year: media.seasonYear, aliases: [], anilistStatus: "FINISHED" },
        season: { id: seasonId, mediaTitleId: titleId, seasonNumber: 1, status: "active", qualityPreference: "4K",
          storageDirectoryId: "", totalEpisodes: 2, latestAiredEpisode: 2, latestAiredSource: "metadata" },
        episodes: [1, 2].map((episode) => ({ trackedSeasonId: seasonId, episodeCode: `S01E0${episode}`, airDate: null, title: "",
          obtained: index < acquired || (index === 1 && episode === 1), obtainedAt: date, airStatus: "aired", metadataStatus: "confirmed",
          verifiedFileIds: [] })),
        workflowRun: { id: titleId, kind: "type2_init", trackedSeasonId: seasonId, status: "succeeded",
          startedAt: date, finishedAt: date, auditEvents: [] },
        resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
      });
    }
    const newest = "2026-03-01T00:00:00.000Z";
    vi.spyOn(repo, "listMediaSaveHistory").mockResolvedValue([{ source: "anilist", externalId: "2", mediaType: "anime",
      title: partTwo.title.native, lastSavedAt: newest, cleanedAt: "2026-04-01T00:00:00.000Z", completionVerified: 1 }]);
    const response = await GET(request({ query: "SAKAMOTO DAYS", source: "anilist" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: [
      { anilistId: 1, title: "SAKAMOTO DAYS", seasonCount: 3, libraryStatus: acquired === 3 ? "acquired" : "missing", lastSavedAt: newest },
      { anilistId: 4, type: "movie", libraryStatus: "none", lastSavedAt: null },
    ] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("returns an empty list for a miss and rejects invalid type", async () => {
    searchMedia.mockResolvedValue([]);
    const empty = await GET(request({ query: "No match" }));
    expect(await empty.json()).toEqual({ items: [] });
    const invalid = await GET(request({ query: "Test", type: "person" }));
    expect(invalid.status).toBe(400);
    expect(searchMedia).toHaveBeenCalledTimes(1);
  });
});
