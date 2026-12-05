import { NextResponse, type NextRequest } from "next/server";
import { agentApiGuard } from "./guard";
import { getOwnerAccountId } from "./owner";
import { assertNotDemoFromEnv } from "../demo-mode";
import { acquireLlmPreflightError, getWorkflowRepository } from "../workflow-runtime";
import { refetchTrackedWork, retryTrackedSeason } from "./library-actions";

export async function handleLibraryAction(request: NextRequest, id: string, action: "retry" | "refetch") {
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
    .filter((state) => state.season.id === id);
  const [state] = states;
  if (!state || states.length !== 1) {
    return NextResponse.json({ error: states.length ? "请指定作品所在网盘" : "作品已不在媒体库中" },
      { status: states.length ? 409 : 404 });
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
