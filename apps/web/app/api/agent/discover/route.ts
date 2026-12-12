import { connection, NextResponse, type NextRequest } from "next/server";
import { mediaIdentities, mediaIdentityKey } from "@media-track/workflow";
import { getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { discoverFeed } from "../../../../lib/agent-api/discover-cache";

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
    const states = await getWorkflowRepository().listTrackedMedia({
      accountId, connectedStorageId: params.get("storageId") || null,
    });
    const excluded = new Set(mediaIdentities(states).map(mediaIdentityKey));
    const { items, hasMore } = await discoverFeed(accountId, category, page, excluded, params.get("refresh") === "1");
    return NextResponse.json({ category, page, items, hasMore }, {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch {
    return NextResponse.json({ error: "推荐服务暂时不可用" }, { status: 502 });
  }
}
