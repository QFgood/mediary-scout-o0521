import { ManualCleanupButton } from "../../../../components/manual-cleanup-button";
import { MediaCleanupInfo, releaseStatusLabels } from "../../../../components/media-cleanup-info";
import { loadTitleSchedule } from "../../../../lib/agent-api/library-completion";
import Link from "next/link";
import { Suspense } from "react";
import { connection } from "next/server";
import { getTrackedSeasonStatusView, isMovieUnreleased, type EpisodeDisplayState } from "@media-track/workflow";
import { mediaPosterUrl } from "@media-track/workflow/scope";
import { AppSidebar } from "../../../../components/app-sidebar";
import { BackLink } from "../../../../components/back-link";
import { GitHubNameplate } from "../../../../components/github-nameplate";
import { RequestTrackButton } from "../../../../components/request-track-button";
import { AcquireProgressBadge } from "../../../../components/acquire-progress-badge";
import { AcquiringPoller } from "../../../../components/acquiring-poller";
import { UntrackButton } from "../../../../components/untrack-button";
import { getAniListClient } from "../../../../lib/anilist/server-client";
import { isAniListSeriesFormat } from "../../../../lib/anilist/mapper";
import { findAniListSeason } from "../../../../lib/anilist/series-view";
import { AniListSeasonPicker } from "../../../../components/anilist-season-picker";
import { prepareAniListSeriesSeason } from "../../../../lib/anilist/native-target";
import { isDemoMode } from "../../../../lib/demo-mode";
import { getWorkflowRepository, resolveGlobalWorkspace } from "../../../../lib/workflow-runtime";

const LABELS: Record<EpisodeDisplayState, string> = {
  obtained: "已获取", missing_aired: "待获取", unaired: "未播出", provider_ahead: "资源先行", unknown: "状态未定",
};

