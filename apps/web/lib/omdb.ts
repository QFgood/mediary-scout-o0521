export const OMDB_SETTING = "omdbApiKey";

export async function resolveOmdbKey(settings: { getSetting(key: string): Promise<string | null> }) {
  return (await settings.getSetting(OMDB_SETTING))?.trim() || process.env.OMDB_API_KEY?.trim() || undefined;
}
