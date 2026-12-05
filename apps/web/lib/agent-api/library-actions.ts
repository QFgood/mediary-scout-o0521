import {
  isMovieUnreleased, queueReplaceRequest, userMessageDrive,
  validateUserMessageInput, type TrackedSeasonState, type WorkflowRepository,
} from "@media-track/workflow";

export async function retryTrackedSeason(repo: WorkflowRepository, state: TrackedSeasonState) {
  const { accountId, connectedStorageId, title, season, episodes } = state;
  const scope = { accountId, connectedStorageId };
  const now = new Date().toISOString();
  if (title.anilistStatus === "NOT_YET_RELEASED" ||
      (title.type === "movie" && isMovieUnreleased(title.releaseDate, now, title.anilistStatus))) {
    return { status: "not_ready", message: "作品尚未上映。" };
  }
  const active = (await repo.listActiveWorkflowRuns(scope)).find((run) =>
    run.title.id === title.id && run.connectedStorageId === connectedStorageId &&
    run.workflowRun.kind !== "staging_recovery");
  if (active) {
    return { status: "already_running", workflowRunId: active.workflowRun.id, message: "该作品已在获取队列中。" };
  }
  const lastRun = await repo.getLatestAcquisitionRun(state);
  const hadFailure = lastRun?.status === "failed" || lastRun?.status === "no_coverage";
  const hasMissing = title.type === "movie" ? !episodes.some((episode) => episode.obtained)
    : episodes.some((episode) => episode.airStatus === "aired" && !episode.obtained);
  if (!hasMissing && !hadFailure) {
    return { status: "nothing_missing", message: "该作品暂无可补的缺集。" };
  }
  const id = crypto.randomUUID();
  const movie = title.type === "movie";
  const result = await repo.reserveWorkflowRun({
    ...scope, title, season, episodes,
    workflowRun: {
      id, trackedSeasonId: season.id, startedAt: now, finishedAt: null, status: "queued",
      kind: movie ? "movie_init" : "type2_init",
      auditEvents: [{
        type: movie ? "movie_init_queued" : "tracking_request_queued",
        message: "单作品补缺", data: { keyword: title.title },
      }],
    },
    notifications: [], resourceSnapshots: [], decisions: [], transferAttempts: [],
    blockIfTitleHasActiveRun: true, keepCurrentEpisodes: true, requireTrackedSeason: true,
  });
  if (result.status === "reserved") {
    return { status: "queued", workflowRunId: id, message: "该作品已加入补缺队列。" };
  }
  if (result.status === "already_active") {
    return { status: "already_running", workflowRunId: result.snapshot.workflowRun.id, message: "该作品已在获取队列中。" };
  }
  return { status: "not_tracked", message: "作品已不在媒体库中。" };
}

export async function refetchTrackedWork(repo: WorkflowRepository, state: TrackedSeasonState, raw: string) {
  const body = raw.trim();
  const episodeTags = state.title.type === "movie" ? ["MOVIE"] : [];
  const invalid = validateUserMessageInput({ body, episodeTags });
  if (invalid) return { status: "invalid", message: invalid };
  if (!state.episodes.some((episode) => episode.obtained)) {
    return { status: "not_acquired", message: "尚无已获取的资源可反馈。" };
  }
  const work = { accountId: state.accountId, drive: userMessageDrive(state.connectedStorageId), titleKey: state.title.id };
  const now = new Date().toISOString();
  await repo.createUserMessage({ ...work, body, episodeTags, now });
  await repo.markUserMessagesUrgent({ ...work, now });
  const result = await queueReplaceRequest({ repository: repo, work, origin: "user" });
  return { ...result, message: result.status === "already_running"
    ? "反馈已提交，当前任务结束后 Agent 会继续处理。"
    : result.status === "queued" ? "反馈已提交，Agent 换源任务已入队。" : "作品已不在媒体库中。" };
}
