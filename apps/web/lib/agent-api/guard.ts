import { isIPv4 } from "node:net";
import { isRemoteRequest, isMultiUserEnabled } from "../workflow-runtime";
import { NextResponse, type NextRequest } from "next/server";
import { getAgentApiToken, verifyAgentApiToken } from "./auth";

const LAN_REQUESTS = new Set([
  "GET /api/agent/library",
  "GET /api/agent/activity",
  "GET /api/agent/search",
  "POST /api/agent/acquire",
  "POST /api/agent/patrol",
]);

function isPrivateIpv4(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [first, second = 0] = address.split(".").map(Number);
  return first === 10 || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function allowsLanBinding(request: NextRequest): boolean {
  // Compose uses the same opt-in address for the actual host-side port binding.
  // Host/forwarding checks are additional constraints, not a network boundary.
  const address = process.env.MEDIA_TRACK_AGENT_LAN_IP?.trim();
  if (!address || !isPrivateIpv4(address) || isMultiUserEnabled()) return false;

  const headers = request.headers;
  if (isRemoteRequest(headers) || headers.has("forwarded") || headers.has("origin") ||
    headers.has("sec-fetch-site")) return false;
  const host = headers.get("host");
  if (!host || host.split(":")[0] !== address) return false;
  const forwardedFor = headers.get("x-forwarded-for")?.trim().replace(/^::ffff:/i, "");
  if (forwardedFor && !isPrivateIpv4(forwardedFor) && forwardedFor !== "127.0.0.1" && forwardedFor !== "::1") return false;
  const forwardedHost = headers.get("x-forwarded-host");
  if (forwardedHost !== null && forwardedHost !== host) return false;
  return LAN_REQUESTS.has(`${request.method} ${request.nextUrl.pathname}`);
}

/**
 * Security-relevant gate for all /api/agent/* routes:
 * - Opted-in direct LAN requests may use the limited Homelab routes anonymously
 * - Other requests without a configured token → 404
 * - Token configured but wrong/missing header → 401 + WWW-Authenticate
 * - Valid → null (caller proceeds)
 */
export async function agentApiGuard(request: NextRequest): Promise<NextResponse | null> {
  const authorization = request.headers.get("authorization");
  if (authorization === null && allowsLanBinding(request)) return null;
  const configured = await getAgentApiToken();
  if (!configured) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  const valid = await verifyAgentApiToken(authorization);
  if (!valid) {
    return NextResponse.json(
      { error: "unauthorized" },
      { status: 401, headers: { "WWW-Authenticate": "Bearer" } },
    );
  }
  return null;
}
