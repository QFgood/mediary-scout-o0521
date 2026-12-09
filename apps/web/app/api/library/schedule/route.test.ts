import { broadcastScheduleKey, cacheBroadcastSchedule, episodeCode, InMemoryWorkflowRepository, type BroadcastEpisode, type MediaTitle } from "@media-track/workflow";
import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { getAccountScopedSettings, getTmdbAccesses, getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { getAniListClient } from "../../../../lib/anilist/server-client";
import { AniListClient } from "../../../../lib/anilist/client";
import { GET } from "./route";

vi.mock("next/server", async (load) => ({ ...await load<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../../../../lib/agent-api/guard", () => ({ agentApiGuard: vi.fn() }));
vi.mock("../../../../lib/agent-api/owner", () => ({ getOwnerAccountId: vi.fn() }));
vi.mock("../../../../lib/workflow-runtime", () => ({ getWorkflowRepository: vi.fn(), getAccountScopedSettings: vi.fn(), getTmdbAccesses: vi.fn() }));
vi.mock("../../../../lib/anilist/server-client", () => ({ getAniListClient: vi.fn() }));

const accountId = "owner";
const now = "2026-12-09T08:00:00.000Z";
const request = (query = "tzOffset=480") => new NextRequest("https://scout.test/api/library/schedule?" + query);

describe("GET /api/library/schedule", () => {
  let repository: InMemoryWorkflowRepository;
  const tmdbFetch = vi.fn<typeof fetch>();
  const aniListClient = new AniListClient();
  const details = vi.spyOn(aniListClient, "details");
  beforeEach(() => {
    vi.clearAllMocks();
    tmdbFetch.mockResolvedValue(Response.json({ season_number: 1, episodes: [] }));
    details.mockResolvedValue(null);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    vi.mocked(agentApiGuard).mockResolvedValue({ accountId: null });
    vi.mocked(getOwnerAccountId).mockResolvedValue(accountId);
    repository = new InMemoryWorkflowRepository();
    vi.mocked(getWorkflowRepository).mockReturnValue(repository);
    vi.mocked(getAccountScopedSettings).mockReturnValue({ getSetting: async () => null, getOwnSetting: async () => null });
    vi.mocked(getTmdbAccesses).mockResolvedValue([{ baseURL: "https://tmdb.test", fetchImpl: tmdbFetch }]);
    vi.mocked(getAniListClient).mockResolvedValue(aniListClient);
  });
  afterEach(() => vi.useRealTimers());

  async function track(title: MediaTitle, schedule: BroadcastEpisode[] | undefined, { seasonNumber = 1, localDate = null, storageId = "drive", obtained = true }: {
    seasonNumber?: number; localDate?: string | null; storageId?: string; obtained?: boolean;
  } = {}) {
    const id = `${title.id}_s${seasonNumber}`;
    const season = {
      id, mediaTitleId: title.id, seasonNumber, status: "active" as const, qualityPreference: "4K", storageDirectoryId: "",
      totalEpisodes: 5, latestAiredEpisode: 1, latestAiredSource: "metadata" as const,
    };
    await repository.saveWorkflowRunSnapshot({
      accountId, connectedStorageId: storageId, title, season,
      workflowRun: { id: `run-${id}`, kind: "type2_init", status: "succeeded", trackedSeasonId: id,
        startedAt: now, finishedAt: now, auditEvents: [] },
      episodes: [{ trackedSeasonId: id, episodeCode: episodeCode(seasonNumber, 1), title: "", airDate: localDate,
        obtained, verifiedFileIds: [], metadataStatus: "confirmed", airStatus: "aired" }],
      resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
    });
    if (schedule) await cacheBroadcastSchedule(repository, accountId, title, { seasonNumber, broadcastSchedule: schedule });
  }

  const tmdb: MediaTitle = { id: "tmdb_tv_42", tmdbId: 42, title: "剧集", originalTitle: "", type: "tv", year: 2026, aliases: [], posterPath: "/tmdb.jpg" };
  const anilist: MediaTitle = { id: "anilist_anime_75", tmdbId: null, anilistId: 75, source: "anilist",
    title: "动漫", originalTitle: "", type: "anime", year: 2026, aliases: [], posterPath: "https://cdn.example/anime.jpg" };

  it("backfills legacy tracked seasons from both providers, persists dates, and refreshes only after TTL or on demand", async () => {
    await track(tmdb, undefined);
    await track(anilist, undefined);
    tmdbFetch.mockImplementation(async () => Response.json({ season_number: 1,
      episodes: [{ episode_number: 1, air_date: "2026-12-09", name: "单集名" }] }));
    details.mockResolvedValue({ source: "anilist", anilistId: 75, title: "动漫", originalTitle: "", aliases: [],
      mediaType: "anime", year: 2026, posterUrl: null, overview: "", episodeCount: 2,
      airingEpisodes: [{ episode: 1, airingAt: Date.parse(now) / 1000 }],
      nextAiringEpisode: { episode: 2, airingAt: Date.parse("2026-12-10T12:00:00.000Z") / 1000 } });

    const first = await GET(request());
    expect(first.status).toBe(200);
    const body = await first.json();
    expect(body.days[2].items).toMatchObject([{ metadataSource: "anilist", airTime: "16:00" }, { metadataSource: "tmdb", episodeTitle: "单集名" }]);
    expect(body.days[3].items).toMatchObject([{ metadataSource: "anilist", episodeNumber: 2, airTime: "20:00" }]);
    for (const title of [tmdb, anilist]) {
      const raw = await repository.getAccountSetting(accountId, broadcastScheduleKey(title, 1));
      expect(JSON.parse(raw!)).toMatchObject({ fetchedAt: now, episodes: expect.any(Array) });
    }
    expect(await (await GET(request())).json()).toEqual(body);
    expect(tmdbFetch).toHaveBeenCalledTimes(1);
    expect(details).toHaveBeenCalledTimes(1);
    expect((await GET(request("tzOffset=480&refresh=1"))).status).toBe(200);
    expect(tmdbFetch).toHaveBeenCalledTimes(2);
    expect(details).toHaveBeenLastCalledWith(75, expect.objectContaining({ refresh: true }));
    vi.setSystemTime(new Date("2026-12-09T14:01:00.000Z"));
    expect((await GET(request())).status).toBe(200);
    expect(tmdbFetch).toHaveBeenCalledTimes(3);
    expect(details).toHaveBeenCalledTimes(3);
  });

  it("keeps recent completed broadcasts and other works when a provider fails, skipping old completed seasons", async () => {
    await track({ ...tmdb, tmdbStatus: "Ended" }, undefined, { localDate: "2026-12-08", obtained: false });
    await track({ ...tmdb, id: "old-tv", tmdbId: 11, tmdbStatus: "Ended" }, undefined, { localDate: "2025-09-01" });
    await track(anilist, [{ episodeNumber: 1, airingAt: now }]);
    tmdbFetch.mockRejectedValue(new Error("network unavailable"));
    const response = await GET(request());
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.days[1].items).toMatchObject([{ metadataSource: "tmdb", airStatus: "aired", obtained: false }]);
    expect(body.days[2].items).toMatchObject([{ metadataSource: "anilist", obtained: true }]);
    expect(tmdbFetch).toHaveBeenCalledTimes(1);
    expect(details).not.toHaveBeenCalled();
  });

  it("shares concurrent backfills and limits upstream work to three requests", async () => {
    for (const tmdbId of [1, 2, 3, 4, 5]) await track({ ...tmdb, id: `tv-${tmdbId}`, tmdbId }, undefined);
    let active = 0;
    let peak = 0;
    tmdbFetch.mockImplementation(async () => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return Response.json({ season_number: 1, episodes: [{ episode_number: 1, air_date: "2026-12-09" }] });
    });
    const responses = await Promise.all([GET(request()), GET(request())]);
    for (const response of responses) expect((await response.json()).days[2].items).toHaveLength(5);
    expect(tmdbFetch).toHaveBeenCalledTimes(5);
    expect(peak).toBe(3);
  });

  it("uses stored TMDB dates and AniList times, with a fallback for legacy dates and an empty day", async () => {
    await track(tmdb, [{ episodeNumber: 1, airDate: "2026-12-09", title: "单集名" }], { seasonNumber: 2 });
    await track(anilist, [{ episodeNumber: 3, airingAt: "2026-12-08T16:30:00.000Z" }], { localDate: "2026-12-08" });
    await track({ ...tmdb, id: "tmdb_movie_47", tmdbId: 47, type: "movie" }, [{ episodeNumber: 1, airDate: "2026-12-09" }]);
    const response = await GET(request());
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ weekStart: "2026-12-07", weekEnd: "2026-12-13", today: "2026-12-09" });
    expect(result.days).toHaveLength(7);
    expect(result.days[0]).toEqual({ date: "2026-12-07", weekday: 1, items: [] });
    expect(result.days[1].items).toMatchObject([{ metadataSource: "anilist", airingAt: null, airStatus: "aired", obtained: true }]);
    expect(result.days[2].items).toMatchObject([
      { workId: anilist.id, metadataSource: "anilist", episodeCode: "S01E03", airingAt: "2026-12-08T16:30:00.000Z",
        airTime: "00:30", airDate: "2026-12-09", airStatus: "today", obtained: false },
      { workId: tmdb.id, libraryId: "tmdb_tv_42_s2", metadataSource: "tmdb", episodeCode: "S02E01",
        episodeTitle: "单集名", airingAt: null, airDate: "2026-12-09", obtained: true },
    ]);
  });

  it("applies the offset to week boundaries and returns all dates across a week boundary", async () => {
    vi.setSystemTime(new Date("2026-12-06T16:00:00.000Z"));
    expect(await (await GET(request())).json()).toMatchObject({ weekStart: "2026-12-07", today: "2026-12-07" });
    await track(anilist, [{ episodeNumber: 1, airingAt: "2026-12-13T15:30:00.000Z" }]);
    const result = await (await GET(request("start=2026-12-10&end=2026-12-16&tzOffset=480&storageId=drive"))).json();
    expect(result.days).toHaveLength(7);
    expect(result.days[3]).toMatchObject({ date: "2026-12-13", weekday: 7, items: [{ airTime: "23:30", airStatus: "upcoming" }] });
    expect(result.days[6]).toEqual({ date: "2026-12-16", weekday: 3, items: [] });
    const excluded = await (await GET(request("start=2026-12-10&storageId=other"))).json();
    expect(excluded.days.every((day: { items: unknown[] }) => day.items.length === 0)).toBe(true);
  });

  it("rejects invalid and oversized ranges and keeps the existing API authorization", async () => {
    for (const query of ["start=2026-02-30", "tzOffset=1500", "start=2026-11-01&end=2026-12-30"]) {
      expect((await GET(request(query))).status).toBe(400);
    }
    vi.mocked(agentApiGuard).mockResolvedValue(NextResponse.json({}, { status: 403 }));
    expect((await GET(request())).status).toBe(403);
  });
});
