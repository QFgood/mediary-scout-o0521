import { InMemoryWorkflowRepository } from "@media-track/workflow";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { getAgentMediaSearchProvider } from "../../../../lib/agent-api/search";
import { getAniListSearchView } from "../../../../lib/anilist/search";
import { getAniListClient } from "../../../../lib/anilist/server-client";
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

  it("returns an empty list for a miss and rejects invalid type", async () => {
    searchMedia.mockResolvedValue([]);
    const empty = await GET(request({ query: "No match" }));
    expect(await empty.json()).toEqual({ items: [] });
    const invalid = await GET(request({ query: "Test", type: "person" }));
    expect(invalid.status).toBe(400);
    expect(searchMedia).toHaveBeenCalledTimes(1);
  });
});
