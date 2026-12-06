import { describe, expect, it } from "vitest";
import {
  FakeResourceProvider, FakeStorageExecutor, InMemoryWorkflowRepository,
  createStubAcquisitionModel, queueSeriesInitialization, runQueuedSeriesInitialization,
} from "@media-track/workflow";
import { AniListClient } from "./client";
import { prepareAniListSeriesSeason } from "./native-target";

function entry(id: number, format = "TV", episodes = 12, year = 2021) {
  return { id, type: "ANIME", isAdult: false, countryOfOrigin: "JP", title: { native: `探偵 ${id}`, romaji: null, english: null },
    description: null, coverImage: null, startDate: { year }, seasonYear: year, season: null,
    episodes, format, status: "FINISHED", popularity: null, relations: { edges: [] as unknown[] } };
}

type Entry = ReturnType<typeof entry>;
function link(from: Entry, relationType: string, to: Entry) {
  const { id, format, status, episodes, title, startDate, seasonYear } = to;
  from.relations.edges.push({ relationType, node: { id, format, status, episodes, title, startDate, seasonYear } });
}
function sequel(first: Entry, second: Entry) {
  link(first, "SEQUEL", second);
  link(second, "PREQUEL", first);
}
function clientFor(entries: Entry[]) {
  const calls: number[] = [];
  const client = new AniListClient({ fetch: async (_input, init) => {
    const request = JSON.parse(String(init?.body));
    const id = Number(request.variables.id);
    calls.push(id);
    expect(request.query).toContain("relations { edges { relationType node");
    return Response.json({ data: { Media: entries.find((entry) => entry.id === id) ?? null } });
  } });
  return { client, calls };
}

describe("AniList mainline seasons", () => {
  it("resolves 128712 and 152677 in both directions and preserves independent episode ranges", async () => {
    const first = entry(128712);
    const second = entry(152677, "TV", 10, 2026);
    const extra = entry(11, "SPECIAL");
    sequel(first, second);
    link(first, "SIDE_STORY", extra);
    link(second, "SEQUEL", extra);
    const { client, calls } = clientFor([first, second, extra]);
    const chain = await client.resolveAniListSeriesChain(second.id);
    expect(chain).toMatchObject({ rootAnilistId: first.id, rootYear: 2021,
      seasons: [{ anilistId: first.id, seasonNumber: 1, episodeCount: 12 }, { anilistId: second.id, seasonNumber: 2, episodeCount: 10 }] });
    expect(await client.resolveAniListSeriesChain(first.id)).toEqual(chain);
    expect(calls).toEqual([152677, 128712]);
  });

  it("orders a three-season chain from its middle and gives cycles one stable, bounded order", async () => {
    const first = entry(1), second = entry(2, "TV_SHORT"), third = entry(3, "ONA");
    sequel(first, second);
    sequel(second, third);
    const ordered = clientFor([first, second, third]);
    expect((await ordered.client.resolveAniListSeriesChain(2))?.seasons.map(({ anilistId }) => anilistId)).toEqual([1, 2, 3]);

    sequel(third, first);
    const cyclic = clientFor([first, second, third]);
    expect((await cyclic.client.resolveAniListSeriesChain(2))?.seasons.map(({ anilistId }) => anilistId)).toEqual([1, 2, 3]);
    expect((await cyclic.client.resolveAniListSeriesChain(3))?.rootAnilistId).toBe(1);
    expect(cyclic.calls).toHaveLength(3);
  });

  it.each(["MOVIE", "OVA"])("keeps %s independent even when it has a PREQUEL edge", async (format) => {
    const first = entry(1), extra = entry(2, format);
    sequel(first, extra);
    const { client, calls } = clientFor([first, extra]);
    expect(await client.resolveAniListSeriesChain(2)).toMatchObject({ rootAnilistId: 2, seasons: [{ seasonNumber: 1, anilistId: 2 }] });
    expect(calls).toEqual([2]);
  });

  it("bounds lookups without assigning a partial chain to a second root", async () => {
    const entries = Array.from({ length: 12 }, (_, index) => entry(index + 1));
    entries.slice(1).forEach((item, index) => sequel(entries[index]!, item));
    const { client, calls } = clientFor(entries);
    await expect(client.resolveAniListSeriesChain(12)).rejects.toThrow("超过可安全解析的范围");
    expect(calls).toHaveLength(11);
  });

  it("uses one queue request, one root folder and both season numbers and entry IDs", async () => {
    const first = entry(128712), second = entry(152677, "TV", 10, 2026);
    sequel(first, second);
    const { client } = clientFor([first, second]);
    const chain = (await client.resolveAniListSeriesChain(second.id))!;
    const targets = [1, 2].map((number) => {
      const prepared = prepareAniListSeriesSeason(chain, number);
      if (!prepared.supported) throw new Error(prepared.reason);
      return prepared.target;
    });
    const repository = new InMemoryWorkflowRepository();
    const storage = new FakeStorageExecutor({ directories: { anime: [] } });
    const rootId = await storage.createDirectory({ name: "原译名 (2021) {anilist-128712}", parentId: "anime" });
    const oldSequelId = await storage.createDirectory({ name: "旧续作 (2026) {anilist-152677}", parentId: "anime" });
    await queueSeriesInitialization({
      title: targets[0]!.title, seasons: targets.map(({ season }) => season), keyword: targets[0]!.keyword, repository,
    });
    const result = await runQueuedSeriesInitialization({
      repository, storage, model: createStubAcquisitionModel(), resourceProvider: new FakeResourceProvider({ keywordResults: {} }),
      storageParentDirectoryId: "anime", animeStorageParentDirectoryId: "anime",
    });
    expect(result.status).toBe("ran");
    expect((await storage.listChildDirectories("anime")).map(({ id }) => id).sort()).toEqual([rootId, oldSequelId].sort());
    expect((await storage.listChildDirectories(rootId)).map(({ name }) => name).sort()).toEqual(["Season 01", "Season 02"]);
    expect(await storage.listChildDirectories(oldSequelId)).toEqual([]);
    const states = (await repository.listTrackedSeasonStates()).sort((a, b) => a.season.seasonNumber - b.season.seasonNumber);
    expect(states.map(({ title, season }) => [title.id, season.seasonNumber, season.metadataOrigin?.anilistId])).toEqual([
      ["anilist_anime_128712", 1, 128712], ["anilist_anime_128712", 2, 152677],
    ]);
  });
});
