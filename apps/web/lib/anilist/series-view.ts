import { trackedSeasonProgress, type TrackedSeasonState } from "@media-track/workflow";
import type { AniListSeriesChain } from "./client";

export function findAniListSeason(states: TrackedSeasonState[], anilistId: number) {
  return states.find(({ season, title }) =>
    (season.metadataOrigin?.anilistId ?? title.anilistId) === anilistId);
}

export function summarizeAniListSeasons(chain: AniListSeriesChain, states: TrackedSeasonState[]) {
  return chain.seasons.map(({ seasonNumber, anilistId, title, episodeCount, status, year }) => {
    const state = findAniListSeason(states, anilistId);
    const progress = state && trackedSeasonProgress(state);
    return { seasonNumber, anilistId, title, episodeCount, status, year, tracked: !!state,
      obtained: !!progress && progress.totalEpisodes > 0 && progress.obtainedCount >= progress.totalEpisodes,
      obtainedCount: progress ? progress.obtainedCount : 0 };
  });
}
