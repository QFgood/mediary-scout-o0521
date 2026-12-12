import { discoverWindow } from "../agent-api/discover-ranking";
import { z } from "zod";
import { AniListCache } from "./cache";
import { aniListReleaseDate, anilistMediaSchema, isAniListSeriesFormat, mapAniListMedia, type AniListMetadata } from "./mapper";
import { DEFAULT_ANILIST_API_URL, normalizeAniListApiUrl } from "./config";

const discoveryMedia = anilistMediaSchema.extend({
  averageScore: z.number().nullish(), genres: z.array(z.string()).nullish(),
});
const MINUTE = 60_000;
const FIELDS = `id type isAdult countryOfOrigin title { native romaji english } synonyms
  description coverImage { large } startDate { year month day } seasonYear season episodes format status popularity
  nextAiringEpisode { episode airingAt }`;
const envelope = z.object({ data: z.unknown().optional(), errors: z.array(z.unknown()).optional() });
export interface AniListSeriesChain {
  rootAnilistId: number;
  rootTitle: string;
  rootYear: number | null;
  seasons: Array<AniListMetadata & { seasonNumber: number }>;
}

export type AnimeFeed = "season" | "trending" | "upcoming";

export function currentAnimeSeason(now: Date): { season: string; seasonYear: number } {
  return { season: ["WINTER", "SPRING", "SUMMER", "FALL"][Math.floor(now.getUTCMonth() / 3)]!, seasonYear: now.getUTCFullYear() };
}

export class AniListClient {
  private readonly cache: AniListCache;
  private retryAfter = 0;
  private readonly endpoint: string;

