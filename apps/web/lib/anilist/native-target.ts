import { movieAnchorSeason, type PreparedTrackingTarget } from "@media-track/workflow";
import type { AniListSeriesChain } from "./client";
import type { AniListMetadata } from "./mapper";

export function aniListBroadcastSchedule(media: AniListMetadata) {
  const byEpisode = new Map<number, string>();
  for (const { episode, airingAt } of [...media.airingEpisodes ?? [], ...(media.nextAiringEpisode ? [media.nextAiringEpisode] : [])]) {
    const date = new Date(airingAt * 1000);
    if (airingAt > 0 && Number.isFinite(date.getTime())) byEpisode.set(episode, date.toISOString());
  }
  return [...byEpisode].map(([episodeNumber, airingAt]) => ({ episodeNumber, airingAt }));
}

export type NativeAniListTarget =
  | { supported: true; target: PreparedTrackingTarget }
  | { supported: false; reason: string };

/** Each AniList entry owns its episode range; S01 is an internal group, never a series mapping. */
export function prepareNativeAniListTarget(media: AniListMetadata, now = Date.now()): NativeAniListTarget {
  if (!["TV", "TV_SHORT", "ONA", "OVA", "MOVIE"].includes(media.format ?? "")) {
    return { supported: false, reason: "此类型暂不支持动画条目获取。" };
  }
  if (!Number.isSafeInteger(media.anilistId) || media.anilistId <= 0 || media.anilistId > 2_147_483_647 || !media.title.trim()) {
    return { supported: false, reason: "AniList 作品标识或标题无效。" };
  }
  const pendingCount = media.status === "NOT_YET_RELEASED" && media.episodeCount === null;
  const count = media.format === "MOVIE" ? 1 : pendingCount ? 0 : media.episodeCount;
  if (count === null || (!count && !pendingCount) || !Number.isSafeInteger(count) || count < 0 || count > 2000) {
    return { supported: false, reason: "AniList 尚未提供有效的条目总集数，暂无法确定获取范围。" };
  }
  if (media.status === "CANCELLED") return { supported: false, reason: "该动画已取消播出，暂不提交获取。" };
  const aired = (media.airingEpisodes ?? []).filter((episode) => episode.airingAt * 1000 <= now).map((episode) => episode.episode);
  let latest = media.status === "FINISHED" ? count : Math.max(0, ...aired);
  if (media.nextAiringEpisode) {
    // A cached 'next' episode may now be airing: do not count it as aired without a fresh schedule.
    latest = Math.max(latest, media.nextAiringEpisode.episode - 1);
  }
  if (latest > count) return { supported: false, reason: "AniList 播出集号超出条目总集数，无法确认相对集号，请稍后重试。" };
  if (media.status === "NOT_YET_RELEASED") latest = 0;
  const knownSchedule = media.status === "FINISHED" || media.status === "NOT_YET_RELEASED" || media.nextAiringEpisode != null || aired.length > 0;
  const id = `anilist_anime_${media.anilistId}`;
  if (media.format === "MOVIE") {
    return { supported: true, target: { title: {
      id, source: "anilist", anilistId: media.anilistId, tmdbId: null, type: "movie",
      title: media.title, originalTitle: media.originalTitle, aliases: media.aliases, year: media.year ?? 0,
      anilistStatus: media.status ?? "UNKNOWN", releaseDate: media.releaseDate ?? null, originCountries: ["JP"],
      posterPath: media.posterUrl, backdropPath: null, overview: media.overview,
    }, season: movieAnchorSeason({ titleId: id, qualityPreference: "4K", storageDirectoryId: "" }), keyword: media.title.trim() } };
  }
  return { supported: true, target: {
    title: {
      id, source: "anilist", anilistId: media.anilistId, tmdbId: null, type: "anime",
      anilistStatus: media.status ?? "UNKNOWN", episodeNumbering: "entry_relative", title: media.title, originalTitle: media.originalTitle,
      aliases: media.aliases, year: media.year ?? 0, originCountries: ["JP"],
      posterPath: media.posterUrl, backdropPath: null, overview: media.overview,
    },
    season: {
      id: `${id}_s1`, mediaTitleId: id, seasonNumber: 1, status: "active", qualityPreference: "4K",
      storageDirectoryId: "", totalEpisodes: count, latestAiredEpisode: latest, latestAiredSource: knownSchedule ? "metadata" : "unknown",
      ...(media.releaseDate ? { firstAirDate: media.releaseDate } : {}),
      broadcastSchedule: aniListBroadcastSchedule(media),
    },
    keyword: media.title.trim(),
  } };
}

/** The catalog entry supplies episode metadata; the root supplies library identity. */
export function prepareAniListSeriesSeason(chain: AniListSeriesChain, seasonNumber: number): NativeAniListTarget {
  const media = chain.seasons.find((season) => season.seasonNumber === seasonNumber);
  if (!media) return { supported: false, reason: "所选季度不在 AniList 主线系列中。" };
  const result = prepareNativeAniListTarget(media);
  if (!result.supported || chain.seasons.length === 1) return result;
  const root = chain.seasons[0]!;
  const id = `anilist_anime_${chain.rootAnilistId}`;
  return { supported: true, target: {
    title: { ...result.target.title, id, anilistId: chain.rootAnilistId, title: root.title,
      originalTitle: root.originalTitle, aliases: root.aliases, year: root.year ?? 0,
      anilistStatus: root.status ?? "UNKNOWN", posterPath: root.posterUrl, overview: root.overview },
    season: { ...result.target.season, id: `${id}_s${seasonNumber}`, mediaTitleId: id, seasonNumber,
      metadataOrigin: { source: "anilist", anilistId: media.anilistId, title: media.title, aliases: media.aliases, year: media.year, releaseDate: media.releaseDate ?? null,
        episodeCount: result.target.season.totalEpisodes, status: media.status ?? "UNKNOWN",
        evidenceUrl: `https://anilist.co/anime/${media.anilistId}` } },
    keyword: result.target.keyword,
  } };
}
