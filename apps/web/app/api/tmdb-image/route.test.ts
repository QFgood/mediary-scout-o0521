import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agentApiGuard } from "../../../lib/agent-api/guard";
import { getServiceProxyFetch } from "../../../lib/service-proxy";
import { getAccountScopedSettings } from "../../../lib/workflow-runtime";
import { GET } from "./route";

vi.mock("next/server", async (load) => ({
  ...await load<typeof import("next/server")>(),
  connection: vi.fn(),
}));
vi.mock("../../../lib/agent-api/guard", () => ({ agentApiGuard: vi.fn() }));
vi.mock("../../../lib/agent-api/owner", () => ({ getOwnerAccountId: vi.fn() }));
vi.mock("../../../lib/service-proxy", () => ({ getServiceProxyFetch: vi.fn() }));
vi.mock("../../../lib/workflow-runtime", () => ({ getAccountScopedSettings: vi.fn() }));

const request = (path: string, size = "w342") =>
  new NextRequest("http://scout.local/api/tmdb-image?" + new URLSearchParams({ path, size }));
const fetchImage = vi.fn<typeof fetch>();

describe("TMDB image proxy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(agentApiGuard).mockResolvedValue({ accountId: "account" });
    vi.mocked(getServiceProxyFetch).mockResolvedValue(fetchImage);
  });

  it.each(["https://other.test/a.jpg", "//other.test/a.jpg", "/../a.jpg", "a.svg", "a.jpg\n", "a.jpg?x=1"])(
    "rejects unsafe image path %j before any outbound request", async (path) => {
      expect((await GET(request(path))).status).toBe(400);
      expect(fetchImage).not.toHaveBeenCalled();
    },
  );

  it("validates size and requires scoped access", async () => {
    expect((await GET(request("/abc.jpg", "../w342"))).status).toBe(400);
    vi.mocked(agentApiGuard).mockResolvedValue(NextResponse.json({}, { status: 401 }));
    expect((await GET(request("/abc.jpg"))).status).toBe(401);
    expect(fetchImage).not.toHaveBeenCalled();
  });

  it("streams an image from the fixed CDN using the configured TMDB transport", async () => {
    fetchImage.mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), {
      headers: { "Content-Type": "image/jpeg" },
    }));
    const response = await GET(request("abc.jpg", "w500"));
    expect(getAccountScopedSettings).toHaveBeenCalledWith("account");
    expect(getServiceProxyFetch).toHaveBeenCalledWith(undefined, "tmdb");
    expect(fetchImage).toHaveBeenCalledWith(
      "https://image.tmdb.org/t/p/w500/abc.jpg", expect.objectContaining({ redirect: "error" }),
    );
    expect(response.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(response.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("rejects non-image responses", async () => {
    fetchImage.mockResolvedValue(new Response("<html>", { headers: { "Content-Type": "text/html" } }));
    expect((await GET(request("/abc.jpg"))).status).toBe(502);
  });
});
