import type { AniListClient } from "./client";
import { getAniListClient } from "./server-client";
import { isAniListSeriesFormat, type AniListMetadata } from "./mapper";
import { lookupAniListOriginalNames } from "./name-lookup";

export type AniListSearchCandidate = AniListMetadata & { seasonIds?: number[]; seasonCount?: number };

export type AniListSearchView = {
  query: string;
  state: "empty" | "ready" | "provider_error";
  candidates: AniListSearchCandidate[];
  resolvedQueries?: string[];
  nameLookupUnavailable?: boolean;
};

export async function getAniListSearchView(query: string, selectedId?: string, client?: Pick<AniListClient, "details" | "search">,
  lookupNames: (query: string) => Promise<string[]> = lookupAniListOriginalNames): Promise<AniListSearchView> {
  const normalized = query.trim().replace(/\s+/g, " ").slice(0, 200);
  if (!normalized && !selectedId) return { query: normalized, state: "empty", candidates: [] };
  try {
    const provider = client ?? await getAniListClient();
    if (selectedId) {
      const id = /^[1-9]\d*$/.test(selectedId) ? Number(selectedId) : NaN;
      if (!Number.isSafeInteger(id) || id > 2_147_483_647) throw new Error("AniList ID 无效");
      const media = await provider.details(id);
      return { query: normalized, state: "ready", candidates: media ? [media] : [] };
    }
    const candidates = await provider.search(normalized);
    // Han-only inputs include Chinese names and some Japanese titles. Kana and
    // Latin inputs already work natively; never translate or rewrite those.
    if (!/\p{Script=Han}/u.test(normalized) || /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(normalized)) {
      return { query: normalized, state: "ready", candidates: foldAniListSearchResults(candidates) };
    }
    try {
      // A localized alias often exists only on season 1. Its native title is
      // already authoritative: search that title just as a Japanese user would.
      // TMDB is only needed when AniList found no localized match at all.
      const resolved = candidates.length ? candidates.map((media) => media.originalTitle) : await lookupNames(normalized);
      const names = [...new Set(resolved.map((name) => name.trim().slice(0, 200)))]
        .filter((name) => name && name !== normalized).slice(0, 3);
      const results = await Promise.allSettled(names.map((name) => provider.search(name)));
      const found = new Map(candidates.map((media) => [media.anilistId, media]));
      const matchedNames: string[] = [];
      results.forEach((result, index) => {
        if (result.status !== "fulfilled") return;
        const name = names[index]!;
        // For a TMDB-derived name, confirm at least one exact title/alias first.
        // Once anchored, preserve the native query's whole result set, including
        // sequels and specials whose titles intentionally differ from season 1.
        const anchored = candidates.some((media) => nameKey(media.originalTitle) === nameKey(name)) ||
          result.value.some((media) => [media.title, media.originalTitle, ...media.aliases].some((title) => nameKey(title) === nameKey(name)));
        if (!anchored || !result.value.length) return;
        for (const media of result.value) found.set(media.anilistId, media);
        matchedNames.push(name);
      });
      return { query: normalized, state: "ready", candidates: foldAniListSearchResults([...found.values()]), resolvedQueries: matchedNames,
        ...(results.some((result) => result.status === "rejected") ? { nameLookupUnavailable: true } : {}) };
    } catch {
      // The original AniList search succeeded. A secondary provider failure
      // must not be presented as an AniList outage.
      return { query: normalized, state: "ready", candidates: foldAniListSearchResults(candidates), nameLookupUnavailable: true };
    }
  } catch {
    return { query: normalized, state: "provider_error", candidates: [] };
  }
}

/** Collapse verified linear edges using only metadata already carried by the search results. */
function foldAniListSearchResults(candidates: AniListMetadata[]): AniListSearchCandidate[] {
  const byId = new Map(candidates.map((media) => [media.anilistId, media]));
  const predecessors = new Map<number, Set<number>>();
  const successors = new Map<number, Set<number>>();
  for (const media of candidates) {
    if (!isAniListSeriesFormat(media.format)) continue;
    for (const { id, type } of media.relations ?? []) {
      const related = byId.get(id);
      if (id === media.anilistId || (related && !isAniListSeriesFormat(related.format))) continue;
      const [previous, next] = type === "PREQUEL" ? [id, media.anilistId] : [media.anilistId, id];
      const before = predecessors.get(next) ?? new Set<number>();
      const after = successors.get(previous) ?? new Set<number>();
      before.add(previous);
      after.add(next);
      predecessors.set(next, before);
      successors.set(previous, after);
    }
  }
  const previousById = new Map<number, number>();
  const nextById = new Map<number, number>();
  for (const [previous, options] of successors) {
    if (options.size !== 1) continue;
    for (const next of options) {
      if (predecessors.get(next)?.size !== 1) continue;
      previousById.set(next, previous);
      nextById.set(previous, next);
    }
  }

  const seen = new Set<number>();
  return candidates.flatMap((media) => {
    if (seen.has(media.anilistId)) return [];
    const seasonIds = [media.anilistId];
    seen.add(media.anilistId);
    for (let id = previousById.get(media.anilistId); id !== undefined && !seen.has(id); id = previousById.get(id)) {
      seasonIds.unshift(id);
      seen.add(id);
    }
    for (let id = nextById.get(media.anilistId); id !== undefined && !seen.has(id); id = nextById.get(id)) {
      seasonIds.push(id);
      seen.add(id);
    }
    if (seasonIds.length === 1) return [media];
    const matching = seasonIds.flatMap((id) => byId.get(id) ?? []);
    if (previousById.has(seasonIds[0]!)) {
      matching.sort((a, b) => (a.year ?? Infinity) - (b.year ?? Infinity) || a.anilistId - b.anilistId);
    }
    return [{ ...matching[0]!, seasonIds, seasonCount: seasonIds.length }];
  });
}

function nameKey(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]/gu, "");
}
