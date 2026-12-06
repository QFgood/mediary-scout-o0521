import { NextResponse, type NextRequest } from "next/server";
import { agentApiGuard } from "./guard";
import { getOwnerAccountId } from "./owner";
import { assertNotDemoFromEnv } from "../demo-mode";
import { acquireLlmPreflightError, cleanupLibraryWork, getWorkflowRepository } from "../workflow-runtime";
import { refetchTrackedWork, retryTrackedSeason } from "./library-actions";

export async function handleLibraryAction(request: NextRequest, id: string, action: "retry" | "refetch" | "cleanup") {
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) return access;
  try { assertNotDemoFromEnv(process.env); }
  catch { return NextResponse.json({ error: "demo 模式禁止写操作" }, { status: 403 }); }

  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body) || !id || id.length > 200 ||
      (body.storageId != null && typeof body.storageId !== "string") ||
      (action === "refetch" && typeof body.message !== "string")) {
    return NextResponse.json({ error: "请求参数无效" }, { status: 400 });
  }
  const accountId = access.accountId ?? await getOwnerAccountId();
  const repo = getWorkflowRepository();
  const states = (await repo.listTrackedSeasonStates({ accountId, connectedStorageId: body.storageId ?? null }))
    .filter((state) =>
      (action !== "cleanup" || body.storageId !== null || state.connectedStorageId === null) &&
      (state.season.id === id || (action === "cleanup" && state.title.id === id)));
  const targets = action === "cleanup"
    ? [...new Map(states.map((state) => [JSON.stringify([state.connectedStorageId, state.title.id]), state])).values()]
    : states;
  const [state] = targets;
  if (!state || targets.length !== 1) {
    return NextResponse.json({ error: targets.length ? "请指定作品所在网盘" : "作品已不在媒体库中" },
      { status: targets.length ? 409 : 404 });
  }
  if (action === "cleanup") {
    try {
      // A root season tracked before series linking has no metadataOrigin yet.
      const result = id === state.season.id && state.title.source === "anilist" &&
          state.title.tmdbId === null && state.title.type !== "movie"
        ? await cleanupLibraryWork(accountId, state.connectedStorageId, state.title.id, state.season.seasonNumber)
        : await cleanupLibraryWork(accountId, state.connectedStorageId, state.title.id);
      if (result.status === "cleaned") return NextResponse.json(result);
      const error = result.status === "busy" ? "作品正在处理，请稍后再清理。"
        : result.status === "unverified" ? "缺少可核验的夸克文件记录，作品已保留。"
        : result.status === "not_found" ? "作品已不在媒体库中。"
        : "清理需要绑定且已登录的夸克网盘。";
      return NextResponse.json({ error, status: result.status }, { status: result.status === "not_found" ? 404 : 409 });
    } catch (error) {
      console.error("[media-cleanup] manual cleanup failed", error);
      return NextResponse.json({ error: "夸克清理未完成，媒体库记录已保留，可稍后重试。" }, { status: 502 });
    }
  }
  const preflight = await acquireLlmPreflightError(accountId);
  if (preflight) return NextResponse.json({ error: preflight }, { status: 409 });
  if (state.connectedStorageId &&
      (await repo.listConnectedStorages(accountId)).find(({ id }) => id === state.connectedStorageId)?.status === "frozen") {
    return NextResponse.json({ error: "网盘登录已失效，请重新绑定后重试。" }, { status: 409 });
  }
  const result = action === "retry" ? await retryTrackedSeason(repo, state) : await refetchTrackedWork(repo, state, body.message);
  if (result.status === "invalid" || result.status === "not_acquired" || result.status === "not_ready" || result.status === "not_tracked") {
    return NextResponse.json({ error: result.message, status: result.status }, { status: 409 });
  }
  return NextResponse.json(result);
}
