import { fetchTmdbList } from "@media-track/workflow";
import { AniListClient } from "./anilist/client";
import { resolveAniListApiUrl } from "./anilist/config";
import { getServiceProxyFetch } from "./service-proxy";
import { getAccountScopedSettings, getTmdbAccesses } from "./workflow-runtime";

export interface MetadataHealth { service: "TMDB" | "AniList"; ok: boolean; latencyMs: number; error: string | null; }
const cache = new Map<string, { at: number; result: Promise<MetadataHealth[]> }>();
export function getMetadataHealth(accountId: string, refresh = false): Promise<MetadataHealth[]> {
  const current = cache.get(accountId);
  if (!refresh && current && Date.now() - current.at < 60_000) return current.result;
  const result = probe(accountId);
  while (cache.size >= 64) cache.delete(cache.keys().next().value!);
  cache.set(accountId, { at: Date.now(), result });
  return result;
}
const deadlineMs = 5000;

// One budget per service, including settings, fallback endpoints and body reads.
// Race the timer too: not every adapter observes an aborted signal immediately.
async function check(service: MetadataHealth["service"], call: (signal: AbortSignal) => Promise<void>): Promise<MetadataHealth> {
  const started = Date.now();
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(signal.reason);
    }, deadlineMs);
  });
  try {
    await Promise.race([call(signal), deadline]);
    return { service, ok: true, latencyMs: Date.now() - started, error: null };
  } catch (cause) {
    // TMDB wraps the last HTTP error. Never expose raw upstream URLs or keys.
    const message = cause instanceof Error ? cause.message : "";
    const http = message.match(/\bHTTP [45]\d{2}\b/)?.[0];
    const timedOut = signal.aborted || (cause instanceof Error && cause.name === "TimeoutError") || /TimeoutError|timed out/i.test(message);
    return { service, ok: false, latencyMs: Date.now() - started, error: timedOut ? "连接超时" : http ?? "连接失败" };
  } finally {
    clearTimeout(timer);
  }
}

function boundedFetch(transport: typeof fetch, signal: AbortSignal): typeof fetch {
  return (url, init) => {
    signal.throwIfAborted();
    const combined = init?.signal ? AbortSignal.any([signal, init.signal]) : signal;
    return transport(url, { ...init, signal: combined, cache: "no-store" });
  };
}

async function probe(accountId: string): Promise<MetadataHealth[]> {
  const settings = getAccountScopedSettings(accountId);
  return Promise.all([
    check("TMDB", async signal => {
      const accesses = (await getTmdbAccesses(settings)).map(access => ({
        ...access, fetchImpl: boundedFetch(access.fetchImpl ?? fetch, signal),
      }));
      await fetchTmdbList(accesses, "configuration");
    }),
    check("AniList", async signal => {
      const endpoint = await resolveAniListApiUrl(settings);
      const transport = await getServiceProxyFetch(settings, "anilist");
      await new AniListClient({ endpoint, fetch: boundedFetch(transport ?? fetch, signal), timeoutMs: deadlineMs }).search("__metadata_health__");
    }),
  ]);
}
