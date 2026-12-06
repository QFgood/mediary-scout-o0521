"use client";

import { useState, useTransition } from "react";
import { requestTrackingAction } from "../app/actions";
import { useRouter } from "../lib/use-router";

type Season = { seasonNumber: number; title: string; episodeCount: number | null; tracked: boolean; obtained: boolean };

export function AniListSeasonPicker({ anilistId, storageId, reserve = false, seriesStatus }: {
  anilistId: number;
  storageId?: string | undefined;
  reserve?: boolean;
  seriesStatus?: "acquired" | "selectable";
}) {
  const router = useRouter();
  const [busy, transition] = useTransition();
  const [seasons, setSeasons] = useState<Season[] | null>(null);
  const [selection, setSelection] = useState<number[] | "all">("all");
  const [message, setMessage] = useState("");
  async function submit(choice?: number[] | "all") {
    const result = await requestTrackingAction({
      candidateId: `anilist_anime_${anilistId}`,
      ...(storageId === undefined ? {} : { storageId }),
      ...(choice === undefined ? (reserve ? { currentState: "can_reserve" as const } : {}) : { seasons: choice }),
    });
    setMessage(result.message);
    if (result.status !== "unsupported") {
      setSeasons(null);
      router.refresh();
    }
  }

  return <div className="request-track">
    {!seasons ? <button type="button" className={seriesStatus === "acquired" ? "secondary-button" : "primary-button"} disabled={busy} onClick={() => transition(async () => {
      setMessage("");
      try {
        const query = storageId ? `?storageId=${encodeURIComponent(storageId)}` : "";
        const response = await fetch(`/api/agent/anilist/${anilistId}/seasons${query}`);
        const body = await response.json();
        if (!response.ok || !Array.isArray(body.seasons)) throw new Error(body.error ?? "暂时无法读取 AniList 季度。");
        if (seriesStatus && !body.seasons.length) throw new Error("暂时无法读取 AniList 季度。");
        if (body.seasons.length < 2 && !seriesStatus) await submit();
        else {
          setSelection("all");
          setSeasons(body.seasons);
        }
      } catch (error) {
        setMessage(error instanceof Error ? error.message : "获取失败，请稍后重试。");
      }
    })}>{busy ? "读取中…" : seriesStatus === "acquired" ? "已获取" : reserve ? "选择季度 / 预定" : "选季获取"}</button>
    : <fieldset className="candidate-meta">
      <legend>选择季度</legend>
      <label><input type="checkbox" checked={selection === "all"} disabled={busy}
        onChange={(event) => setSelection(event.target.checked ? "all" : [])} />全季</label>
      {seasons.map((season) => <label key={season.seasonNumber}>
        <input type="checkbox" checked={selection !== "all" && selection.includes(season.seasonNumber)} disabled={busy}
          onChange={(event) => {
            const checked = event.target.checked;
            setSelection((old) => {
              const selected = old === "all" ? [] : old;
              return checked ? [...selected, season.seasonNumber] : selected.filter((number) => number !== season.seasonNumber);
            });
          }} />
        第 {season.seasonNumber} 季 · {season.title}{season.obtained ? " · 已获取" : season.tracked ? " · 已追踪" : ""}
      </label>)}
      <button type="button" className="primary-button" disabled={busy || selection.length === 0}
        onClick={() => transition(async () => {
          try { await submit(selection); }
          catch { setMessage("获取失败，请稍后重试。"); }
        })}>确认获取</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={() => setSeasons(null)}>取消</button>
    </fieldset>}
    {message && <p className="panel-note" role="status">{message}</p>}
  </div>;
}
