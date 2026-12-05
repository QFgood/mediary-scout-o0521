import { DEFAULT_ACCOUNT_ID, episodeCode } from "./domain.js";
import type { EpisodeState, MediaTitle, SavedMediaFile, TrackedSeason, WorkflowKind } from "./domain.js";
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
  completionVerified?: number;
}

export interface SavedMediaRecord extends SavedMediaFile {
  seasonNumber: number;
}

export interface MediaCleanupCommit {
  runId: string;
  cleanedAt: string;
  lastSavedAt: string | null;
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
  return { accountId: snapshot.accountId ?? DEFAULT_ACCOUNT_ID, files: [...files.values()] };
}

/** Preserve the first verified acquisition of an episode through metadata refreshes
 * and replacements. A gap that reappears gets a fresh timestamp when filled again. */
export function recordEpisodeAcquisitions(snapshot: PersistWorkflowRunSnapshotInput, previous: EpisodeState[]): EpisodeState[] {
  if (!snapshot.episodes.some((episode) => episode.obtained) && !previous.some((episode) => episode.obtainedAt)) {
    return snapshot.episodes;
  }
  const before = new Map(previous.map((episode) => [episode.episodeCode, episode]));
  const successful = snapshot.workflowRun.status === "succeeded" || snapshot.workflowRun.status === "partial";
  const receiptTime = snapshot.transferAttempts.flatMap((attempt) => attempt.savedQuarkFiles ?? [])
    .filter((file) => (file.seasonNumber ?? snapshot.season.seasonNumber) === snapshot.season.seasonNumber)
    .map((file) => file.acquiredAt).filter(validTimestamp).sort().at(-1);
  const acquiredAt = receiptTime ?? (successful ? snapshot.workflowRun.finishedAt : null);
  return snapshot.episodes.map((episode) => {
    const old = before.get(episode.episodeCode);
    const time = episode.obtained ? (old?.obtained ? old.obtainedAt : episode.obtainedAt ?? acquiredAt) : null;
    const { obtainedAt: _, ...rest } = episode;
    return validTimestamp(time) ? { ...rest, obtainedAt: time } : rest;
  });
}

function validTimestamp(value: string | null | undefined): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export type ReleaseStatus = "upcoming" | "airing" | "completed" | "unknown";

function isUpcoming(title: MediaTitle, now: Date): boolean {
  return title.anilistStatus === "NOT_YET_RELEASED" ||
    ["Planned", "In Production", "Post Production", "Rumored"].includes(title.tmdbStatus ?? "") ||
    isFutureReleaseDate(title.releaseDate, now) || title.year > now.getUTCFullYear();
}

function isFutureReleaseDate(value: string | null | undefined, now: Date): boolean {
  return validTimestamp(value) && Date.parse(value) > now.getTime();
}

export function seasonReleaseStatus(state: TrackedSeasonState, now = new Date()): ReleaseStatus {
  const { title, season, episodes } = state;
  if (isUpcoming(title, now) || isFutureReleaseDate(season.firstAirDate ?? title.seasonAirDates?.[season.seasonNumber], now) ||
      (season.latestAiredEpisode === 0 && episodes.some((episode) => episode.episodeCode === episodeCode(season.seasonNumber, 1) &&
        isFutureReleaseDate(episode.airDate, now)))) return "upcoming";
  if (title.type === "movie") {
    return title.tmdbStatus === "Released" || title.anilistStatus === "FINISHED" ||
      validTimestamp(title.releaseDate) || episodes.some((episode) => episode.obtained) ? "completed" : "unknown";
  }
  if (title.anilistStatus === "RELEASING" && title.tmdbId === null) return "airing";
  if (episodes.some((episode) => isFutureReleaseDate(episode.airDate, now))) return "airing";
  if (season.totalEpisodes > 0 && (season.latestAiredEpisode >= season.totalEpisodes ||
      title.anilistStatus === "FINISHED" || title.tmdbStatus === "Ended" ||
      title.finalSeasonEpisodes?.[season.seasonNumber] === season.totalEpisodes)) return "completed";
  if (season.latestAiredEpisode > 0 || title.anilistStatus === "RELEASING") return "airing";
  return "unknown";
}

