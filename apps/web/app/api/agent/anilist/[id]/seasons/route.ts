import { connection, NextResponse, type NextRequest } from "next/server";
import { getAniListClient } from "../../../../../../lib/anilist/server-client";
import { getWorkflowRepository } from "../../../../../../lib/workflow-runtime";
import { agentApiGuard } from "../../../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../../../lib/agent-api/owner";
import { summarizeAniListSeasons } from "../../../../../../lib/anilist/series-view";

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  await connection();
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) return access;
  const rawId = (await context.params).id;
  const id = Number(rawId);
  if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(id) || id > 2_147_483_647) {
    return NextResponse.json({ error: "AniList ID 无效。" }, { status: 400 });
  }
  try {
    const accountId = access.accountId ?? await getOwnerAccountId();
    const client = await getAniListClient(accountId);
    const chain = await client.resolveAniListSeriesChain(id);
    if (!chain) return NextResponse.json({ error: "未找到 AniList 作品。" }, { status: 404 });
    const states = await getWorkflowRepository().listTrackedSeasonStates({
      accountId, connectedStorageId: request.nextUrl.searchParams.get("storageId") || null,
    });
    return NextResponse.json({ rootAnilistId: chain.rootAnilistId, rootTitle: chain.rootTitle, rootYear: chain.rootYear,
      seasons: summarizeAniListSeasons(chain, states) });
  } catch (error) {
    console.warn("[anilist] series lookup failed", id, error);
    return NextResponse.json({ error: "暂时无法读取 AniList 季度，请稍后重试。" }, { status: 502 });
  }
}
