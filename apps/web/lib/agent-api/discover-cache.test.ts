import { expect, it, vi } from "vitest";
import { discoverFeed, preheat } from "./discover-cache";

const mocks = vi.hoisted(() => ({ discover: vi.fn(), cache: new Map<string, string>() }));
vi.mock("../workflow-runtime", () => ({
  getAccountScopedSettings: () => ({ getSetting: async () => null }),
  getTmdbAccesses: async () => { throw new Error("offline"); },
  getWorkflowRepository: () => ({
    getDiscoverCache: async (_: string, category: string) => mocks.cache.get(category),
    putDiscoverCache: async (_: string, category: string, raw: string) => mocks.cache.set(category, raw),
  }),
}));
vi.mock("../anilist/server-client", () => ({ getAniListClient: async () => ({ discover: mocks.discover }) }));

it.each(["AniList HTTP 429", "连接超时"])("spaces pages and serves the first page after %s", async reason => {
  vi.useFakeTimers();
  try {
    mocks.cache.clear();
    mocks.discover.mockReset().mockResolvedValueOnce({ items: [{ anilistId: 7, rank: 1 }], hasMore: true })
      .mockRejectedValueOnce(new Error(reason));
    const task = preheat("viewer");
    await vi.advanceTimersByTimeAsync(1199);
    expect(mocks.discover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await task;
    expect(JSON.parse(mocks.cache.get("anime")!)).toMatchObject({ partial: true, items: [{ anilistId: 7 }] });
    expect(await discoverFeed("viewer", "anime", 1, new Set(), false)).toEqual({ items: [{ anilistId: 7 }], hasMore: true });
    expect(mocks.discover).toHaveBeenCalledTimes(2);
  } finally { vi.useRealTimers(); }
});
