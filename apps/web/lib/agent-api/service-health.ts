type Key = "pansou" | "subtitle" | "agent";
type Transport = (key: Key, url: string, init: RequestInit) => Promise<Response>;
interface Settings {
  pansou: string | null;
  subtitle: string | undefined;
  agent: { baseURL?: string; apiKey?: string };
}

export function probeServices(settings: Settings, request: Transport) {
  const pansou = settings.pansou?.trim();
  const token = settings.subtitle?.trim();
  const base = settings.agent.baseURL?.trim();
  const apiKey = settings.agent.apiKey?.trim();

  async function check(key: Key, service: string, configured: boolean, probe: (signal: AbortSignal) => Promise<string | null>) {
    const status = { key, service, configured, ok: false, error: null as string | null };
    if (!configured) return status;
    const signal = AbortSignal.timeout(5000);
    try {
      status.error = await probe(signal);
      status.ok = status.error === null;
    } catch {
      // Never forward exception messages, URLs or response bodies.
      status.error = signal.aborted ? "连接超时" : "连接失败";
    }
    return status;
  }

  return Promise.all([
    check("pansou", "PanSou", !!pansou, async signal => {
      const res = await request("pansou", pansou!.replace(/\/+$/, "") + "/api/search", {
        method: "HEAD", signal, redirect: "manual",
      });
      return res.status >= 500 ? "HTTP " + res.status : null;
    }),
    check("subtitle", "字幕 API", !!token, async signal => {
      const res = await request("subtitle", "https://api.assrt.net/v1/user/quota?token=" + encodeURIComponent(token!), {
        signal, redirect: "error",
      });
      if (!res.ok) {
        await res.body?.cancel();
        return "HTTP " + res.status;
      }
      const data = await res.json().catch(() => null);
      if (signal.aborted) return "连接超时";
      return data?.status === 0 && data.user?.quota != null ? null : "字幕服务响应无效";
    }),
    check("agent", "Agent API", !!base && !!apiKey, async signal => {
      const getStatus = async (url: string) => {
        const res = await request("agent", url, {
          headers: { Authorization: "Bearer " + apiKey }, signal, redirect: "error",
        });
        await res.body?.cancel();
        return res.status;
      };
      let code = await getStatus(base!.replace(/\/+$/, "") + "/models");
      if (code === 404 || code === 405) code = await getStatus(base!);
      return code >= 200 && code < 300 ? null : "HTTP " + code;
    }),
  ]);
}
