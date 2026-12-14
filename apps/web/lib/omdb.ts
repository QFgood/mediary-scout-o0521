export const OMDB_SETTING = "omdbApiKey";

export function normalizeOmdbKey(input: string | null | undefined): string {
  const value = input?.trim() ?? "";
  if (!/^https?:/i.test(value)) return value;
  try {
    return new URL(value).searchParams.get("apikey")?.trim() ?? "";
  } catch { return ""; }
}

export async function resolveOmdbKey(settings: { getSetting(key: string): Promise<string | null> }) {
  return normalizeOmdbKey(await settings.getSetting(OMDB_SETTING)) || normalizeOmdbKey(process.env.OMDB_API_KEY) || undefined;
}

export function refreshDiscovery(accountId: string) {
  void import("./agent-api/discover-cache").then(m => m.preheat(accountId, true))
    .catch(() => console.warn("Discovery refresh unavailable"));
}
