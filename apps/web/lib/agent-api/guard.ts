import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";
import { NextResponse, type NextRequest } from "next/server";
import {
  isMultiUserEnabled,
  isRemoteRequest,
  resolveSessionAccountId,
  SESSION_COOKIE_NAME,
} from "../workflow-runtime";
import { getAgentApiToken, verifyAgentApiToken } from "./auth";

type AgentAccess = { accountId: string | null };

export async function agentApiGuard(request: NextRequest): Promise<NextResponse | AgentAccess> {
  const authorization = request.headers.get("authorization");
  if (authorization && await verifyAgentApiToken(authorization)) {
    // The instance-wide token retains its existing owner scope.
    return { accountId: null };
  }

  // Cookie and LAN requests made by browsers must not authorize cross-site writes.
  if (!["GET", "HEAD", "OPTIONS"].includes(request.method) &&
      request.headers.get("sec-fetch-site") === "cross-site") {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const multiUser = isMultiUserEnabled();
  if (!multiUser && !isRemoteRequest(request.headers)) {
    return { accountId: DEFAULT_ACCOUNT_ID };
  }

  const cookie = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  if (cookie) {
    const accountId = await resolveSessionAccountId(cookie);
    if (accountId && (multiUser || accountId === DEFAULT_ACCOUNT_ID)) {
      return { accountId };
    }
  }

  if (!await getAgentApiToken()) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  return NextResponse.json(
    { error: "unauthorized" },
    { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
  );
}
