import { fetch as http } from "undici";
import { z } from "zod";
import { fetchTmdbList, tmdbMediaIdentity, mediaIdentityKey } from "@media-track/workflow";

const ratings = new Map<string, { until: number; score: string | null }>();

// Serve cached ratings only. A cold miss warms the next visit without delaying the deck.
export function tomatoScore(id: string | null | undefined, key: string | undefined) {
  if (!key || !id || !/^tt\d+$/.test(id)) return null;
  const cached = ratings.get(id);
  if (cached && cached.until > Date.now()) return cached.score;
  if (ratings.size >= 512) ratings.delete(ratings.keys().next().value!);
  const entry = { until: Date.now() + 300_000, score: null as string | null };
  ratings.set(id, entry);
  const query = new URLSearchParams({ i: id, apikey: key });
  void http("https://www.omdbapi.com/?" + query, { signal: AbortSignal.timeout(2500), redirect: "error" })
    .then(async res => {
      if (!res.ok) { await res.body?.cancel(); return; }
      const data = z.object({ Ratings: z.array(z.object({ Source: z.string(), Value: z.string() })) }).parse(await res.json());
      const score = data.Ratings.find(row => row.Source === "Rotten Tomatoes")?.Value;
      if (score && /^(100|\d{1,2})%$/.test(score)) {
        entry.score = score;
        entry.until = Date.now() + 86_400_000;
      }
    }).catch(() => {});
  return null;
}

const fields = z.object({
  id: z.number().int(), title: z.string().nullish(), name: z.string().nullish(),
  original_title: z.string().nullish(), original_name: z.string().nullish(),
  overview: z.string().nullish(), poster_path: z.string().nullish(),
  first_air_date: z.string().nullish(), release_date: z.string().nullish(),
  vote_average: z.number().nullish(),
});
const details = z.object({
  runtime: z.number().nullish(), number_of_seasons: z.number().nullish(),
  seasons: z.array(z.object({ season_number: z.number() })).optional(),
  genres: z.array(z.object({ name: z.string() })).optional(),
  imdb_id: z.string().nullish(), external_ids: z.object({ imdb_id: z.string().nullish() }).nullish(),
});

export async function discoverTmdb(category: "movie" | "tv", page: number,
  accesses: Parameters<typeof fetchTmdbList>[0], excluded: Set<string>, key?: string) {
  // A TMDB page contains 20 entries. Bound detail fan-out to five per request.
  const upstream = Math.ceil(page / 4);
  const offset = ((page - 1) % 4) * 5;
  const listing = z.object({ results: z.array(fields), total_pages: z.number() }).parse(
    await fetchTmdbList(accesses, "discover/" + category, {
      language: "zh-CN", page: String(upstream), sort_by: "popularity.desc",
      include_adult: "false", "vote_average.gte": "6", "vote_count.gte": "50",
    }));
  const signal = AbortSignal.timeout(3500);
  const bounded = accesses.map(access => ({
    ...access, fetchImpl: ((url, init) => (access.fetchImpl ?? fetch)(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal })) as typeof fetch,
  }));
  const candidates = listing.results.slice(offset, offset + 5).filter(row => {
    const identity = mediaIdentityKey(tmdbMediaIdentity(row.id, category));
    if (excluded.has(identity)) return false;
    excluded.add(identity);
    return true;
  });
  const items = await Promise.all(candidates.map(async row => {
    let extra: z.infer<typeof details> = {};
    try {
      extra = details.parse(await fetchTmdbList(bounded, category + "/" + row.id, {
        language: "zh-CN", append_to_response: "external_ids",
      }));
    } catch { /* Keep the listing when detail metadata is unavailable. */ }
    const releaseDate = row.release_date || row.first_air_date || null;
    const imdbId = extra.imdb_id ?? extra.external_ids?.imdb_id ?? null;
    const seasonCount = extra.number_of_seasons ?? null;
    return {
      tmdbId: row.id, mediaType: category, title: row.title || row.name,
      originalTitle: row.original_title || row.original_name, posterPath: row.poster_path,
      releaseDate, year: releaseDate ? Number(releaseDate.slice(0, 4)) : null,
      reserve: !!releaseDate && releaseDate > new Date().toISOString().slice(0, 10),
      genres: extra.genres?.map(g => g.name) ?? [], runtime: extra.runtime ?? null, seasonCount,
      seasonNumbers: extra.seasons?.map(s => s.season_number).filter(n => n > 0) ??
        Array.from({ length: seasonCount ?? 0 }, (_, i) => i + 1),
      overview: row.overview, tmdbScore: row.vote_average, imdbId, rottenTomatoes: tomatoScore(imdbId, key),
    };
  }));
  return { items, hasMore: offset + 5 < listing.results.length || upstream < Math.min(500, listing.total_pages) };
}
