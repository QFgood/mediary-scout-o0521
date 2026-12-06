import { mediaCleanupSchedule, seasonReleaseStatus, trackedSeasonProgress, trackedWorkKey } from "@media-track/workflow";
import { connection, NextResponse, type NextRequest } from "next/server";
import { getWorkflowRepository } from "../workflow-runtime";
import { agentApiGuard } from "./guard";
import { createWorkLookup, loadCleanupSettings } from "./library-completion";
import { getOwnerAccountId } from "./owner";

export async function readLibrary(request: NextRequest, id?: string) {
  await connection();
  try {
    const access = await agentApiGuard(request);
    if (access instanceof NextResponse) return access;
    const accountId = access.accountId ?? await getOwnerAccountId();
    const storageId = request.nextUrl.searchParams.get("storageId") || null;
    const repository = getWorkflowRepository();
    const states = await repository.listTrackedSeasonStates({ accountId, connectedStorageId: storageId });
    const matches = id === undefined ? [] : states.filter((state) => state.season.id === id || state.title.id === id);
    const target = matches.find((state) => state.season.id === id) ?? matches[0];
    if (id !== undefined && !target) {
      return NextResponse.json({ ok: false, error: "作品已不在媒体库中" }, { status: 404 });
    }
    if (new Set(matches.map(trackedWorkKey)).size > 1) {
      return NextResponse.json({ ok: false, error: "请指定作品所在网盘" }, { status: 409 });
    }

    const settings = await loadCleanupSettings(repository, accountId);
    const now = new Date();
    const lookup = createWorkLookup(repository, states, now);
    const selected = target ? states.filter((state) => trackedWorkKey(state) === trackedWorkKey(target)) : states;
    const items = await Promise.all(selected.map(async (state) => {
      const work = await lookup(state);
      return {
        ...mediaCleanupSchedule(work.completedAtForSeason(state), settings, now),
        releaseStatus: work.releaseStatus,
        seasonReleaseStatus: seasonReleaseStatus(state, now),
        canManualCleanup: true,
        title: state.title.title,
        libraryId: state.season.id,
        acquiredAt: work.acquiredAt(state),
        acquisitionStatus: (await repository.getLatestAcquisitionRun(state))?.status ?? null,
        ...(state.season.metadataOrigin ? { metadataAniListId: state.season.metadataOrigin.anilistId } : {}),
        tmdbId: state.title.tmdbId,
        posterPath: state.title.posterPath ?? null,
        ...(state.title.anilistId === undefined ? {} : { source: "anilist", anilistId: state.title.anilistId }),
        type: state.title.type,
        year: state.title.year,
        seasonNumber: state.season.seasonNumber,
        status: state.season.status,
        ...trackedSeasonProgress(state),
        connectedStorageId: state.connectedStorageId ?? null,
      };
    }));
    return NextResponse.json({
      count: items.length, items,
      ...(target ? { item: items.find((item) => item.libraryId === target.season.id) } : {}),
    });
  } catch (error) {
    console.error("[library] request failed", id ?? "list", error instanceof Error ? error.stack : error);
    const message = error instanceof Error ? error.message.trim().split(/\r?\n/, 1)[0]
      ?.replace(/(\w+:\/\/)[^/\s@]+@/g, "$1[redacted]@").slice(0, 240) : "";
    return NextResponse.json({ ok: false, error: message || "媒体库查询失败" }, { status: 500 });
  }
}
