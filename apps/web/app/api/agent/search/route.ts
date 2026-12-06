import { getWorkflowRepository } from "../../../../lib/workflow-runtime";
import { loadLibrarySearch } from "../../../../lib/agent-api/library-search";
import { connection, NextResponse, type NextRequest } from "next/server";
import { agentApiGuard } from "../../../../lib/agent-api/guard";
import { getOwnerAccountId } from "../../../../lib/agent-api/owner";
import { lookupAniListOriginalNames } from "../../../../lib/anilist/name-lookup";
import { getAniListSearchView } from "../../../../lib/anilist/search";
import { loadAniListSearchStatus } from "../../../../lib/anilist/search-status";
import { getAniListClient } from "../../../../lib/anilist/server-client";
import { isMovieUnreleased, tmdbMediaIdentity } from "@media-track/workflow";
import { getAgentMediaSearchProvider } from "../../../../lib/agent-api/search";

export async function GET(request: NextRequest) {
  await connection();
  const access = await agentApiGuard(request);
  if (access instanceof NextResponse) {
    return access;
  }

  const query = request.nextUrl.searchParams.get("query")?.trim();
  const source = request.nextUrl.searchParams.get("source") ?? "tmdb";
  const type = request.nextUrl.searchParams.get("type");
  if (!query || query.length > 256 || (source !== "tmdb" && source !== "anilist") ||
    (type !== null && (source !== "tmdb" || (type !== "movie" && type !== "tv")))) {
    return NextResponse.json({ error: "搜索条件无效" }, { status: 400 });
  }

  try {
    const accountId = access.accountId ?? await getOwnerAccountId();
    const lookup = await loadLibrarySearch(getWorkflowRepository(), accountId, request.nextUrl.searchParams.get("storageId") || null);
    if (source === "anilist") {
      const view = await getAniListSearchView(
        query, undefined, await getAniListClient(accountId),
        (name) => lookupAniListOriginalNames(name, accountId),
      );
      if (view.state === "provider_error") throw new Error("AniList search unavailable");
      const now = new Date().toISOString();
      return NextResponse.json({
        source,
        items: await Promise.all(view.candidates.map(async (media) => ({
          ...await loadAniListSearchStatus(media, lookup),
          anilistId: media.anilistId,
          title: media.title,
          originalTitle: media.originalTitle,
          type: media.mediaType,
          year: media.year,
          overview: media.overview,
          posterUrl: media.posterUrl,
          episodeCount: media.episodeCount,
          ...(media.seasonCount ? { seasonCount: media.seasonCount } : {}),
          ...(media.format ? { format: media.format } : {}),
          reserve: media.status === "NOT_YET_RELEASED" ||
            (media.mediaType === "movie" && isMovieUnreleased(media.releaseDate, now, media.status ?? undefined)),
        }))),
      });
    }
    const provider = await getAgentMediaSearchProvider(accountId);
    const matches = await provider.searchMedia({ query });
    const items = await Promise.all(matches
      .filter((match) => type === null || match.mediaType === type)
      .map(async (match) => ({
        ...await lookup(tmdbMediaIdentity(match.tmdbId, match.mediaType)),
        tmdbId: match.tmdbId,
        title: match.title,
        originalTitle: match.originalTitle,
        type: match.mediaType,
        year: match.year > 0 ? match.year : null,
        overview: match.overview,
        posterPath: match.posterPath ?? null,
        seasonNumbers: [...new Set(match.seasons.map((season) => season.seasonNumber))].sort((a, b) => a - b),
      })));
    return NextResponse.json({ items });
  } catch {
    return NextResponse.json({ error: `巡影无法从 ${source === "anilist" ? "AniList" : "TMDB"} 获取搜索结果` }, { status: 502 });
  }
}
