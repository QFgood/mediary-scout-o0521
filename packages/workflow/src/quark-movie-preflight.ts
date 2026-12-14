import type { QuarkItem } from "./quark-cookie-client.js";

export interface MovieIdentity {
  title: string;
  aliases: readonly string[];
  year: number;
}

const compact = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

// Unknown/technical names carry no contrary title evidence. Ignore sidecars
// (readmes, posters, subtitles) when judging the actual film or its wrapper.
export function movieShareEvidence(items: QuarkItem[], target: MovieIdentity) {
  const titles = [target.title, ...target.aliases].map(compact).filter(Boolean);
  let conflicts = 0;
  const unknown: QuarkItem[] = [];
  for (const item of items) {
    const name = (item.file_name ?? "").normalize("NFKC");
    if (!item.dir && /\.(?:srt|ass|ssa|jpg|png|webp|txt|nfo|url|pdf)$/i.test(name)) continue;
    const stem = name.replace(/\.(?:mkv|mp4|avi|mov|ts|m2ts|webm|wmv|flv|iso|m4v)$/i, "");
    const normalized = compact(stem);
    const years = [...stem.matchAll(/(?<!\d)(?:19|20)\d{2}(?!\d)/g)].map(m => Number(m[0]));
    if (titles.some(t => normalized.includes(t))) {
      // A title may itself be a year (e.g. 1917).
      if (target.year && years.length === 1 && Math.abs(years[0]! - target.year) > 1 &&
          !titles.some(t => t.includes(String(years[0])))) {
        conflicts++;
        continue;
      }
      return { matched: true, mismatch: false, unknown };
    }
    const remainder = compact(stem
      .replace(/(?:uhd|hdr10?|hdr|hd(?:tc|ts|cam|rip)?|bd(?:rip)?|blu[ .-]?ray|remux|web[ .-]?(?:dl|rip)|[248]k|sdr|hevc|x26[45]|h\.?26[45]|aac|dts|atmos|dolby|truehd|ddp|bit|fps|dvd|disc|cd|part|movie|video|main|feature|sample|gb|mb|\d+p)/gi, "")
      .replace(/中英双字|简繁双字|简繁中字|中文字幕|中英字幕|简体|繁体|中字|双字|内嵌|外挂|国英双语|国英双音轨|国语|英语|双语|双音轨|多音轨|蓝光|高清|超清|正片|原盘|原声|无水印|完整版|电影|视频|资源|文件夹/g, ""))
      .replace(/\d/g, "");
    if (/\p{Script=Han}{2,}/u.test(remainder) || (/[a-z]{4,}/i.test(remainder) && !/^[a-f\d]{12,}$/i.test(normalized))) conflicts++;
    else unknown.push(item);
  }
  return { matched: false, mismatch: conflicts > 0 && unknown.length === 0, unknown };
}
