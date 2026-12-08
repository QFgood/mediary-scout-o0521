import { broadcastScheduleKey, episodeCode, type BroadcastEpisode, type WorkflowRepository } from "@media-track/workflow";
import { connection, NextResponse, type NextRequest } from "next/server";
import { getWorkflowRepository } from "../workflow-runtime";
import { agentApiGuard } from "./guard";
import { getOwnerAccountId } from "./owner";

const DAY = 86_400_000;
const dateKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const weekday = (ms: number) => new Date(ms).getUTCDay() || 7;

function parseDate(value: string): number {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && dateKey(ms) === value ? ms : NaN;
}

function readRange(params: URLSearchParams, now: Date) {
  const zone = params.get("tzOffset");
  const offset = zone === null ? null : /^-?\d{1,4}$/.test(zone) ? Number(zone) : NaN;
  if (offset !== null && (!Number.isInteger(offset) || Math.abs(offset) > 14 * 60)) return null;
  const localTime = (ms: number) => {
    const instant = new Date(ms);
    return ms + (offset ?? -instant.getTimezoneOffset()) * 60_000;
  };
  const today = dateKey(localTime(now.getTime()));
  const todayMs = parseDate(today);
  const startInput = params.get("start"), endInput = params.get("end");
  const start = startInput !== null ? parseDate(startInput)
    : endInput !== null ? parseDate(endInput) - 6 * DAY : todayMs - (weekday(todayMs) - 1) * DAY;
  const end = endInput !== null ? parseDate(endInput) : start + 6 * DAY;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end - start >= 31 * DAY) return null;
  return { start, end, today, localTime };
}

type ScheduleItem = {
  workId: string; libraryId: string; storageId: string | null; title: string; posterUrl: string | null;
  mediaType: "tv" | "anime"; metadataSource: "tmdb" | "anilist"; seasonNumber: number;
  episodeNumber: number; episodeCode: string; episodeTitle?: string;
  airDate: string; airingAt: string | null; airTime: string | null; obtained: boolean;
  airStatus: "aired" | "today" | "upcoming";
};

function parseCache(raw: string | null): BroadcastEpisode[] | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((item): item is BroadcastEpisode => item != null && Number.isSafeInteger(item.episodeNumber) && item.episodeNumber > 0);
  } catch { return null; }
}

export async function readLibrarySchedule(request: NextRequest) {
  await connection();
  try {
    const access = await agentApiGuard(request);
    if (access instanceof NextResponse) return access;
    const accountId = access.accountId ?? await getOwnerAccountId();
    const params = request.nextUrl.searchParams;
    const range = readRange(params, new Date());
    if (!range) return NextResponse.json({ ok: false, error: "排期日期或时区无效，日期范围最多 31 天" }, { status: 400 });
    const repository = getWorkflowRepository();
    const states = await repository.listTrackedSeasonStates({ accountId, connectedStorageId: params.get("storageId") || null });
    const cache = new Map<string, ReturnType<WorkflowRepository["getAccountSetting"]>>();
    const days = Array.from({ length: (range.end - range.start) / DAY + 1 }, (_, index) => {
      const ms = range.start + index * DAY;
      return { date: dateKey(ms), weekday: weekday(ms), items: [] as ScheduleItem[] };
    });
    const byDate = new Map(days.map((day) => [day.date, day.items]));
    await Promise.all(states.map(async ({ title, season, episodes, connectedStorageId }) => {
      const mediaType = title.type;
      if (mediaType !== "tv" && mediaType !== "anime") return;
      const metadataSource = title.tmdbId === null ? "anilist" : "tmdb";
      const seasonNumber = season.seasonNumber;
      const key = broadcastScheduleKey(title, seasonNumber, season.metadataOrigin?.anilistId);
      let pending = cache.get(key);
      if (!pending) {
        pending = repository.getAccountSetting(accountId, key);
        cache.set(key, pending);
      }
      const tracked = new Map(episodes.map((episode) => [episode.episodeCode, episode]));
      const schedule = new Map<number, BroadcastEpisode>();
      for (const [code, episode] of tracked) {
        const match = /^S\d+E(\d+)$/.exec(code);
        if (match && episode.airDate) {
          const episodeNumber = Number(match[1]);
          schedule.set(episodeNumber, { episodeNumber, airDate: episode.airDate });
        }
      }
      for (const episode of parseCache(await pending) ?? season.broadcastSchedule ?? []) {
        schedule.set(episode.episodeNumber, { ...schedule.get(episode.episodeNumber), ...episode });
      }
      const poster = title.posterPath;
      const posterUrl = poster?.startsWith("/") ? `https://image.tmdb.org/t/p/w342${poster}` : poster?.startsWith("https://") ? poster : null;
      for (const episode of schedule.values()) {
        const instant = metadataSource === "anilist" && typeof episode.airingAt === "string" ? Date.parse(episode.airingAt) : NaN;
        const exact = Number.isFinite(instant);
        const local = exact ? new Date(range.localTime(instant)).toISOString() : null;
        const airDate = local?.slice(0, 10) ?? episode.airDate;
        if (!airDate) continue;
        const items = byDate.get(airDate);
        if (!items) continue;
        const code = episodeCode(seasonNumber, episode.episodeNumber);
        const state = tracked.get(code);
        const episodeTitle = (typeof episode.title === "string" ? episode.title.trim() : "") || state?.title?.trim();
        items.push({
          workId: title.id, libraryId: season.id, storageId: connectedStorageId ?? null, title: title.title, posterUrl,
          mediaType, metadataSource, seasonNumber, episodeNumber: episode.episodeNumber, episodeCode: code,
          ...(episodeTitle ? { episodeTitle } : {}), airDate, airingAt: exact ? new Date(instant).toISOString() : null,
          airTime: local?.slice(11, 16) ?? null, obtained: state?.obtained === true,
          airStatus: airDate === range.today ? "today" : airDate < range.today ? "aired" : "upcoming",
        });
      }
    }));
    for (const { items } of days) {
      items.sort((a, b) => (a.airTime ?? "24:00").localeCompare(b.airTime ?? "24:00") ||
        a.episodeNumber - b.episodeNumber || a.title.localeCompare(b.title) ||
        a.libraryId.localeCompare(b.libraryId) || (a.storageId ?? "").localeCompare(b.storageId ?? ""));
    }
    return NextResponse.json({ weekStart: days[0]!.date, weekEnd: days.at(-1)!.date, today: range.today, days });
  } catch (error) {
    console.error("[library-schedule] request failed", error);
    return NextResponse.json({ ok: false, error: "追剧表查询失败" }, { status: 500 });
  }
}
