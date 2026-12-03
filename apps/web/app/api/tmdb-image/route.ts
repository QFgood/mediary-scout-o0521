import { connection, NextResponse, type NextRequest } from "next/server";
import { agentApiGuard } from "../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../lib/agent-api/owner";
import { getServiceProxyFetch } from "../../../lib/service-proxy";
import { getAccountScopedSettings } from "../../../lib/workflow-runtime";

const imageSizes = new Set(["w185", "w342", "w500", "original"]);
const imageFile = /^\/?[a-zA-Z0-9_.-]+\.(jpg|jpeg|png|webp)$/;
const imageTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

export async function GET(request: NextRequest) {
  await connection();
  const path = request.nextUrl.searchParams.get("path") ?? "";
  const size = request.nextUrl.searchParams.get("size") ?? "w342";
  if (!imageSizes.has(size) || path.length > 256 || path.trim() !== path || !imageFile.test(path)) {
    return NextResponse.json({ error: "Invalid TMDB image path or size" }, { status: 400 });
  }
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) return access;
  const target = `https://image.tmdb.org/t/p/${size}/${path.replace(/^\//, "")}`;
  try {
    const accountId = access.accountId ?? await getOwnerAccountId();
    const transport = await getServiceProxyFetch(getAccountScopedSettings(accountId), "tmdb") ?? globalThis.fetch;
    const response = await transport(target, {
      redirect: "error",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(12000)]),
    });
    const contentType = (response.headers.get("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!response.ok || !response.body || !imageTypes.has(contentType)) {
      await response.body?.cancel();
      return NextResponse.json({ error: "TMDB image unavailable" }, { status: response.status === 404 ? 404 : 502 });
    }
    return new Response(response.body, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return NextResponse.json({ error: "TMDB image unavailable" }, { status: 502 });
  }
}
