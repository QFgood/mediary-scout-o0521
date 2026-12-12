import { expect, it } from "vitest";
import { probeServices } from "./service-health";

const settings = { omdb: "omdb-secret", pansou: "https://pan.test/", subtitle: "sub-secret", agent: { baseURL: "https://model.test/v1/", apiKey: "key-secret" } };

it("probes all four independently and falls back only for unsupported models", async () => {
  const calls: string[] = [];
  const result = await probeServices(settings, async (key, url, init) => {
    calls.push(key);
    if (key === "agent") {
      expect(init.headers).toEqual({ Authorization: "Bearer key-secret" });
      return new Response(null, { status: url.endsWith("/models") ? 404 : 200 });
    }
    if (key === "omdb") return Response.json({ Response: "True" });
    if (key === "pansou") return new Response(null, { status: 405 });
    return Response.json({ status: 0, user: { quota: 10 } });
  });
  expect(calls).toEqual(["pansou", "subtitle", "agent", "omdb", "agent"]);
  expect(result.every(item => item.ok && item.configured && !item.error)).toBe(true);
});

it("isolates faults and never echoes secrets", async () => {
  const result = await probeServices(settings, async key => {
    if (key === "pansou") throw new Error("key-secret");
    return new Response("sub-secret", { status: key === "subtitle" ? 502 : 401 });
  });
  expect(result.map(item => item.error)).toEqual(["连接失败", "HTTP 502", "HTTP 401", "HTTP 401"]);
  expect(JSON.stringify(result)).not.toContain("secret");
});

it("does not probe missing configuration", async () => {
  let calls = 0;
  const result = await probeServices({ pansou: null, subtitle: undefined, agent: {} }, async () => {
    calls++;
    return new Response();
  });
  expect(calls).toBe(0);
  expect(result.at(-1)).toEqual({ key: "omdb", service: "OMDb API", configured: false, ok: false, error: null });
  expect(result.every(item => !item.configured && !item.ok)).toBe(true);
});

it("times out stalled agent and OMDb requests while rejecting malformed subtitle responses", async () => {
  const result = await probeServices(settings, async (key, _, init) => {
    if (key === "agent" || key === "omdb") return new Promise<Response>((_, reject) => {
      init.signal!.addEventListener("abort", () => reject(new Error("key-secret")));
    });
    return new Response("<html>");
  });
  expect(result.map(item => item.error)).toEqual([null, "字幕服务响应无效", "连接超时", "连接超时"]);
}, 8000);

it.each([["Invalid API key!", "OMDb 密钥无效"], ["Request limit reached!", "OMDb 配额已用尽"]])("sanitizes OMDb %s", async (error, reason) => {
  const services = await probeServices({ pansou: null, subtitle: undefined, agent: {}, omdb: "secret" }, async (_, url) => {
    expect(new URL(url).searchParams.get("i")).toBe("tt0111161");
    return Response.json({ Response: "False", Error: error + " secret" });
  });
  expect(services.at(-1)).toMatchObject({ ok: false, configured: true, error: reason });
});
