import { DEFAULT_ACCOUNT_ID } from "./domain.js";
import type { MediaTitle, SavedMediaFile, TrackedSeason, WorkflowKind } from "./domain.js";
import type { StorageExecutor } from "./ports.js";
import type { PersistWorkflowRunSnapshotInput, TrackedSeasonState, WorkflowRepository } from "./repository.js";

export interface MediaIdentity {
  source: "tmdb" | "anilist";
  externalId: string;
}

export interface MediaSaveHistory extends MediaIdentity {
  lastSavedAt: string;
  cleanedAt: string | null;
  title: string;
  mediaType: MediaTitle["type"];
}

export interface SavedMediaRecord extends SavedMediaFile {
  seasonNumber: number;
}

export interface MediaCleanupCommit {
  runId: string;
  cleanedAt: string;
  lastSavedAt: string;
}

export function tmdbMediaIdentity(id: number, type: string): MediaIdentity {
  return { source: "tmdb", externalId: `${type === "movie" ? "movie" : "tv"}:${id}` };
}

export function mediaIdentityKey(identity: MediaIdentity): string {
  return `${identity.source}:${identity.externalId}`;
}

export function mediaIdentities(states: ReadonlyArray<{ title: MediaTitle; season: TrackedSeason }>): MediaIdentity[] {
  const identities = new Map<string, MediaIdentity>();
  for (const { title, season } of states) {
    if (title.tmdbId !== null) {
      const identity = tmdbMediaIdentity(title.tmdbId, title.type);
      identities.set(mediaIdentityKey(identity), identity);
    }
    const anilistId = season.metadataOrigin?.anilistId ?? title.anilistId;
    if (anilistId !== undefined) {
      const identity: MediaIdentity = { source: "anilist", externalId: String(anilistId) };
      identities.set(mediaIdentityKey(identity), identity);
    }
  }
  return [...identities.values()];
}

export function saveRecordsFromSnapshot(snapshot: PersistWorkflowRunSnapshotInput, storageId?: string | null) {
  if (!storageId || !snapshot.workflowRun.finishedAt) return null;
  const files = new Map<string, SavedMediaRecord>();
  for (const attempt of snapshot.transferAttempts) {
    for (const file of attempt.savedQuarkFiles ?? []) {
      if (file.fileId && file.directoryId && file.fileId !== file.directoryId &&
          Number.isFinite(Date.parse(file.acquiredAt))) {
        files.set(file.fileId, { ...file, seasonNumber: file.seasonNumber ?? snapshot.season.seasonNumber });
      }
    }
  }
  if (!files.size) return null;
  const lastSavedAt = [...files.values()].reduce((latest, file) => latest < file.acquiredAt ? file.acquiredAt : latest, "");
  return {
    accountId: snapshot.accountId ?? DEFAULT_ACCOUNT_ID,
    files: [...files.values()],
    history: mediaIdentities([snapshot]).map((identity): MediaSaveHistory => ({
      ...identity, lastSavedAt, cleanedAt: null, title: snapshot.title.title, mediaType: snapshot.title.type,
    })),
  };
}

export const AUTO_CLEANUP_SETTING = "media_auto_cleanup";

export async function readAutoCleanupSettings(settings: Pick<WorkflowRepository, "getSetting">) {
  const raw = await settings.getSetting(AUTO_CLEANUP_SETTING);
  let config: { enabled?: boolean; autoCleanupDays?: number } | null = null;
  try {
    config = raw ? JSON.parse(raw) as { enabled?: boolean; autoCleanupDays?: number } | null : null;
  } catch {
    // A malformed setting falls back to the defaults.
  }
  const days = config?.autoCleanupDays;
  return { enabled: config?.enabled !== false, autoCleanupDays: validCleanupDays(days) ? days : 30 };
}

export function validCleanupDays(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 365;
}

const activeKinds: WorkflowKind[] = [
  "type1_package_init", "type2_init", "type3_monitor", "movie_init", "replace_request", "staging_recovery", "media_cleanup",
];

