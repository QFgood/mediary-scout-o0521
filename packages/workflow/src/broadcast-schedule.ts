import { DEFAULT_ACCOUNT_ID, type AcquisitionSeasonScope, type MediaTitle } from "./domain.js";
import type { WorkflowRepository } from "./repository.js";

export function broadcastScheduleKey(title: Pick<MediaTitle, "tmdbId" | "anilistId">, seasonNumber: number, aniListEntry?: number): string {
  return title.tmdbId === null
    ? `broadcast:anilist:${aniListEntry ?? title.anilistId}`
    : `broadcast:tmdb:${title.tmdbId}:${seasonNumber}`;
}

export async function cacheBroadcastSchedule(repository: WorkflowRepository, accountId: string | undefined,
  title: Pick<MediaTitle, "tmdbId" | "anilistId">, season: Pick<AcquisitionSeasonScope, "seasonNumber" | "metadataOrigin" | "broadcastSchedule">) {
  if (!season.broadcastSchedule || (title.tmdbId === null && !title.anilistId && !season.metadataOrigin)) return;
  const key = broadcastScheduleKey(title, season.seasonNumber, season.metadataOrigin?.anilistId);
  try {
    await repository.setAccountSetting(accountId ?? DEFAULT_ACCOUNT_ID, key, JSON.stringify({ fetchedAt: new Date().toISOString(), episodes: season.broadcastSchedule }));
  } catch (error) {
    console.warn(`[broadcast] could not store ${key}`, error);
  }
}
