import { resolveOmdbKey } from "../../../../lib/omdb";
import { connection, NextResponse, type NextRequest } from "next/server";
import { fetch as directFetch } from "undici";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { probeServices } from "../../../../lib/agent-api/service-health";
import { createSocks5Fetch, serviceProxyUrl } from "../../../../lib/service-proxy";
import { getServiceProxyConfig } from "../../../../lib/service-proxy-config";
import {
  getAccountScopedSettings, getAssrtToken, PANSOU_BASE_URL_SETTING_KEY, resolveAgentModelConfig,
} from "../../../../lib/workflow-runtime";

export async function GET(request: NextRequest) {
  await connection();
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) return access;
  const settings = getAccountScopedSettings(access.accountId ?? await getOwnerAccountId());
  const [pansou, subtitle, agent, proxy, omdb] = await Promise.all([
    settings.getSetting(PANSOU_BASE_URL_SETTING_KEY), getAssrtToken(settings),
    resolveAgentModelConfig(settings), getServiceProxyConfig(settings), resolveOmdbKey(settings),
  ]);
  // Bypass Next's fetch URL logging/cache: Assrt accepts a token in the query.
  const direct = directFetch as unknown as typeof fetch;
  const services = await probeServices({ pansou, subtitle, agent, omdb }, (key, url, init) => {
    const via = key === "agent" ? "" : serviceProxyUrl(proxy, key === "omdb" ? "tmdb" : key === "subtitle" ? "assrt" : "pansou");
    return (via ? createSocks5Fetch(via, direct) : direct)(url, init);
  });
  return NextResponse.json({ services }, { headers: { "Cache-Control": "private, no-store" } });
}
