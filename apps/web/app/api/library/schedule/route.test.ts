import { cacheBroadcastSchedule, episodeCode, InMemoryWorkflowRepository, type BroadcastEpisode, type MediaTitle } from "@media-track/workflow";
import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { GET } from "./route";

vi.mock("next/server", async (load) => ({ ...await load<typeof import("next/server")>(), connection: async () => {} }));
vi.mock("../../../../lib/agent-api/guard", () => ({ agentApiGuard: vi.fn() }));
vi.mock("../../../../lib/agent-api/owner", () => ({ getOwnerAccountId: vi.fn() }));
vi.mock("../../../../lib/workflow-runtime", () => ({ getWorkflowRepository: vi.fn() }));

const accountId = "owner";
const now = "2026-12-09T08:00:00.000Z";
const request = (query = "tzOffset=480") => new NextRequest("https://scout.test/api/library/schedule?" + query);

describe("GET /api/library/schedule", () => {
  let repository: InMemoryWorkflowRepository;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));
    vi.mocked(agentApiGuard).mockResolvedValue({ accountId: null });
    vi.mocked(getOwnerAccountId).mockResolvedValue(accountId);
    repository = new InMemoryWorkflowRepository();
    vi.mocked(getWorkflowRepository).mockReturnValue(repository);
  });
  afterEach(() => vi.useRealTimers());

  async function track(title: MediaTitle, schedule: BroadcastEpisode[], { seasonNumber = 1, localDate = null, storageId = "drive" }: {
    seasonNumber?: number; localDate?: string | null; storageId?: string;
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
        obtained: true, verifiedFileIds: [], metadataStatus: "confirmed", airStatus: "aired" }],
      resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [],
    });
    await cacheBroadcastSchedule(repository, accountId, title, { seasonNumber, broadcastSchedule: schedule });
  }

  const tmdb: MediaTitle = { id: "tmdb_tv_42", tmdbId: 42, title: "剧集", originalTitle: "", type: "tv", year: 2026, aliases: [], posterPath: "/tmdb.jpg" };
  const anilist: MediaTitle = { id: "anilist_anime_75", tmdbId: null, anilistId: 75, source: "anilist",
    title: "动漫", originalTitle: "", type: "anime", year: 2026, aliases: [], posterPath: "https://cdn.example/anime.jpg" };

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
