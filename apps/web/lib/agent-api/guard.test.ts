import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { agentApiGuard } from "./guard";
import { getAgentApiToken, verifyAgentApiToken } from "./auth";

vi.mock("./auth", () => ({ getAgentApiToken: vi.fn(), verifyAgentApiToken: vi.fn() }));
vi.mock("../workflow-runtime", () => ({
  isMultiUserEnabled: () => process.env.MEDIA_TRACK_MULTI_USER === "1",
  isRemoteRequest: (headers: Headers) => ["cf-ray", "cdn-loop", "cf-connecting-ip"].some((name) => headers.has(name)),
}));

const address = "192.168.9.202:3004";
function request(path: string, options: { method?: string; headers?: Record<string, string> } = {}) {
  return new NextRequest(`http://${address}/api/agent/${path}`, {
    method: options.method ?? "GET",
    headers: { host: address, ...options.headers },
  });
}

describe("Agent LAN binding", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("MEDIA_TRACK_AGENT_LAN_IP", "192.168.9.202");
    vi.stubEnv("MEDIA_TRACK_MULTI_USER", "0");
    vi.mocked(getAgentApiToken).mockResolvedValue(null);
  });

  afterEach(() => vi.unstubAllEnvs());

  it("accepts the configured LAN address without a token for app routes", async () => {
    expect(await agentApiGuard(request("library", { headers: { "x-forwarded-for": "::ffff:192.168.9.25" } }))).toBeNull();
    expect(await agentApiGuard(request("acquire", { method: "POST" }))).toBeNull();
    expect(getAgentApiToken).not.toHaveBeenCalled();
  });

  it("blocks settings, public hosts, forwarded requests and browser origins", async () => {
    for (const req of [
      request("config"),
      request("library", { headers: { host: "scout.example.test" } }),
      request("library", { headers: { "cf-ray": "edge" } }),
      request("library", { headers: { "x-forwarded-for": "203.0.113.10" } }),
      request("library", { headers: { "x-forwarded-host": "scout.example.test" } }),
      request("patrol", { method: "POST", headers: { origin: "https://other.example.test" } }),
    ]) expect((await agentApiGuard(req))?.status).toBe(404);
  });

  it("preserves existing remote bearer authentication and rejects an invalid supplied token", async () => {
    vi.mocked(getAgentApiToken).mockResolvedValue("token");
    vi.mocked(verifyAgentApiToken).mockImplementation(async (header) => header === "Bearer token");
    expect(await agentApiGuard(request("library", { headers: { "cf-ray": "edge", authorization: "Bearer token" } }))).toBeNull();
    expect((await agentApiGuard(request("library", { headers: { authorization: "Bearer wrong" } })))?.status).toBe(401);
  });

  it("requires an explicit private IP and single-user mode", async () => {
    for (const configured of ["", "203.0.113.9", "0.0.0.0"]) {
      vi.stubEnv("MEDIA_TRACK_AGENT_LAN_IP", configured);
      expect((await agentApiGuard(request("library")))?.status).toBe(404);
    }
    vi.stubEnv("MEDIA_TRACK_AGENT_LAN_IP", "192.168.9.202");
    vi.stubEnv("MEDIA_TRACK_MULTI_USER", "1");
    expect((await agentApiGuard(request("library")))?.status).toBe(404);
  });
});