export async function cleanupSavedQuarkMedia(input: {
  repository: WorkflowRepository;
  scope: { accountId: string; connectedStorageId: string };
  storage: Pick<StorageExecutor, "deleteFiles" | "listTree">;
  protectedDirectories: ReadonlySet<string>;
  now: Date;
  days: number;
  onError?: (error: unknown) => void;
}): Promise<number> {
  const { repository, scope, storage, now } = input;
  const cutoff = new Date(now.getTime() - input.days * 86_400_000).toISOString();
  const cleanedAt = now.toISOString();
  const byTitle = new Map<string, TrackedSeasonState[]>();
  for (const state of await repository.listTrackedSeasonStates(scope)) {
    const states = byTitle.get(state.title.id) ?? [];
    states.push(state);
    byTitle.set(state.title.id, states);
  }
  let cleaned = 0;
  for (const states of byTitle.values()) {
    const { title, season, episodes } = states[0]!;
    const readFiles = () => repository.listSavedMediaFiles(scope.accountId, scope.connectedStorageId, title.id);
    if (!expiredFiles(await readFiles(), states, cutoff, input.protectedDirectories)) continue;

    const runId = crypto.randomUUID();
    const workflowRun = {
      id: runId, trackedSeasonId: season.id, kind: "media_cleanup" as const,
      status: "running" as const, startedAt: cleanedAt, finishedAt: null, auditEvents: [],
    };
    const snapshot = { ...scope, title, season, episodes, workflowRun,
      resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [] };
    const reservation = await repository.reserveWorkflowRun({
      ...snapshot, keepCurrentEpisodes: true, blockIfTitleHasActiveKinds: activeKinds,
    });
    if (reservation.status !== "reserved") continue;
    let committed = false;
    try {
      // Recheck after taking the same work lock used by acquisition reservations.
      const latestStates = (await repository.listTrackedSeasonStates(scope)).filter((state) => state.title.id === title.id);
      const files = expiredFiles(await readFiles(), latestStates, cutoff, input.protectedDirectories);
      if (!files) continue;
      const byDirectory = new Map<string, Set<string>>();
      for (const file of files) {
        const ids = byDirectory.get(file.directoryId) ?? new Set<string>();
        ids.add(file.fileId);
        byDirectory.set(file.directoryId, ids);
      }
      for (const [directoryId, recordedIds] of byDirectory) {
        // Match an exact file id among direct children. The Quark write adapter
        // also checks the directory scope and refuses directories as file ids.
        const present = (await storage.listTree({ directoryId, maxDepth: 1 }))
          .filter((file) => !file.path.includes("/") && recordedIds.has(file.providerFileId))
          .map((file) => file.providerFileId);
        if (present.length) {
          const { deleted } = await storage.deleteFiles({ directoryId, fileIds: present });
          if (present.some((id) => !deleted.includes(id))) throw new Error("Quark did not confirm every requested deletion");
        }
      }
      const lastSavedAt = files.reduce((latest, file) => latest < file.acquiredAt ? file.acquiredAt : latest, "");
      const result = await repository.untrackTitle(title.tmdbId, scope, title.type === "movie" ? "movie" : "tv",
        undefined, title.anilistId, { runId, cleanedAt, lastSavedAt });
      committed = result.status === "untracked";
      if (committed) cleaned += 1;
      else throw new Error(`Media cleanup could not remove tracking: ${result.status}`);
    } catch (error) {
      input.onError?.(error);
    } finally {
      if (!committed) {
        await repository.saveWorkflowRunSnapshot({
          ...snapshot, keepCurrentEpisodes: true, workflowRun: { ...workflowRun, status: "failed", finishedAt: cleanedAt },
        });
      }
    }
  }
  return cleaned;
}

function expiredFiles(
  files: SavedMediaRecord[], states: TrackedSeasonState[], cutoff: string, protectedDirectories: ReadonlySet<string>,
): SavedMediaRecord[] | null {
  if (!files.length || !states.length || files.some((file) =>
    file.acquiredAt > cutoff || file.fileId === file.directoryId ||
    protectedDirectories.has(file.directoryId) || protectedDirectories.has(file.fileId),
  )) return null;
  // A season acquired before ownership receipts existed may still contain user
  // data. Leave its tracking in place unless this work has receipts for that season.
  if (states.some((state) => state.episodes.some((episode) => episode.obtained) &&
    !files.some((file) => file.seasonNumber === state.season.seasonNumber))) return null;
  return files;
}
