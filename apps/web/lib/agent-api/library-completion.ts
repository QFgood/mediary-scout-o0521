import {
  estimateMediaCompletion, groupTrackedWorks, isNativeAniListSeriesSeason, latestMediaDate, mediaCleanupSchedule, readAutoCleanupSettings, readSavedMediaFiles,
  seasonReleaseStatus, trackedWorkKey, workReleaseStatus,
  type TrackedSeasonState, type WorkflowRepository,
} from "@media-track/workflow";
import { getAccountScopedSettings } from "../workflow-runtime";

export function createWorkLookup(repository: WorkflowRepository, states: TrackedSeasonState[], now = new Date()) {
  const groups = groupTrackedWorks(states);
  const pending = new Map<string, ReturnType<typeof loadWork>>();
  async function loadWork(state: TrackedSeasonState, id: string) {
    const group = groups.get(id) ?? [];
    const { accountId, connectedStorageId, title } = state;
    const files = readSavedMediaFiles(connectedStorageId ? await repository.listSavedMediaFiles(accountId, connectedStorageId, title.id) : []);
    const completedAt = estimateMediaCompletion(group, files, now);
    const perSeason = group.some(isNativeAniListSeriesSeason);
    return {
      releaseStatus: workReleaseStatus(group, now),
      completedAtForSeason: (season: TrackedSeasonState) => perSeason
        ? estimateMediaCompletion([season], files, now) : completedAt,
      acquiredAt: (season: TrackedSeasonState) => latestMediaDate([
        season.season.acquiredAt,
        ...files.filter((file) => file.seasonNumber === season.season.seasonNumber).map((file) => file.acquiredAt),
      ]),
    };
  }
  return (state: TrackedSeasonState) => {
    const id = trackedWorkKey(state);
    let work = pending.get(id);
    if (!work) {
      work = loadWork(state, id);
      pending.set(id, work);
    }
    return work;
  };
}

export function createCompletionLookup(repository: WorkflowRepository, states: TrackedSeasonState[]) {
  const lookup = createWorkLookup(repository, states);
  return async (state: TrackedSeasonState) => (await lookup(state)).completedAtForSeason(state);
}

export async function loadCleanupSettings(repository: WorkflowRepository, accountId: string) {
  return readAutoCleanupSettings(getAccountScopedSettings(accountId, repository));
}

export async function loadTitleSchedule(repository: WorkflowRepository, accountId: string, states: TrackedSeasonState[]) {
  const state = states[0];
  const settings = await loadCleanupSettings(repository, accountId);
  const work = state ? await createWorkLookup(repository, states)(state) : null;
  return {
    ...mediaCleanupSchedule(work && state ? work.completedAtForSeason(state) : null, settings),
    releaseStatus: work?.releaseStatus ?? "unknown",
    seasons: Object.fromEntries(states.map((item) => [item.season.seasonNumber, seasonReleaseStatus(item)])),
    cleanupTarget: state ? { id: state.season.id, storageId: state.connectedStorageId } : null,
  };
}
