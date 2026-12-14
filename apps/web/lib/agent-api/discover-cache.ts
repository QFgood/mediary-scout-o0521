import { isAniListRateLimit, isAniListTimeout } from "../anilist/errors";
import { fetch as http } from "undici";
import { z } from "zod";
import { getAccountScopedSettings, getTmdbAccesses, getWorkflowRepository } from "../workflow-runtime";
import { getAniListClient } from "../anilist/server-client";
import { resolveOmdbKey } from "../omdb";
import { createSocks5Fetch, serviceProxyUrl } from "../service-proxy";
import { getServiceProxyConfig } from "../service-proxy-config";
import { discoverWindow } from "./discover-ranking";
import { discoverTmdb } from "./discover";

const categories = ["movie", "tv", "anime"] as const;
type Category = typeof categories[number];
const pages = 2;
const pageSize = 20;
const animeVersion = 2;
const card = z.object({ rank: z.number(), tmdbId: z.number().optional(), anilistId: z.number().optional() }).passthrough();
const snapshot = z.object({
  animeVersion: z.number().optional(), partial: z.boolean().optional(),
  cycleDate: z.string(), expiresAt: z.string(), items: z.array(card).min(1), hasMore: z.boolean(),
});
type Snapshot = z.infer<typeof snapshot>;
type Feed = Pick<Snapshot, "items" | "hasMore"> & { ready?: Promise<unknown> };
type Seed = { page: number; feed: Feed };

async function source(account: string, category: Category, page: number, warm: boolean, excluded = new Set<string>()): Promise<Feed> {
  if (category === "anime") return (await getAniListClient(account)).discover(page);
  const settings = getAccountScopedSettings(account);
  const key = await resolveOmdbKey(settings);
  const proxy = key && serviceProxyUrl(await getServiceProxyConfig(settings), "tmdb");
  const direct = http as unknown as typeof fetch;
  return discoverTmdb(category, page, await getTmdbAccesses(settings), excluded, key, warm,
    proxy ? createSocks5Fetch(proxy, direct) : direct);
}

async function read(account: string, category: Category) {
  const raw = await getWorkflowRepository().getDiscoverCache(account, category);
  if (!raw) return;
  try {
    const data = snapshot.parse(JSON.parse(raw));
    if (category === "anime" && data.animeVersion !== animeVersion) return;
    return data;
  } catch { return; }
}

function valid(data?: Snapshot) {
  return data && data.cycleDate === discoverWindow().cycleDate && Date.parse(data.expiresAt) > Date.now();
}

// Preserve a usable first anime page during rate limiting. The timestamp at start
// also prevents a slower worker from replacing a newer refresh in another process.
async function rebuild(account: string, category: Category, seed?: Seed) {
  const updated = new Date();
  const { cycleDate, expiresAt } = discoverWindow(updated);
  // A failed optional ratings lookup must not erase a known score for the same IMDb title.
  const oldScores = new Map<string, string>();
  if (category !== "anime" && await resolveOmdbKey(getAccountScopedSettings(account))) {
    for (const item of (await read(account, category))?.items ?? []) {
      if (typeof item.imdbId === "string" && typeof item.rottenTomatoes === "string") {
        oldScores.set(item.imdbId, item.rottenTomatoes);
      }
    }
  }
  const items: Snapshot["items"] = [];
  let hasMore = true;
  let partial = false;
  const seen = new Set<number>();
  for (let page = 1; page <= pages && hasMore; page++) {
    let batch: Feed;
    try {
      if (category === "anime" && page > 1 && seed?.page !== page) {
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
      batch = seed?.page === page ? seed.feed : await source(account, category, page, true);
    } catch (error) {
      if (category !== "anime" || !items.length || !(isAniListRateLimit(error) || isAniListTimeout(error))) throw error;
      partial = true;
      break;
    }
    await batch.ready;
    if (!batch.items.length) throw new Error("Empty discovery page");
    hasMore = batch.hasMore;
    for (const item of batch.items) {
      const id = item.tmdbId ?? item.anilistId;
      if (id && !seen.has(id)) {
        seen.add(id);
        const previous = typeof item.imdbId === "string" && oldScores.get(item.imdbId);
        items.push(previous && !item.rottenTomatoes ? { ...item, rottenTomatoes: previous } : item);
      }
    }
  }
  items.sort((a, b) => b.rank - a.rank);
  const data = snapshot.parse({ cycleDate, expiresAt, items, hasMore, ...(category === "anime" ? { animeVersion, partial } : {}) });
  await getWorkflowRepository().putDiscoverCache(account, category, JSON.stringify(data), cycleDate, updated.toISOString(), expiresAt);
  return data;
}

const pending = new Map<string, Promise<Snapshot>>();
function warm(account: string, category: Category, seed?: Seed) {
  const key = JSON.stringify([account, category]);
  const existing = pending.get(key);
  if (existing) return existing;
  const task = rebuild(account, category, seed).finally(() => pending.delete(key));
  pending.set(key, task);
  return task;
}

export async function preheat(account: string, force = false) {
  await Promise.allSettled(categories.map(async category => {
    if (!force && valid(await read(account, category))) return;
    if (force) await pending.get(JSON.stringify([account, category]))?.catch(() => {});
    await warm(account, category);
  }));
}

export async function warmAccounts() {
  for (const { id } of await getWorkflowRepository().listAccounts()) await preheat(id);
}

export async function discoverFeed(account: string, category: Category, page: number, excluded: Set<string>, force: boolean) {
  const snapshotData = page <= pages ? await read(account, category) : undefined;
  const cached = snapshotData?.partial && page > 1 ? undefined : snapshotData;
  let feed: Feed | undefined;
  if (force || !cached) {
    // Cold start or explicit refresh: keep the interactive request bounded to one page.
    try {
      feed = await source(account, category, page, false, page <= pages ? new Set() : new Set(excluded));
      if (!feed.items.length && cached) feed = undefined;
      if (feed && page <= pages && !(snapshotData?.partial && page > 1)) void warm(account, category, { page, feed }).catch(() => {});
    } catch (error) {
      if (!cached) throw error;
    }
  }
  if (cached && !feed) {
    if (!valid(cached)) void warm(account, category).catch(() => {});
    const offset = (page - 1) * pageSize;
    const end = cached.partial || page === pages ? cached.items.length : offset + pageSize;
    feed = { items: cached.items.slice(offset, end), hasMore: cached.hasMore || cached.items.length > end };
  }
  if (!feed) throw new Error("No discovery data");
  const items = feed.items.flatMap(item => {
    const id = item.anilistId ? "anilist:" + item.anilistId : "tmdb:" + category + ":" + item.tmdbId;
    if (excluded.has(id)) return [];
    const copy: Record<string, unknown> = { ...item };
    delete copy.rank;
    return [copy];
  });
  return { items, hasMore: feed.hasMore };
}