export function workReleaseStatus(states: readonly TrackedSeasonState[], now = new Date()): ReleaseStatus {
  const state = states[0];
  if (!state) return "unknown";
  if (isUpcoming(state.title, now)) return "upcoming";
  const seasons = states.map((item) => seasonReleaseStatus(item, now));
  if (state.title.anilistStatus === "RELEASING" || seasons.includes("airing") ||
      (seasons.includes("upcoming") && seasons.includes("completed"))) return "airing";
  if (seasons.every((status) => status === "upcoming")) return "upcoming";
  if (seasons.every((status) => status === "completed")) return "completed";
  return "unknown";
}

function completeCoverage(states: readonly TrackedSeasonState[], now: Date, verifiedMovieSave = false): boolean {
  const first = states[0];
  if (!first || isUpcoming(first.title, now)) return false;
  if (first.title.type === "movie") return first.episodes.some((episode) => episode.obtained) || verifiedMovieSave;
  return states.every((state) => {
    const { season, episodes } = state;
    if (seasonReleaseStatus(state, now) !== "completed" || season.totalEpisodes <= 0) return false;
    const obtained = new Set(episodes.filter((episode) => episode.obtained).map((episode) => episode.episodeCode));
    if (obtained.size !== season.totalEpisodes) return false;
    for (let index = 1; index <= season.totalEpisodes; index++) {
      if (!obtained.has(episodeCode(season.seasonNumber, index))) return false;
    }
    return true;
  });
}

function latestDate(values: Array<string | null | undefined>): string | null {
  return values.filter(validTimestamp).map((date) => new Date(date).toISOString()).sort().at(-1) ?? null;
}

function recordedSeasonCompletion(state: TrackedSeasonState, files: SavedMediaRecord[]) {
  return latestDate(state.episodes.filter((episode) => episode.obtained).map((episode) => episode.obtainedAt))
    ?? latestDate(files.filter((file) => file.seasonNumber === state.season.seasonNumber).map((file) => file.acquiredAt))
    ?? latestDate([state.season.legacyCompletedAt]);
}

export function mediaCompletedAt(states: readonly TrackedSeasonState[], files: SavedMediaRecord[] = [], now = new Date()): string | null {
  if (!completeCoverage(states, now)) return null;
  const dates = states.map((state) => recordedSeasonCompletion(state, files));
  return dates.every(Boolean) ? latestDate(dates) : null;
}

export function groupTrackedWorks(states: readonly TrackedSeasonState[]) {
  const works = new Map<string, TrackedSeasonState[]>();
  for (const state of states) {
    const key = trackedWorkKey(state);
    const group = works.get(key) ?? [];
    group.push(state);
    works.set(key, group);
  }
  return works;
}

export function trackedWorkKey(state: TrackedSeasonState): string {
  return JSON.stringify([state.accountId, state.connectedStorageId, state.title.id]);
}

