export const OMDB_SETTING = "omdbApiKey";

export async function resolveOmdbKey(settings: { getSetting(key: string): Promise<string | null> }) {
  return (await settings.getSetting(OMDB_SETTING))?.trim() || process.env.OMDB_API_KEY?.trim() || undefined;
}

export function refreshDiscovery(accountId: string) {
  void import("./agent-api/discover-cache").then(m => m.preheat(accountId, true))
    .catch(() => console.warn("Discovery refresh unavailable"));
}
