import {
  mediaCleanupSchedule, mediaCompletedAt, readAutoCleanupSettings,
  type TrackedSeasonState, type WorkflowRepository,
} from "@media-track/workflow";
import { getAccountScopedSettings } from "../workflow-runtime";

export function createCompletionLookup(repository: WorkflowRepository, states: TrackedSeasonState[]) {
  const groups = new Map<string, TrackedSeasonState[]>();
  const key = (state: TrackedSeasonState) => JSON.stringify([state.accountId, state.connectedStorageId, state.title.id]);
  for (const state of states) {
    const group = groups.get(key(state)) ?? [];
    group.push(state);
    groups.set(key(state), group);
  }
  const dates = new Map<string, Promise<string | null>>();
  return (state: TrackedSeasonState) => {
    const id = key(state);
    let date = dates.get(id);
    if (!date) {
      const group = groups.get(id) ?? [];
      const { accountId, connectedStorageId, title } = state;
      date = (async () => {
        const current = mediaCompletedAt(group);
        if (current || title.type !== "movie" || !connectedStorageId) return current;
        return mediaCompletedAt(group, await repository.listSavedMediaFiles(accountId, connectedStorageId, title.id));
      })();
      dates.set(id, date);
    }
    return date;
  };
}

export async function loadCleanupSettings(repository: WorkflowRepository, accountId: string) {
  return readAutoCleanupSettings(getAccountScopedSettings(accountId, repository));
}

export async function loadTitleSchedule(repository: WorkflowRepository, accountId: string, states: TrackedSeasonState[]) {
  const state = states[0];
  const completedAt = state ? await createCompletionLookup(repository, states)(state) : null;
  return mediaCleanupSchedule(completedAt, await loadCleanupSettings(repository, accountId));
}
