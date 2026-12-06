import { createCompletionLookup } from "./library-completion";
import {
  isUserVisibleWorkflowKind, latestMediaDate, mediaIdentities, mediaIdentityKey, trackedSeasonProgress,
  type MediaIdentity, type TrackedSeasonState, type WorkflowRepository,
} from "@media-track/workflow";

export async function loadLibrarySearch(repository: WorkflowRepository, accountId: string, storageId: string | null) {
  const scope = { accountId, connectedStorageId: storageId };
  const [history, states, active] = await Promise.all([
    repository.listMediaSaveHistory(accountId), repository.listTrackedSeasonStates(scope), repository.listActiveWorkflowRuns(scope),
  ]);
  const historyByIdentity = new Map(history.filter((entry) => entry.cleanedAt && (entry.completionVerified || entry.mediaType === "movie")).map((entry) => [mediaIdentityKey(entry), latestMediaDate([entry.lastSavedAt])]));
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
    .flatMap((run) => {
      const identities = mediaIdentities([run]);
      if (run.title.source !== "anilist" || run.workflowRun.kind !== "type1_package_init") return identities;
      const seasons = run.workflowRun.auditEvents.find((event) => event.type === "series_init_queued")?.data?.["seasons"];
      if (Array.isArray(seasons)) {
        for (const season of seasons as Array<{ metadataOrigin?: { anilistId?: number } }>) {
          const id = season?.metadataOrigin?.anilistId;
          if (Number.isSafeInteger(id)) identities.push({ source: "anilist", externalId: String(id) });
        }
      }
      return identities;
    }).map(mediaIdentityKey));
  const completion = createCompletionLookup(repository, states);
  return async (identity: MediaIdentity, requireFullSeason = false) => {
    const key = mediaIdentityKey(identity);
    const records = statesByIdentity.get(key) ?? [];
    let missing = records.some(({ episodes }) => episodes.some((episode) => episode.airStatus === "aired" && !episode.obtained));
    const obtained = records.some(({ episodes }) => episodes.some((episode) => episode.obtained));
    if (!missing && records.length && !acquiring.has(key)) {
      const runs = await Promise.all(records.map((state) => repository.getLatestAcquisitionRun(state)));
      missing = runs.some((run) => run?.status === "failed" || run?.status === "no_coverage");
    }
    const completed = await Promise.all(records.map(completion));
    if (requireFullSeason) {
      const fullyObtained = records.some((state) => {
        const progress = trackedSeasonProgress(state);
        return progress.totalEpisodes > 0 && progress.obtainedCount >= progress.totalEpisodes && !progress.missingAired.length;
      });
      return { libraryStatus: fullyObtained ? "acquired" : acquiring.has(key) ? "acquiring" : missing || obtained ? "missing" : "none",
        lastSavedAt: latestMediaDate([...completed, historyByIdentity.get(key)]) };
    }
    const lastSavedAt = completed.filter((value): value is string => value !== null).sort().at(-1)
      ?? (records.length ? null : historyByIdentity.get(key) ?? null);
    return { libraryStatus: acquiring.has(key) ? "acquiring" : missing ? "missing" : obtained ? "acquired" : "none", lastSavedAt };
  };
}
