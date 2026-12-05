import {
  backfillMediaCompletion, groupTrackedWorks, hasOwnedCleanupFiles, mediaCleanupSchedule, readAutoCleanupSettings,
  seasonReleaseStatus, trackedWorkKey, workReleaseStatus,
  type ConnectedStorage, type TrackedSeasonState, type WorkflowRepository,
} from "@media-track/workflow";
import { getAccountScopedSettings } from "../workflow-runtime";

export function createWorkLookup(repository: WorkflowRepository, states: TrackedSeasonState[], drives: ConnectedStorage[] = [], now = new Date()) {
  const groups = groupTrackedWorks(states);
  const driveById = new Map(drives.map((drive) => [drive.id, drive]));
  const pending = new Map<string, Promise<{ completedAt: string | null; canManualCleanup: boolean; releaseStatus: ReturnType<typeof workReleaseStatus> }>>();
  return (state: TrackedSeasonState) => {
    const id = trackedWorkKey(state);
    let work = pending.get(id);
    if (!work) {
      const group = groups.get(id) ?? [];
      const { accountId, connectedStorageId, title } = state;
      work = (async () => {
        const files = connectedStorageId ? await repository.listSavedMediaFiles(accountId, connectedStorageId, title.id) : [];
        const drive = connectedStorageId ? driveById.get(connectedStorageId) : undefined;
        const protectedDirectories = new Set([drive?.rootCid, drive?.moviesCid, drive?.tvCid, drive?.animeCid, "0"]
          .filter((cid): cid is string => Boolean(cid)));
        return {
          completedAt: await backfillMediaCompletion(repository, group, files, now),
          canManualCleanup: Boolean(drive?.provider === "quark" && drive.status === "active" && drive.rootCid &&
            hasOwnedCleanupFiles(files, group, protectedDirectories)),
          releaseStatus: workReleaseStatus(group, now),
        };
      })();
      pending.set(id, work);
    }
    return work;
  };
}

export function createCompletionLookup(repository: WorkflowRepository, states: TrackedSeasonState[]) {
  const lookup = createWorkLookup(repository, states);
  return async (state: TrackedSeasonState) => (await lookup(state)).completedAt;
}

export async function loadCleanupSettings(repository: WorkflowRepository, accountId: string) {
  return readAutoCleanupSettings(getAccountScopedSettings(accountId, repository));
}

export async function loadTitleSchedule(repository: WorkflowRepository, accountId: string, states: TrackedSeasonState[]) {
  const state = states[0];
  const [settings, drives] = await Promise.all([loadCleanupSettings(repository, accountId), repository.listConnectedStorages(accountId)]);
  const work = state ? await createWorkLookup(repository, states, drives)(state) : null;
  return {
    ...mediaCleanupSchedule(work?.completedAt ?? null, settings),
    releaseStatus: work?.releaseStatus ?? "unknown",
    seasons: Object.fromEntries(states.map((item) => [item.season.seasonNumber, seasonReleaseStatus(item)])),
    cleanupTarget: state && work?.canManualCleanup ? { id: state.season.id, storageId: state.connectedStorageId } : null,
  };
}