export async function backfillMediaCompletion(
  repository: WorkflowRepository, states: TrackedSeasonState[], files: SavedMediaRecord[], now = new Date(),
): Promise<string | null> {
  const first = states[0];
  const verifiedMovieSave = first?.title.type === "movie" && files.length > 0 &&
    !first.episodes.some((episode) => episode.obtained) &&
    (await repository.getLatestAcquisitionRun(first))?.status === "succeeded";
  if (!completeCoverage(states, now, verifiedMovieSave)) return null;
  const dates = await Promise.all(states.map(async (state) => {
    const { season } = state;
    const recorded = recordedSeasonCompletion(state, files);
    const run = !recorded ? await repository.getLatestAcquisitionRun(state) : undefined;
    if (!recorded && state.title.type === "movie" &&
        run && ["reserved", "failed", "no_coverage"].includes(run.status)) return null;
    const successful = run?.status === "succeeded" || run?.status === "partial";
    const date = recorded ?? latestDate([season.updatedAt]) ?? latestDate([successful ? run?.finishedAt : null])
      ?? latestDate([season.createdAt]) ?? latestDate([successful ? run?.startedAt : null]);
    // Preserve provenance per season so a later season with unknown dates
    // cannot inherit an older season's deadline.
    if (date && !season.legacyCompletedAt && !state.episodes.some((episode) => episode.obtainedAt)) {
      await repository.backfillSeasonCompletion(state, date);
    }
    return date;
  }));
  return dates.every(Boolean) ? latestDate(dates) : null;
}

export async function backfillLibraryCompletions(repository: WorkflowRepository, states?: TrackedSeasonState[]): Promise<void> {
  for (const group of groupTrackedWorks(states ?? await repository.listAllTrackedSeasonStates()).values()) {
    const { accountId, connectedStorageId, title } = group[0]!;
    if (mediaCompletedAt(group) || (title.type !== "movie" && !completeCoverage(group, new Date()))) continue;
    const files = connectedStorageId ? await repository.listSavedMediaFiles(accountId, connectedStorageId, title.id) : [];
    await backfillMediaCompletion(repository, group, files);
  }
}

