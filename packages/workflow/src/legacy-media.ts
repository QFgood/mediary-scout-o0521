import type { EpisodeState, MediaTitle, TrackedSeason } from "./domain.js";

function decode(value: unknown): unknown {
  for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

export function legacyObject(value: unknown): Record<string, unknown> | null {
  const parsed = decode(value);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

export function legacyArray(value: unknown): unknown[] {
  const parsed = decode(value);
  return Array.isArray(parsed) ? parsed : [];
}

function count(value: unknown): number {
  const number = typeof value === "number" || (typeof value === "string" && /^\d+$/.test(value)) ? Number(value) : 0;
  return Number.isSafeInteger(number) && number >= 0 ? number : 0;
}

export function readTrackedSeason(payload: unknown, id: string, mediaTitleId: string): TrackedSeason {
  const value = legacyObject(payload) as (Partial<TrackedSeason> & { acquired_at?: string; completedAt?: string; completed_at?: string }) | null;
  const acquiredAt = firstTimestamp(value?.acquiredAt, value?.acquired_at);
  const legacyCompletedAt = firstTimestamp(value?.legacyCompletedAt, value?.completedAt, value?.completed_at);
  return {
    ...value, id, mediaTitleId, seasonNumber: count(value?.seasonNumber),
    totalEpisodes: count(value?.totalEpisodes), latestAiredEpisode: count(value?.latestAiredEpisode),
    status: value?.status === "completed" ? "completed" : "active",
    qualityPreference: typeof value?.qualityPreference === "string" ? value.qualityPreference : "",
    storageDirectoryId: typeof value?.storageDirectoryId === "string" ? value.storageDirectoryId : "",
    latestAiredSource: value?.latestAiredSource ?? "unknown",
    ...(acquiredAt ? { acquiredAt } : {}),
    ...(legacyCompletedAt ? { legacyCompletedAt } : {}),
  };
}

function firstTimestamp(...values: unknown[]) {
  return values.find((value): value is string => typeof value === "string" && Number.isFinite(Date.parse(value)));
}

export function readMediaTitle(payload: unknown, id: string): MediaTitle | null {
  const value = legacyObject(payload) as Partial<MediaTitle> | null;
  if (!value || typeof value.title !== "string" || !["movie", "tv", "anime"].includes(value.type ?? "")) return null;
  return { originalTitle: value.title, ...value, id, tmdbId: value.tmdbId ?? null,
    year: count(value.year), aliases: legacyArray(value.aliases).filter((alias) => typeof alias === "string"),
  } as MediaTitle;
}

export function readMediaEpisodes(value: unknown): EpisodeState[] {
  return legacyArray(value).flatMap((entry) => {
    const episode = legacyObject(entry);
    if (!episode || typeof episode.episodeCode !== "string" || !/^S\d{2}E\d{2,}$/.test(episode.episodeCode)) return [];
    const obtainedAt = firstTimestamp(episode.obtainedAt, episode.obtained_at, episode.acquiredAt, episode.acquired_at);
    return [{ ...episode, obtained: episode.obtained === true || episode.obtained === 1,
      ...(obtainedAt ? { obtainedAt } : {}),
      verifiedFileIds: legacyArray(episode.verifiedFileIds).filter((id) => typeof id === "string"),
    } as EpisodeState];
  });
}

export function readEpisodePayloads(payloads: unknown[]): EpisodeState[] {
  const episodes = payloads.flatMap((payload) => {
    const value = decode(payload);
    return readMediaEpisodes(Array.isArray(value) ? value : [value]);
  });
  return episodes.sort((a, b) => Number(a.episodeCode.slice(4)) - Number(b.episodeCode.slice(4)));
}