export default function AniListDetailPage(props: {
  params: Promise<{ anilistId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <Suspense fallback={<main className="main product-main" aria-busy="true">正在读取动画条目…</main>}><AniListDetail {...props} /></Suspense>;
}

async function AniListDetail({ params, searchParams }: {
  params: Promise<{ anilistId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  await connection();
  const rawId = (await params).anilistId;
  const id = /^[1-9]\d*$/.test(rawId) ? Number(rawId) : NaN;
  const query = await searchParams ?? {};
  const workspace = await resolveGlobalWorkspace(typeof query.w === "string" ? query.w : undefined);
  const from = query.from === "library" ? "library" : "search";
  const back = `${workspace.basePath}?tab=${from}${from === "search" ? "&source=anilist" : ""}`;
  const repository = getWorkflowRepository();
  const scope = { accountId: workspace.accountId, connectedStorageId: workspace.connectedStorageId };
  const valid = Number.isSafeInteger(id) && id > 0 && id <= 2_147_483_647;
  const states = valid ? await repository.listTrackedSeasonStates(scope) : [];
  let tracked = findAniListSeason(states, id);
  let target = tracked ? { title: tracked.title, season: tracked.season } : null;
  let unavailable = "未找到该 AniList 动画条目。";
  let format: string | null = null;
  if (valid) {
    try {
      const chain = await (await getAniListClient(workspace.accountId)).resolveAniListSeriesChain(id);
      const media = chain?.seasons.find(({ anilistId }) => anilistId === id);
      if (chain && media) {
        format = media.format ?? null;
        const prepared = prepareAniListSeriesSeason(chain, media.seasonNumber);
        if (prepared.supported) {
          tracked ??= states.find((state) => state.title.id === prepared.target.title.id);
          target ??= prepared.target;
        } else unavailable = prepared.reason;
      }
    } catch { unavailable = "AniList 元数据暂时不可用，请稍后重试。"; }
  }
  const group = tracked ? states.filter((state) =>
    state.title.id === tracked!.title.id && state.connectedStorageId === tracked!.connectedStorageId)
    .sort((a, b) => a.season.seasonNumber - b.season.seasonNumber) : [];
  const active = target ? (await repository.listActiveWorkflowRuns(scope)).find((run) => run.title.id === target?.title.id) : null;
  const movie = target?.title.type === "movie";
  const unreleased = (target?.season.metadataOrigin?.status ?? target?.title.anilistStatus) === "NOT_YET_RELEASED" ||
    movie && isMovieUnreleased(target?.title.releaseDate, new Date().toISOString(), target?.title.anilistStatus);
  const statusViews = await Promise.all(group.map((state) =>
    getTrackedSeasonStatusView({ repository, trackedSeasonId: state.season.id, scope })));
  const schedule = await loadTitleSchedule(repository, workspace.accountId, tracked ? [tracked] : []);
  const seasonSchedules = group.length > 1
    ? await Promise.all(group.map((state) => loadTitleSchedule(repository, workspace.accountId, [state])))
    : [];
  const poster = mediaPosterUrl(target?.title.posterPath);
  return (
    <div className="app-shell">
      <AppSidebar active={from} basePath={workspace.basePath} activeStorageId={workspace.activeStorageId} />
      <main className="main product-main product-main-hub">
        <BackLink label={from === "library" ? "媒体库" : "搜索"} fallbackHref={back} />
        {target ? <section className="title-hub">
          {active ? <AcquiringPoller /> : null}
          <header className="hub-header">
            <div className="hub-poster">{poster ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={poster} alt={`${target.title.title} 海报`} />
            ) : <span className="poster-fallback">{target.title.title.slice(0, 4)}</span>}</div>
            <div className="hub-title-block">
              <h1>{target.title.title}</h1>
              <p className="hub-attributes">AniList · {target.title.year || "年份未定"} · {movie ? "电影" : (target.season.totalEpisodes ? `共 ${target.season.totalEpisodes} 集` : "集数未定")}</p>
              <p className="panel-note">{movie ? "未上映电影支持预定，上映后由巡检自动尝试获取。" : "按各 AniList 条目的相对集号获取与追更。"}</p>
              <div className="hub-actions">
                {active ? <AcquireProgressBadge tmdbId={null} anilistId={target.title.anilistId} storageId={workspace.activeStorageId} />
                  : !isDemoMode() && isAniListSeriesFormat(format) ? <AniListSeasonPicker anilistId={id} storageId={workspace.activeStorageId} reserve={unreleased} />
                  : !isDemoMode() && unreleased && !tracked?.episodes.some((e) => e.obtained) ? <RequestTrackButton candidateId={`anilist_anime_${id}`} anilistId={id} storageId={workspace.activeStorageId} actionState={tracked ? "reserved" : "can_reserve"} label={tracked ? "已预定" : "预定"} />
                  : !isDemoMode() && (!tracked || !tracked.episodes.length) ? <RequestTrackButton candidateId={`anilist_anime_${id}`} anilistId={id} storageId={workspace.activeStorageId} /> : null}
                {tracked && !isDemoMode() ? <UntrackButton tmdbId={null} anilistId={tracked.title.anilistId} mediaKind={movie ? "movie" : "tv"} storageId={workspace.activeStorageId} basePath={workspace.basePath} /> : null}
                <a href={`https://anilist.co/anime/${id}`} target="_blank" rel="noreferrer">AniList 资料</a>
              </div>
            </div>
          </header>
          {target.title.overview ? <p className="hub-synopsis">{target.title.overview}</p> : null}
          {movie && <p>{statusViews[0]?.obtainedCount ? "已入库" : unreleased ? tracked ? "尚未上映 · 已预定" : "尚未上映 · 可预定" : "尚未入库"}</p>}
          {tracked && <span className="hub-badge tone-indigo">{releaseStatusLabels[schedule.releaseStatus]}</span>}
          {group.length < 2 && <><MediaCleanupInfo schedule={schedule} />
            {schedule.cleanupTarget && !isDemoMode() && <ManualCleanupButton target={schedule.cleanupTarget} basePath={workspace.basePath} />}</>}
          {!movie && group.map((state, index) => {
            const status = statusViews[index];
            return <section key={state.season.id}>
              <h2>第 {state.season.seasonNumber} 季</h2>
              <p>已获取 {status?.obtainedCount ?? 0} / {state.season.totalEpisodes} 集</p>
              {status && <div className="episode-grid hub-episode-grid" aria-label="条目集数状态">{status.episodes.map((episode) => (
                <div key={episode.episodeCode} className={`episode-cell ${episode.displayState.replaceAll("_", "-")}`}
                  title={`${episode.episodeCode} · ${LABELS[episode.displayState]}`}>
                  <strong>{episode.episodeCode.replace(/^S\d+/, "")}</strong><span>{LABELS[episode.displayState]}</span>
                </div>
              ))}</div>}
              {seasonSchedules[index] && <MediaCleanupInfo schedule={seasonSchedules[index]} />}
              {group.length >= 2 && !isDemoMode() &&
                <ManualCleanupButton target={{ id: state.season.id, storageId: state.connectedStorageId }} basePath={workspace.basePath} seasonNumber={state.season.seasonNumber} />}
            </section>;
          })}

        </section> : <div className="quiet-state"><strong>{unavailable}</strong><Link href={back}>返回搜索</Link></div>}
        <GitHubNameplate />
      </main>
    </div>
  );
}
