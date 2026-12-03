import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ACCOUNT_ID } from "@media-track/workflow";
import { resolveSessionAccountId } from "../workflow-runtime";
import { getAgentApiToken } from "./auth";
import { agentApiGuard } from "./guard";

vi.mock("../workflow-runtime", async (load) => ({
  ...await load<typeof import("../workflow-runtime")>(),
  resolveSessionAccountId: vi.fn(),
}));
vi.mock("./auth", async (load) => ({
  ...await load<typeof import("./auth")>(),
  getAgentApiToken: vi.fn(),
}));

const request = (headers: HeadersInit = {}, method = "GET") =>
  new NextRequest("http://scout.local/api/agent/library", { headers, method });

describe("agent API authentication", () => {
  beforeEach(() => {
    vi.stubEnv("MEDIA_TRACK_MULTI_USER", "");
    vi.stubEnv("MEDIA_TRACK_AGENT_TOKEN", "agent-test-token");
    vi.mocked(getAgentApiToken).mockResolvedValue("agent-test-token");
    vi.mocked(resolveSessionAccountId).mockResolvedValue(null);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("accepts direct single-user requests even with no token configured", async () => {
    vi.mocked(getAgentApiToken).mockResolvedValue(null);
    expect(await agentApiGuard(request())).toEqual({ accountId: DEFAULT_ACCOUNT_ID });
  });

  it.each(["cf-ray", "cdn-loop", "cf-connecting-ip"])("checks remote auth when %s is present", async (header) => {
    const denied = await agentApiGuard(request({ [header]: "" }));
    expect((denied as NextResponse).status).toBe(401);
    expect((denied as NextResponse).headers.get("WWW-Authenticate")).toBe("Bearer");
    expect(await agentApiGuard(request({ [header]: "tunnel", authorization: "Bearer agent-test-token" })))
      .toEqual({ accountId: null });
    expect((await agentApiGuard(request({ [header]: "tunnel", authorization: "Bearer wrong" })) as NextResponse).status)
      .toBe(401);
  });

  it("accepts validated cookies with their own account and rejects anonymous multi-user access", async () => {
    vi.stubEnv("MEDIA_TRACK_MULTI_USER", "1");
    expect((await agentApiGuard(request()) as NextResponse).status).toBe(401);
    const session = request({ cookie: "mt_session=signed" });
    expect((await agentApiGuard(session) as NextResponse).status).toBe(401);
    vi.mocked(resolveSessionAccountId).mockResolvedValue("acct_member");
    expect(await agentApiGuard(session)).toEqual({ accountId: "acct_member" });
    expect(resolveSessionAccountId).toHaveBeenCalledWith("signed");
  });

  it("only accepts the default user's session for single-user tunnel access", async () => {
    const remote = request({ "cf-ray": "tunnel", cookie: "mt_session=signed" });
    vi.mocked(resolveSessionAccountId).mockResolvedValue("acct_member");
    expect((await agentApiGuard(remote) as NextResponse).status).toBe(401);
    vi.mocked(resolveSessionAccountId).mockResolvedValue(DEFAULT_ACCOUNT_ID);
    expect(await agentApiGuard(remote)).toEqual({ accountId: DEFAULT_ACCOUNT_ID });
  });

  it("rejects cross-site browser writes without an explicit valid token", async () => {
    const denied = await agentApiGuard(request({ "sec-fetch-site": "cross-site" }, "POST"));
    expect((denied as NextResponse).status).toBe(403);
  });
});
