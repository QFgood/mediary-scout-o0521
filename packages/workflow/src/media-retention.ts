import { legacyArray, legacyObject, readMediaEpisodes } from "./legacy-media.js";
import { DEFAULT_ACCOUNT_ID, episodeCode } from "./domain.js";
import type { EpisodeState, MediaTitle, SavedMediaFile, TrackedSeason, WorkflowKind } from "./domain.js";
import type { QuarkStorageExecutor } from "./quark-storage-executor.js";
import { legacyMediaLibraryFolderName, tmdbIdFromMediaLibraryFolderName } from "./media-library-folder.js";
import { storageTitleName } from "./storage-name.js";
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

function validTimestamp(value: unknown): value is string {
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

export function isNativeAniListSeriesSeason(state: Pick<TrackedSeasonState, "title" | "season">): boolean {
  return state.title.tmdbId === null && state.title.type !== "movie" && !!state.season.metadataOrigin;
}

export function seasonReleaseStatus(state: TrackedSeasonState, now = new Date()): ReleaseStatus {
  const { title, season } = state;
  const episodes = readMediaEpisodes(state.episodes);
  const native = isNativeAniListSeriesSeason(state);
  const aniListStatus = native ? season.metadataOrigin?.status : title.anilistStatus;
  if ((native ? aniListStatus === "NOT_YET_RELEASED" : isUpcoming(title, now)) || isFutureReleaseDate(season.firstAirDate ?? title.seasonAirDates?.[season.seasonNumber], now) ||
      (season.latestAiredEpisode === 0 && episodes.some((episode) => episode.episodeCode === episodeCode(season.seasonNumber, 1) &&
        isFutureReleaseDate(episode.airDate, now)))) return "upcoming";
  if (title.type === "movie") {
    return title.tmdbStatus === "Released" || title.anilistStatus === "FINISHED" ||
      validTimestamp(title.releaseDate) || episodes.some((episode) => episode.obtained) ? "completed" : "unknown";
  }
  if (aniListStatus === "RELEASING" && title.tmdbId === null) return "airing";
  if (episodes.some((episode) => isFutureReleaseDate(episode.airDate, now))) return "airing";
  if (season.totalEpisodes > 0 && (season.latestAiredEpisode >= season.totalEpisodes ||
      aniListStatus === "FINISHED" || title.tmdbStatus === "Ended" ||
      title.finalSeasonEpisodes?.[season.seasonNumber] === season.totalEpisodes)) return "completed";
  if (season.latestAiredEpisode > 0 || aniListStatus === "RELEASING") return "airing";
  return "unknown";
}

export function workReleaseStatus(states: readonly TrackedSeasonState[], now = new Date()): ReleaseStatus {
  states = legacyArray(states).filter(isTrackedState);
  const state = states[0];
  if (!state) return "unknown";
  if (!isNativeAniListSeriesSeason(state) && isUpcoming(state.title, now)) return "upcoming";
  const seasons = states.map((item) => seasonReleaseStatus(item, now));
  if ((!isNativeAniListSeriesSeason(state) && state.title.anilistStatus === "RELEASING") || seasons.includes("airing") ||
      (seasons.includes("upcoming") && seasons.includes("completed"))) return "airing";
  if (seasons.every((status) => status === "upcoming")) return "upcoming";
  if (seasons.every((status) => status === "completed")) return "completed";
  return "unknown";
}

export function trackedSeasonProgress({ title, season, episodes: rawEpisodes }: TrackedSeasonState) {
  const episodes = readMediaEpisodes(rawEpisodes);
  const totalEpisodes = title.type === "movie" ? 1 : season.totalEpisodes;
  const obtained = new Set(episodes.filter((episode) => episode.obtained).map((episode) => episode.episodeCode));
  const missingAired = [...new Set(episodes.filter((episode) =>
    episode.airStatus === "aired" && !obtained.has(episode.episodeCode)).map((episode) => episode.episodeCode))];
  return { totalEpisodes, obtainedCount: obtained.size, missingAired };
}

function isTrackedState(value: unknown): value is TrackedSeasonState {
  const state = value as TrackedSeasonState | null;
  return !!state?.title && !!state?.season && typeof state.title.id === "string";
}

export function readSavedMediaFiles(value: unknown): SavedMediaRecord[] {
  return legacyArray(value).flatMap((entry) => {
    const file = legacyObject(entry);
    const fileId = file?.fileId ?? file?.file_id;
    const directoryId = file?.directoryId ?? file?.directory_id;
    if (typeof fileId !== "string" || typeof directoryId !== "string") return [];
    const seasonNumber = file?.seasonNumber ?? file?.season_number;
    return [{ fileId, directoryId, seasonNumber: typeof seasonNumber === "string" ? Number(seasonNumber) : seasonNumber,
      acquiredAt: latestMediaDate([file?.acquiredAt, file?.acquired_at]) } as SavedMediaRecord];
  });
}

function completeCoverage(states: readonly TrackedSeasonState[], now: Date): boolean {
  const first = states[0];
  if (!first) return false;
  const status = workReleaseStatus(states, now);
  if (status === "upcoming" || (first.title.type !== "movie" && status === "airing")) return false;
  return states.every((state) => {
    if (seasonReleaseStatus(state, now) === "upcoming") return false;
    const { obtainedCount, totalEpisodes, missingAired } = trackedSeasonProgress(state);
    return obtainedCount > 0 && obtainedCount === totalEpisodes && missingAired.length === 0;
  });
}

export function latestMediaDate(values: unknown[]): string | null {
  return values.filter(validTimestamp).map((date) => new Date(date).toISOString()).sort().at(-1) ?? null;
}

function acquisitionTimestamp(state: TrackedSeasonState, files: SavedMediaRecord[]) {
  const episodes = readMediaEpisodes(state.episodes).filter((episode) => episode.obtained);
  const dated = episodes.map((episode) => episode.obtainedAt);
  const undatedFileIds = new Set(episodes.filter((episode) => !validTimestamp(episode.obtainedAt))
    .flatMap((episode) => episode.verifiedFileIds ?? []));
  // Once an episode has its own acquisition clock, a later replacement receipt
  // should still be verified for cleanup without moving that episode's clock.
  const hasEpisodeDate = dated.some(validTimestamp);
  const receipts = files.filter((file) => file.seasonNumber === state.season.seasonNumber &&
    (!hasEpisodeDate || undatedFileIds.has(file.fileId)));
  return latestMediaDate([...dated, ...receipts.map((file) => file.acquiredAt)]);
}

export function mediaCompletedAt(states: readonly TrackedSeasonState[], files: SavedMediaRecord[] = [], now = new Date()): string | null {
  states = legacyArray(states).filter(isTrackedState);
  files = readSavedMediaFiles(files);
  if (!completeCoverage(states, now)) return null;
  const dates = states.map((state) => state.season.legacyCompletedAt);
  return latestMediaDate(states.map((state) => acquisitionTimestamp(state, files)))
    ?? (dates.every(validTimestamp) ? latestMediaDate(dates) : null);
}

export function groupTrackedWorks(states: readonly TrackedSeasonState[]) {
  const works = new Map<string, TrackedSeasonState[]>();
  for (const state of legacyArray(states).filter(isTrackedState)) {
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

function completionDates(states: readonly TrackedSeasonState[], files: SavedMediaRecord[], now: Date) {
  const raw = legacyArray(states);
  states = raw.filter(isTrackedState);
  // Missing or corrupt tracked seasons cannot establish that the whole work is complete.
  if (states.length !== raw.length) return null;
  files = readSavedMediaFiles(files);
  if (!completeCoverage(states, now)) return null;
  const dated = states.map((state) => {
    const { season } = state;
    return {
      state,
      exact: acquisitionTimestamp(state, files),
      legacy: latestMediaDate([season.legacyCompletedAt]),
      acquired: latestMediaDate([season.acquiredAt]),
      updated: latestMediaDate([season.updatedAt]),
      created: latestMediaDate([season.createdAt]),
    };
  });
  const completedAt = latestMediaDate(dated.map((item) => item.exact))
    ?? latestMediaDate(dated.map((item) => item.legacy))
    ?? latestMediaDate(dated.map((item) => item.acquired))
    ?? latestMediaDate(dated.map((item) => item.updated))
    ?? latestMediaDate(dated.map((item) => item.created))
    ?? (Number.isFinite(now.getTime()) ? now.toISOString() : null);
  return completedAt ? { completedAt, dated } : null;
}

export function estimateMediaCompletion(states: readonly TrackedSeasonState[], files: SavedMediaRecord[], now = new Date()) {
  return completionDates(states, files, now)?.completedAt ?? null;
}

export async function backfillMediaCompletion(
  repository: WorkflowRepository, states: TrackedSeasonState[], files: SavedMediaRecord[], now = new Date(),
): Promise<string | null> {
  const result = completionDates(states, files, now);
  if (!result) return null;
  const { completedAt, dated } = result;
  for (const { state, exact, legacy, acquired, updated, created } of dated) {
    const fallback = acquired ?? updated ?? created ?? completedAt;
    const legacyAt = exact || legacy ? null : fallback < completedAt ? fallback : completedAt;
    if (!legacyAt && state.season.lastWorkCompletedAt === completedAt) continue;
    try {
      await repository.recordMediaCompletion(state, completedAt, legacyAt);
    } catch (error) {
      console.error("[media-completion] backfill write failed", trackedWorkKey(state), state.season.id,
        error instanceof Error ? error.stack : error);
    }
  }
  return completedAt;
}

export async function backfillLibraryCompletions(repository: WorkflowRepository, states?: TrackedSeasonState[]): Promise<void> {
  const groups = [...groupTrackedWorks(states ?? await repository.listAllTrackedSeasonStates()).values()];
  for (const [index, group] of groups.entries()) {
    // SQLite writes are synchronous inside each async repository method.
    if (index > 0 && index % 25 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    const { accountId, connectedStorageId, title } = group[0]!;
    try {
      const files = connectedStorageId ? await repository.listSavedMediaFiles(accountId, connectedStorageId, title.id) : [];
      await backfillMediaCompletion(repository, group, files);
    } catch (error) {
      console.error("[media-completion] backfill read failed", trackedWorkKey(group[0]!),
        error instanceof Error ? error.stack : error);
    }
  }
}

export function mediaCleanupSchedule(
  completedAt: string | null, settings: { enabled: boolean; autoCleanupDays: number }, now = new Date(),
) {
  const completion = latestMediaDate([completedAt]);
  const empty = { completedAt: completion, scheduledCleanupAt: null, cleanupRemainingDays: null };
  if (!completion || !settings.enabled || !validCleanupDays(settings.autoCleanupDays)) return empty;
  const scheduled = new Date(Date.parse(completion) + settings.autoCleanupDays * 86_400_000);
  if (!Number.isFinite(scheduled.getTime())) return empty;
  const current = now.getTime();
  return {
    completedAt: completion,
    scheduledCleanupAt: scheduled.toISOString(),
    cleanupRemainingDays: Number.isFinite(current) ? Math.max(0, Math.ceil((scheduled.getTime() - current) / 86_400_000)) : null,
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
  scope: { accountId: string; connectedStorageId: string | null };
  storage: Pick<QuarkStorageExecutor, "deleteFiles" | "listTree" | "getDirectoryLocation" | "removeDirectory"> | null;
  protectedDirectories: ReadonlySet<string>;
  now: Date;
}

function isProtectedDirectory(id: string, protectedDirectories: ReadonlySet<string>): boolean {
  return id.trim() === "0" || protectedDirectories.has(id.trim());
}

export function hasOwnedCleanupFiles(
  files: SavedMediaRecord[], states: TrackedSeasonState[], protectedDirectories: ReadonlySet<string>,
): boolean {
  return files.length > 0 && !files.some((file) =>
    !file.fileId || !file.directoryId || file.fileId === file.directoryId ||
    isProtectedDirectory(file.directoryId, protectedDirectories) || isProtectedDirectory(file.fileId, protectedDirectories),
  ) && states.every((state) => !state.episodes.some((episode) => episode.obtained) ||
    files.some((file) => file.seasonNumber === state.season.seasonNumber));
}

function isWorkFolder(name: string, title: MediaTitle): boolean {
  if (title.tmdbId === null) return title.anilistId != null && name.endsWith(` {anilist-${title.anilistId}}`);
  return tmdbIdFromMediaLibraryFolderName(name) === title.tmdbId ||
    name === legacyMediaLibraryFolderName(title) ||
    name === legacyMediaLibraryFolderName({ ...title, title: storageTitleName(title.title) });
}

async function pruneEmptyQuarkDirectories(
  storage: NonNullable<QuarkCleanupContext["storage"]>,
  directoryIds: Iterable<string>,
  states: TrackedSeasonState[],
  protectedDirectories: ReadonlySet<string>,
): Promise<void> {
  const title = states[0]!.title;
  const seasons = new Map(states.map(({ season }) => [season.storageDirectoryId, season.seasonNumber]));
  const workParents = new Set<string>();
  for (const directoryId of directoryIds) {
    if (isProtectedDirectory(directoryId, protectedDirectories)) continue;
    try {
      const season = title.type === "movie" ? undefined : seasons.get(directoryId);
      const location = season === undefined ? undefined : await storage.getDirectoryLocation(directoryId);
      const { removed } = await storage.removeDirectory(directoryId, {
        onlyIfEmpty: true,
        ...(location ? { expectedParentId: location.parentId } : {}),
      });
      if (removed && location && /^Season \d+$/.test(location.name)) workParents.add(location.parentId);
    } catch (error) {
      console.warn(`[media-retention] could not prune Quark directory ${directoryId}`, error);
    }
  }
  // All season directories are processed before checking their common parent.
  for (const directoryId of workParents) {
    if (isProtectedDirectory(directoryId, protectedDirectories)) continue;
    try {
      const { name, parentId } = await storage.getDirectoryLocation(directoryId);
      if (parentId === "0" || !protectedDirectories.has(parentId) || !isWorkFolder(name, title)) continue;
      await storage.removeDirectory(directoryId, { onlyIfEmpty: true, expectedParentId: parentId });
    } catch (error) {
      console.warn(`[media-retention] could not prune Quark work directory ${directoryId}`, error);
    }
  }
}

export type QuarkCleanupResult =
  | { status: "cleaned"; title: string; deletedFiles: number; removedSeasons: number; completedAt: string | null; cleanedAt: string }
  | { status: "not_found" | "busy" | "unverified" | "not_due" | "quark_unavailable" };

export async function cleanupQuarkWork(
  input: QuarkCleanupContext & { titleId: string; seasonNumber?: number; cutoff?: string; initialStates?: TrackedSeasonState[] },
): Promise<QuarkCleanupResult> {
  const { repository, scope, storage, now } = input;
  const readStates = async () => (await repository.listTrackedSeasonStates(scope)).filter((item) =>
    item.title.id === input.titleId && item.connectedStorageId === scope.connectedStorageId &&
    (input.seasonNumber === undefined || item.season.seasonNumber === input.seasonNumber));
  const readFiles = async () => {
    const files = scope.connectedStorageId
      ? await repository.listSavedMediaFiles(scope.accountId, scope.connectedStorageId, input.titleId) : [];
    return input.seasonNumber === undefined ? files : files.filter(({ seasonNumber }) => seasonNumber === input.seasonNumber);
  };
  const validate = (files: SavedMediaRecord[], states: TrackedSeasonState[], completedAt: string | null): "not_due" | "unverified" | "quark_unavailable" | null => {
    if (input.cutoff && (!completedAt || completedAt > input.cutoff)) return "not_due";
    if (!input.cutoff && !files.length && states.every((state) =>
      state.episodes.every((episode) => !episode.obtained && !episode.verifiedFileIds?.length))) return null;
    if (!hasOwnedCleanupFiles(files, states, input.protectedDirectories)) return "unverified";
    return storage ? null : "quark_unavailable";
  };
  const check = async (states: TrackedSeasonState[]) => {
    const files = await readFiles();
    const completedAt = await backfillMediaCompletion(repository, states, files, now);
    return { files, completedAt, status: validate(files, states, completedAt) };
  };
  const states = input.initialStates ?? await readStates();
  const first = states[0];
  if (!first) return { status: "not_found" };
  const initial = await check(states);
  if (initial.status) return { status: initial.status };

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
    const { files, completedAt, status } = await check(latest);
    if (status) return { status };
    const byDirectory = new Map<string, Set<string>>();
    for (const file of files) {
      const ids = byDirectory.get(file.directoryId) ?? new Set<string>();
      ids.add(file.fileId);
      byDirectory.set(file.directoryId, ids);
    }
    let deletedFiles = 0;
    for (const [directoryId, recordedIds] of byDirectory) {
      if (!storage) return { status: "quark_unavailable" };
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
    if (storage && byDirectory.size > 0) {
      await pruneEmptyQuarkDirectories(storage, byDirectory.keys(), latest, input.protectedDirectories);
    }
    const lastSavedAt = completedAt ?? latestMediaDate(latest.map((state) => state.season.lastWorkCompletedAt));
    const result = await repository.untrackTitle(title.tmdbId, scope, title.type === "movie" ? "movie" : "tv",
      input.seasonNumber, title.anilistId, { runId, cleanedAt, lastSavedAt });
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
    const perSeason = group.some(isNativeAniListSeriesSeason);
    const batches = perSeason ? group.map((state) => [state]) : [group];
    for (const batch of batches) {
      const seasonNumber = perSeason ? batch[0]!.season.seasonNumber : undefined;
      try {
        const result = await cleanupQuarkWork({ ...input, titleId, cutoff, initialStates: batch,
          ...(seasonNumber === undefined ? {} : { seasonNumber }) });
        if (result.status === "cleaned") cleaned.push(seasonNumber === undefined ? result.title : `${result.title} 第 ${seasonNumber} 季`);
      } catch (error) {
        input.onError?.(error);
      }
    }
  }
  return cleaned;
}
