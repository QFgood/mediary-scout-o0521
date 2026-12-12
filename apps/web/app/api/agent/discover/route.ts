import { resolveOmdbKey } from "../../../../lib/omdb";
import { connection, NextResponse, type NextRequest } from "next/server";
import { mediaIdentities, mediaIdentityKey } from "@media-track/workflow";
import { getWorkflowRepository, getAccountScopedSettings, getTmdbAccesses } from "../../../../lib/workflow-runtime";
import { getAniListClient } from "../../../../lib/anilist/server-client";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { discoverTmdb } from "../../../../lib/agent-api/discover";

export async function GET(request: NextRequest) {
  await connection();
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) return access;
  const params = request.nextUrl.searchParams;
  const category = params.get("category");
  const page = Number(params.get("page") ?? 1);
  if ((category !== "movie" && category !== "tv" && category !== "anime") ||
      !Number.isInteger(page) || page < 1 || page > 2000) {
    return NextResponse.json({ error: "推荐参数无效" }, { status: 400 });
  }
  try {
    const accountId = access.accountId ?? await getOwnerAccountId();
    const states = await getWorkflowRepository().listTrackedSeasonStates({
      accountId, connectedStorageId: params.get("storageId") || null,
    });
    const excluded = new Set(states.flatMap(state => mediaIdentities([state]).map(mediaIdentityKey)));
    const settings = getAccountScopedSettings(accountId);
    const feed = category === "anime"
      ? await (await getAniListClient(accountId)).discover(page)
      : await discoverTmdb(category, page, await getTmdbAccesses(settings), excluded,
        await resolveOmdbKey(settings));
    const items = feed.items.filter(row => !("anilistId" in row) || !excluded.has("anilist:" + row.anilistId));
    return NextResponse.json({ category, page, items, hasMore: feed.hasMore }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch {
    return NextResponse.json({ error: "推荐服务暂时不可用" }, { status: 502 });
  }
}