export function mediaCleanupSchedule(
  completedAt: string | null, settings: { enabled: boolean; autoCleanupDays: number }, now = new Date(),
) {
  if (!completedAt || !settings.enabled) return { completedAt, scheduledCleanupAt: null, cleanupRemainingDays: null };
  const scheduled = Date.parse(completedAt) + settings.autoCleanupDays * 86_400_000;
  return {
    completedAt,
    scheduledCleanupAt: new Date(scheduled).toISOString(),
    cleanupRemainingDays: Math.max(0, Math.ceil((scheduled - now.getTime()) / 86_400_000)),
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

interface QuarkCleanupContext {
  repository: WorkflowRepository;
  scope: { accountId: string; connectedStorageId: string };
  storage: Pick<StorageExecutor, "deleteFiles" | "listTree">;
  protectedDirectories: ReadonlySet<string>;
  now: Date;
}

export function hasOwnedCleanupFiles(
  files: SavedMediaRecord[], states: TrackedSeasonState[], protectedDirectories: ReadonlySet<string>,
): boolean {
  return files.length > 0 && !files.some((file) =>
    !file.fileId || !file.directoryId || file.fileId === file.directoryId ||
    protectedDirectories.has(file.directoryId) || protectedDirectories.has(file.fileId),
  ) && states.every((state) => !state.episodes.some((episode) => episode.obtained) ||
    files.some((file) => file.seasonNumber === state.season.seasonNumber));
}

export type QuarkCleanupResult =
  | { status: "cleaned"; title: string; deletedFiles: number; removedSeasons: number; completedAt: string | null; cleanedAt: string }
  | { status: "not_found" | "busy" | "unverified" | "not_due" };

export async function cleanupQuarkWork(
  input: QuarkCleanupContext & { titleId: string; cutoff?: string; initialStates?: TrackedSeasonState[] },
): Promise<QuarkCleanupResult> {
  const { repository, scope, storage, now } = input;
  const readStates = async () => (await repository.listTrackedSeasonStates(scope)).filter((item) =>
    item.title.id === input.titleId && item.connectedStorageId === scope.connectedStorageId);
  const readFiles = () => repository.listSavedMediaFiles(scope.accountId, scope.connectedStorageId, input.titleId);
  const check = async (states: TrackedSeasonState[]) => {
    const files = await readFiles();
    const completedAt = await backfillMediaCompletion(repository, states, files, now);
    return { files, completedAt, verified: hasOwnedCleanupFiles(files, states, input.protectedDirectories) };
  };
  const states = input.initialStates ?? await readStates();
  const first = states[0];
  if (!first) return { status: "not_found" };
  const initial = await check(states);
  if (!initial.verified) return { status: "unverified" };
  if (input.cutoff && (!initial.completedAt || initial.completedAt > input.cutoff)) return { status: "not_due" };

  const { title, season, episodes } = first;
  const runId = crypto.randomUUID();
  const cleanedAt = now.toISOString();
  const workflowRun = { id: runId, trackedSeasonId: season.id, kind: "media_cleanup" as const,
    status: "running" as const, startedAt: cleanedAt, finishedAt: null, auditEvents: [] };
  const snapshot = { ...scope, title, season, episodes, workflowRun,
    resourceSnapshots: [], decisions: [], transferAttempts: [], notifications: [] };
  const reservation = await repository.reserveWorkflowRun({
    ...snapshot, keepCurrentEpisodes: true, blockIfTitleHasActiveKinds: activeKinds,
  });
  if (reservation.status !== "reserved") return { status: reservation.status === "not_tracked" ? "not_found" : "busy" };
  let committed = false;
  try {
    const latest = await readStates();
    if (!latest.length) return { status: "not_found" };
    const { files, completedAt, verified } = await check(latest);
    if (!verified) return { status: "unverified" };
    if (input.cutoff && (!completedAt || completedAt > input.cutoff)) return { status: "not_due" };
    const byDirectory = new Map<string, Set<string>>();
    for (const file of files) {
      const ids = byDirectory.get(file.directoryId) ?? new Set<string>();
      ids.add(file.fileId);
      byDirectory.set(file.directoryId, ids);
    }
    let deletedFiles = 0;
    for (const [directoryId, recordedIds] of byDirectory) {
      // Quark's scoped executor independently verifies directory ancestry.
      // Only exact recorded IDs among direct file children are eligible.
      const present = (await storage.listTree({ directoryId, maxDepth: 1 }))
        .filter((file) => !file.path.includes("/") && recordedIds.has(file.providerFileId))
        .map((file) => file.providerFileId);
      if (!present.length) continue;
      const { deleted } = await storage.deleteFiles({ directoryId, fileIds: present });
      if (present.some((id) => !deleted.includes(id))) throw new Error("Quark did not confirm every requested deletion");
      deletedFiles += present.length;
    }
    const result = await repository.untrackTitle(title.tmdbId, scope, title.type === "movie" ? "movie" : "tv",
      undefined, title.anilistId, { runId, cleanedAt, lastSavedAt: completedAt });
    if (result.status !== "untracked") throw new Error(`Media cleanup could not remove tracking: ${result.status}`);
    committed = true;
    return { status: "cleaned", title: title.title, deletedFiles, removedSeasons: result.removedSeasons, completedAt, cleanedAt };
  } finally {
    if (!committed) {
      await repository.saveWorkflowRunSnapshot({
        ...snapshot, keepCurrentEpisodes: true, workflowRun: { ...workflowRun, status: "failed", finishedAt: cleanedAt },
      });
    }
  }
}

export async function cleanupSavedQuarkMedia(
  input: QuarkCleanupContext & { days: number; onError?: (error: unknown) => void },
): Promise<string[]> {
  const cutoff = new Date(input.now.getTime() - input.days * 86_400_000).toISOString();
  const states = await input.repository.listTrackedSeasonStates(input.scope);
  const cleaned: string[] = [];
  for (const group of groupTrackedWorks(states).values()) {
    const titleId = group[0]!.title.id;
    try {
      const result = await cleanupQuarkWork({ ...input, titleId, cutoff, initialStates: group });
      if (result.status === "cleaned") cleaned.push(result.title);
    } catch (error) {
      input.onError?.(error);
    }
  }
  return cleaned;
}
