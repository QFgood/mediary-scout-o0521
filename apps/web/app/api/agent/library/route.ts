import { mediaCleanupSchedule } from "@media-track/workflow";
import { createCompletionLookup, loadCleanupSettings } from "../../../../lib/agent-api/library-completion";
import { trackedAcquiredAt } from "../../../../lib/agent-api/library-search";
import { connection, NextResponse, type NextRequest } from "next/server";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";

export async function GET(request: NextRequest) {
  await connection();
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) {
    return access;
  }
  const accountId = access.accountId ?? await getOwnerAccountId();
  const storageId = new URL(request.url).searchParams.get("storageId");
  const scope = { accountId, connectedStorageId: storageId || null };

  const repository = getWorkflowRepository();
  const states = await repository.listTrackedSeasonStates(
    storageId ? scope : accountId,
  );

  const completion = createCompletionLookup(repository, states);
  const settings = await loadCleanupSettings(repository, accountId);
  const now = new Date();
  const items = await Promise.all(states.map(async (state) => {
    const airedMissing = state.episodes.filter(
      (episode) => episode.airStatus === "aired" && !episode.obtained,
    );
    return {
      ...mediaCleanupSchedule(await completion(state), settings, now),
      title: state.title.title,
      libraryId: state.season.id,
      acquiredAt: await trackedAcquiredAt(repository, state),
      acquisitionStatus: (await repository.getLatestAcquisitionRun(state))?.status ?? null,
      ...(state.season.metadataOrigin ? { metadataAniListId: state.season.metadataOrigin.anilistId } : {}),
      tmdbId: state.title.tmdbId,
      posterPath: state.title.posterPath ?? null,
      ...(state.title.anilistId === undefined ? {} : { source: "anilist", anilistId: state.title.anilistId }),
      type: state.title.type,
      year: state.title.year,
      seasonNumber: state.season.seasonNumber,
      status: state.season.status,
      totalEpisodes: state.season.totalEpisodes,
      obtainedCount: state.episodes.filter((episode) => episode.obtained).length,
      missingAired: airedMissing.map((episode) => episode.episodeCode),
      connectedStorageId: state.connectedStorageId ?? null,
    };
  }));

  return NextResponse.json({ count: items.length, items });
}
