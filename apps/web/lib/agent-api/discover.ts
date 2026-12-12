import { fetch as http } from "undici";
import { z } from "zod";
import { fetchTmdbList, tmdbMediaIdentity, mediaIdentityKey } from "@media-track/workflow";

import { createHash } from "node:crypto";
import { discoverWindow, rank } from "./discover-ranking";

const ratings = new Map<string, { until: number; score: string | null; pending: Promise<void> }>();
const direct = http as unknown as typeof fetch;

function rating(id: string | null | undefined, key?: string, request = direct) {
  if (!key || !id || !/^tt\d+$/.test(id)) return;
  const cacheKey = createHash("sha256").update(key).digest("hex") + id;
  const cached = ratings.get(cacheKey);
  if (cached && cached.until > Date.now()) return cached;
  if (ratings.size >= 512) ratings.delete(ratings.keys().next().value!);
  const entry = { until: Date.now() + 300_000, score: null as string | null, pending: Promise.resolve() };
  ratings.set(cacheKey, entry);
  const query = new URLSearchParams({ i: id, apikey: key });
  entry.pending = request("https://www.omdbapi.com/?" + query, { signal: AbortSignal.timeout(2500), redirect: "error" })
    .then(async res => {
      if (!res.ok) { await res.body?.cancel(); return; }
      const data = z.object({ Ratings: z.array(z.object({ Source: z.string(), Value: z.string() })) }).parse(await res.json());
      const score = data.Ratings.find(row => row.Source === "Rotten Tomatoes")?.Value;
      if (score && /^(100|\d{1,2})%$/.test(score)) {
        entry.score = score;
        entry.until = Date.now() + 86_400_000;
      }
    }).catch(() => {});
  return entry;
}

export function tomatoScore(id: string | null, key?: string) {
  return rating(id, key)?.score ?? null;
}

const fields = z.object({
  id: z.number().int(), title: z.string().nullish(), name: z.string().nullish(),
  original_title: z.string().nullish(), original_name: z.string().nullish(),
  overview: z.string().nullish(), poster_path: z.string().nullish(),
  first_air_date: z.string().nullish(), release_date: z.string().nullish(),
  vote_average: z.number().nullish(), vote_count: z.number().nullish(), popularity: z.number().nullish(),
});
const details = z.object({
  runtime: z.number().nullish(), number_of_seasons: z.number().nullish(),
  seasons: z.array(z.object({ season_number: z.number() })).optional(),
  genres: z.array(z.object({ name: z.string() })).optional(),
  imdb_id: z.string().nullish(), external_ids: z.object({ imdb_id: z.string().nullish() }).nullish(),
});

export async function discoverTmdb(category: "movie" | "tv", page: number,
  accesses: Parameters<typeof fetchTmdbList>[0], excluded: Set<string>, key?: string,
  warm = false, request = direct, window = discoverWindow()) {
  const field = category === "movie" ? "primary_release_date" : "first_air_date";
  const votes = category === "movie" ? 50 : 30;
  const floor = category === "movie" ? 6 : 6.5;
  const listing = z.object({ results: z.array(fields), total_pages: z.number() }).parse(
    await fetchTmdbList(accesses, "discover/" + category, {
      language: "zh-CN", page: String(page), sort_by: "popularity.desc",
      include_adult: "false", "vote_average.gte": String(floor), "vote_count.gte": String(votes),
      [field + ".gte"]: window.start, [field + ".lte"]: window.today,
    }));
  const candidates = listing.results.filter(row => {
    const date = row.release_date || row.first_air_date;
    if (!date || date < window.start || date > window.today ||
        (row.vote_average ?? 0) < floor || (row.vote_count ?? 0) < votes) return false;
    const identity = mediaIdentityKey(tmdbMediaIdentity(row.id, category));
    if (excluded.has(identity)) return false;
    excluded.add(identity);
    return true;
  });
  const ratingsReady: Promise<void>[] = [];
  const deadline = AbortSignal.timeout(warm ? 30000 : 4000);
  async function enrich(row: z.infer<typeof fields>) {
    const signal = AbortSignal.any([deadline, AbortSignal.timeout(3500)]);
    const bounded = accesses.map(access => ({
      ...access, fetchImpl: ((url, init) => (access.fetchImpl ?? fetch)(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal })) as typeof fetch,
    }));
    let extra: z.infer<typeof details> = {};
    try {
      extra = details.parse(await fetchTmdbList(bounded, category + "/" + row.id, {
        language: "zh-CN", append_to_response: "external_ids",
      }));
    } catch { /* Keep the listing when detail metadata is unavailable. */ }
    const releaseDate = row.release_date || row.first_air_date || null;
    const imdbId = extra.imdb_id ?? extra.external_ids?.imdb_id ?? null;
    const seasonCount = extra.number_of_seasons ?? null;
    const tomato = rating(imdbId, key, request);
    if (warm) await tomato?.pending;
    const item = {
      rank: rank(releaseDate!, window.today, row.vote_average! * 10, row.popularity ?? 0),
      tmdbId: row.id, mediaType: category, title: row.title || row.name,
      originalTitle: row.original_title || row.original_name, posterPath: row.poster_path,
      releaseDate, year: releaseDate ? Number(releaseDate.slice(0, 4)) : null,
      reserve: false,
      genres: extra.genres?.map(g => g.name) ?? [], runtime: extra.runtime ?? null, seasonCount,
      seasonNumbers: extra.seasons?.map(s => s.season_number).filter(n => n > 0) ??
        Array.from({ length: seasonCount ?? 0 }, (_, i) => i + 1),
      overview: row.overview, tmdbScore: row.vote_average, imdbId, rottenTomatoes: tomato?.score ?? null,
    };
    if (tomato && !warm) ratingsReady.push(tomato.pending.then(() => { item.rottenTomatoes = tomato.score; }));
    return item;
  }
  const items = [];
  for (let i = 0; i < candidates.length; i += 5) {
    items.push(...await Promise.all(candidates.slice(i, i + 5).map(enrich)));
  }
  return { ready: Promise.all(ratingsReady), items: items.sort((a, b) => b.rank - a.rank), hasMore: page < Math.min(500, listing.total_pages) };
}
