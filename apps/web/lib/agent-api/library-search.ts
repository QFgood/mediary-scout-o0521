import { createCompletionLookup } from "./library-completion";
import {
  isUserVisibleWorkflowKind, mediaIdentities, mediaIdentityKey,
  type MediaIdentity, type TrackedSeasonState, type WorkflowRepository,
} from "@media-track/workflow";

export async function trackedAcquiredAt(repository: WorkflowRepository, state: TrackedSeasonState): Promise<string | null> {
  if (!state.connectedStorageId) return null;
  const records = await repository.listSavedMediaFiles(state.accountId, state.connectedStorageId, state.title.id);
  return records.reduce<string | null>((latest, record) =>
    record.seasonNumber === state.season.seasonNumber && (!latest || latest < record.acquiredAt) ? record.acquiredAt : latest, null);
}

export async function loadLibrarySearch(repository: WorkflowRepository, accountId: string, storageId: string | null) {
  const scope = { accountId, connectedStorageId: storageId };
  const [history, states, active] = await Promise.all([
    repository.listMediaSaveHistory(accountId), repository.listTrackedSeasonStates(scope), repository.listActiveWorkflowRuns(scope),
  ]);
  const historyByIdentity = new Map(history.filter((entry) => entry.cleanedAt && (entry.completionVerified || entry.mediaType === "movie")).map((entry) => [mediaIdentityKey(entry), entry.lastSavedAt]));
  const statesByIdentity = new Map<string, TrackedSeasonState[]>();
  for (const state of states) {
    for (const identity of mediaIdentities([state])) {
      const key = mediaIdentityKey(identity);
      const group = statesByIdentity.get(key) ?? [];
      group.push(state);
      statesByIdentity.set(key, group);
    }
  }
  const acquiring = new Set(active.filter((run) => isUserVisibleWorkflowKind(run.workflowRun.kind))
    .flatMap((run) => mediaIdentities([run])).map(mediaIdentityKey));
  const completion = createCompletionLookup(repository, states);
  return async (identity: MediaIdentity) => {
    const key = mediaIdentityKey(identity);
    const records = statesByIdentity.get(key) ?? [];
    let missing = records.some(({ episodes }) => episodes.some((episode) => episode.airStatus === "aired" && !episode.obtained));
    const obtained = records.some(({ episodes }) => episodes.some((episode) => episode.obtained));
    if (!missing && records.length && !acquiring.has(key)) {
      const runs = await Promise.all(records.map((state) => repository.getLatestAcquisitionRun(state)));
      missing = runs.some((run) => run?.status === "failed" || run?.status === "no_coverage");
    }
    const completed = await Promise.all(records.map(completion));
    const lastSavedAt = completed.filter((value): value is string => value !== null).sort().at(-1)
      ?? (records.length ? null : historyByIdentity.get(key) ?? null);
    return { libraryStatus: acquiring.has(key) ? "acquiring" : missing ? "missing" : obtained ? "acquired" : "none", lastSavedAt };
  };
}