  constructor(private readonly options: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number; endpoint?: string } = {}) {
    this.cache = new AniListCache(options.now);
    this.endpoint = normalizeAniListApiUrl(options.endpoint ?? DEFAULT_ANILIST_API_URL);
  }

  private async request(query: string, variables: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const now = this.options.now ?? Date.now;
    if (now() < this.retryAfter) throw new Error("AniList 请求频率受限，请稍后重试。");
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 8_000);
    const response = await (this.options.fetch ?? fetch)(this.endpoint, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables }), signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      cache: "no-store",
    });
    if (response.status === 429) {
      const seconds = Number(response.headers.get("retry-after"));
      this.retryAfter = now() + (Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, 300) : 60) * 1_000;
    }
    if (!response.ok) throw new Error(`AniList HTTP ${response.status}`);
    const parsed = envelope.parse(await response.json());
    if (parsed.errors?.length || !parsed.data) throw new Error("AniList 返回了不完整的元数据，请稍后重试。");
    return parsed.data;
  }

  private async list(query: string, variables: Record<string, unknown>): Promise<AniListMetadata[]> {
    const data = z.object({ Page: z.object({ media: z.array(z.unknown()) }) }).parse(await this.request(query, variables));
    return data.Page.media.map(mapAniListMedia).filter((media): media is AniListMetadata => media !== null);
  }

  async discover(page: number, window = discoverWindow()) {
    const yesterday = new Date(Date.parse(window.today) - 86_400_000);
    const from = Number(yesterday.toISOString().slice(0, 10).replaceAll("-", ""));
    // AniList has no OR for fuzzy dates. Supplement dated premieres with
    // season-only announcements in the same request, without inventing a date.
    const seasonStart = new Date(window.today + "T00:00:00Z");
    seasonStart.setUTCMonth(seasonStart.getUTCMonth() + (page - 1) * 3, 1);
    const season = currentAnimeSeason(seasonStart);
    const data = z.object({
      Page: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }), media: z.array(z.unknown()) }),
      announcements: z.object({ media: z.array(z.unknown()) }).optional(),
    }).parse(await this.request(
      `query ($page: Int!, $from: FuzzyDateInt!, $season: MediaSeason!, $seasonYear: Int!) {
        Page(page: $page, perPage: 20) {
          pageInfo { hasNextPage }
          media(type: ANIME, isAdult: false, countryOfOrigin: "JP", status: NOT_YET_RELEASED,
                startDate_greater: $from, sort: [START_DATE, POPULARITY_DESC]) {
            ${FIELDS} averageScore genres
          }
        }
        announcements: Page(page: 1, perPage: 20) {
          media(type: ANIME, isAdult: false, countryOfOrigin: "JP", status: NOT_YET_RELEASED,
                seasonYear: $seasonYear, season: $season, sort: [START_DATE]) {
            ${FIELDS} averageScore genres
          }
        }
      }`, { page, from, ...season },
    ));
    const seen = new Set<number>();
    const items = [...data.Page.media, ...(data.announcements?.media ?? [])].flatMap((raw, index) => {
      const media = mapAniListMedia(raw);
      if (!media || media.status !== "NOT_YET_RELEASED" || seen.has(media.anilistId)) return [];
      const info = discoveryMedia.parse(raw);
      const releaseDate = aniListReleaseDate(info.startDate);
      if (index >= data.Page.media.length && releaseDate) return [];
      const year = media.year;
      if (!year || year < 1000 || year > 9999) return [];
      const quarter = ["WINTER", "SPRING", "SUMMER", "FALL"].indexOf(info.season ?? "");
      const month = info.startDate?.month;
      // Use the last possible day only for ordering and expiry of partial dates.
      const latestMonth = month && month >= 1 && month <= 12 ? month : (quarter < 0 ? 12 : (quarter + 1) * 3);
      const sortDate = releaseDate ?? new Date(Date.UTC(year, latestMonth, 0)).toISOString().slice(0, 10);
      if (sortDate < window.today) return [];
      seen.add(media.anilistId);
      const chinese = media.aliases.find(alias => /\p{Script=Han}/u.test(alias) && !/[ぁ-ヿ]/.test(alias));
      return [{
        // The shared snapshot sorts descending. Popularity only breaks same-day ties.
        rank: -Date.parse(sortDate) + Math.log1p(info.popularity ?? 0),
        releaseDate, season: info.season,
        title: chinese ?? media.title, originalTitle: info.title.native ?? media.originalTitle,
        englishTitle: info.title.english, year: media.year, broadcastSeason: media.broadcastSeason,
        anilistId: media.anilistId, mediaType: media.mediaType, format: media.format,
        episodeCount: media.episodeCount, posterUrl: media.posterUrl, overview: media.overview,
        genres: info.genres ?? [], anilistScore: info.averageScore ?? null, rottenTomatoes: null,
        reserve: true,
      }];
    });
    return { items: items.sort((a, b) => b.rank - a.rank), hasMore: data.Page.pageInfo.hasNextPage };
  }

  async search(query: string): Promise<AniListMetadata[]> {
    const search = query.trim().replace(/\s+/g, " ").slice(0, 200);
    if (!search) return [];
    return this.cache.load(`search:${search}`, 15 * MINUTE, () => this.list(
      `query ($search: String!) { Page(page: 1, perPage: 30) { media(search: $search, type: ANIME, isAdult: false, countryOfOrigin: "JP", sort: SEARCH_MATCH) { ${FIELDS} relations { edges { relationType node { id format startDate { year } seasonYear title { native romaji english } } } } } } }`,
      { search },
    ));
  }

  async details(id: number, options?: { refresh?: boolean; signal?: AbortSignal }): Promise<AniListMetadata | null> {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error("AniList ID 无效。");
    return this.cache.load(`details:${id}`, 60 * MINUTE, async () => {
      const data = z.object({ Media: z.unknown().nullable() }).parse(await this.request(
        `query ($id: Int!) { Media(id: $id, type: ANIME, isAdult: false) { ${FIELDS} relations { edges { relationType node { id format status episodes title { native romaji english } startDate { year } seasonYear } } } airingSchedule(perPage: 50) { nodes { episode airingAt } } upcomingSchedule: airingSchedule(notYetAired: true, perPage: 12) { nodes { episode airingAt } } } }`, { id }, options?.signal,
      ));
      if (data.Media === null) return null;
      const media = mapAniListMedia(data.Media);
      if (!media || media.anilistId !== id) throw new Error("AniList 作品元数据无效或不受支持。");
      return media;
    }, 0, options?.refresh);
  }

  async resolveAniListSeriesChain(id: number): Promise<AniListSeriesChain | null> {
    return this.cache.load(`series:${id}`, 60 * MINUTE, async () => {
      const seed = await this.details(id);
      if (!seed) return null;
      const chain = [seed];
      if (isAniListSeriesFormat(seed.format)) {
        const visited = new Set([id]);
        let remaining = 10;
        let cyclic = false;
        for (const direction of ["PREQUEL", "SEQUEL"] as const) {
          let current = seed;
          while (remaining > 0) {
            const links = current.relations?.filter((edge) => edge.type === direction) ?? [];
            // An ambiguous fork has no verified linear continuation.
            if (new Set(links.map(({ id }) => id)).size > 1) break;
            const next = links.find((edge) => !visited.has(edge.id));
            if (!next) {
              const adjacent = direction === "SEQUEL" ? chain[chain.indexOf(current) + 1] : undefined;
              cyclic ||= links.some((edge) => edge.id !== adjacent?.anilistId && visited.has(edge.id));
              break;
            }
            remaining--;
            visited.add(next.id);
            const media = await this.details(next.id);
            if (!media || !isAniListSeriesFormat(media.format)) break;
            const reverse = direction === "PREQUEL" ? "SEQUEL" : "PREQUEL";
            const reverseLinks = media.relations?.filter((edge) => edge.type === reverse) ?? [];
            if (reverseLinks.length > 0 && reverseLinks.some((edge) => edge.id !== current.anilistId)) break;
            if (direction === "PREQUEL") chain.unshift(media);
            else chain.push(media);
            current = media;
          }
        }
        if (remaining === 0) {
          const boundary = [
            ...(chain[0]!.relations?.filter((edge) => edge.type === "PREQUEL") ?? []),
            ...(chain.at(-1)?.relations?.filter((edge) => edge.type === "SEQUEL") ?? []),
          ];
          if (boundary.some((edge) => !visited.has(edge.id))) {
            throw new Error("AniList 主线季链超过可安全解析的范围。");
          }
          cyclic ||= boundary.some((edge) => chain.some((item) => item.anilistId === edge.id));
        }
        if (cyclic) chain.sort((a, b) => (a.year ?? Infinity) - (b.year ?? Infinity) || a.anilistId - b.anilistId);
      }
      const root = chain[0]!;
      return { rootAnilistId: root.anilistId, rootTitle: root.title, rootYear: root.year,
        seasons: chain.map((season, index) => ({ ...season, seasonNumber: index + 1 })) };
    });
  }

  async trending(feed: AnimeFeed): Promise<AniListMetadata[]> {
    const current = currentAnimeSeason(new Date((this.options.now ?? Date.now)()));
    const variables = feed === "season" ? current : {};
    const declaration = feed === "season" ? "($season: MediaSeason!, $seasonYear: Int!)" : "";
    const filter = feed === "season" ? "season: $season, seasonYear: $seasonYear," : feed === "upcoming" ? "status: NOT_YET_RELEASED," : "";
    return this.cache.load(`feed:${feed}:${current.seasonYear}:${current.season}`, 12 * 60 * MINUTE,
      async () => {
        const media = await this.list(`query ${declaration} { Page(page: 1, perPage: 12) { media(type: ANIME, isAdult: false, countryOfOrigin: "JP", ${filter} sort: TRENDING_DESC) { ${FIELDS} } } }`, variables);
        if (!media.length) throw new Error("AniList 榜单暂时为空。");
        return media;
      }, 7 * 24 * 60 * MINUTE);
  }
}

export const anilistClient = new AniListClient();
