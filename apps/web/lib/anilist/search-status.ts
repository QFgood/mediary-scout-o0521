import { latestMediaDate } from "@media-track/workflow";
import type { loadLibrarySearch } from "../agent-api/library-search";
import type { AniListSearchCandidate } from "./search";

export async function loadAniListSearchStatus(media: AniListSearchCandidate, lookup: Awaited<ReturnType<typeof loadLibrarySearch>>) {
  const ids = media.seasonIds ?? [media.anilistId];
  const seasons = await Promise.all(ids.map((id) => lookup({ source: "anilist", externalId: String(id) }, ids.length > 1)));
  if (seasons.length === 1) return seasons[0]!;
  const libraryStatus = seasons.every((season) => season.libraryStatus === "acquired") ? "acquired"
    : seasons.some((season) => season.libraryStatus === "acquiring") ? "acquiring"
    : seasons.some((season) => season.libraryStatus === "missing") ? "missing" : "none";
  return { libraryStatus, lastSavedAt: latestMediaDate(seasons.map((season) => season.lastSavedAt)) };
}
