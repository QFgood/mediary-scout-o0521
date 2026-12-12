// Use civil dates, not the host's UTC day, for both providers and the 04:00 rollover.
export function discoverWindow(now = new Date()) {
  const timeZone = process.env.TZ || "Asia/Shanghai";
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const part = (name: string) => Number(parts.find(p => p.type === name)?.value);
  const y = part("year"), m = part("month") - 1, d = part("day");
  const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  const today = iso(Date.UTC(y, m, d));
  const last = new Date(Date.UTC(y, m - 17, 0)).getUTCDate();
  const start = iso(Date.UTC(y, m - 18, Math.min(d, last)));
  const cycle = Date.UTC(y, m, d - Number(part("hour") < 4));
  const next = cycle + 28 * 3600000;
  // Resolve the UTC offset at the next local 04:00, including DST changes.
  const zone = new Intl.DateTimeFormat("sv-SE", { timeZone, dateStyle: "short", timeStyle: "medium", hourCycle: "h23" });
  let expires = next;
  for (let i = 0; i < 2; i++) {
    expires += next - Date.parse(zone.format(expires).replace(" ", "T") + "Z");
  }
  return { today, start, cycleDate: iso(cycle), expiresAt: new Date(expires).toISOString() };
}

// Scores normalized to 100. Log popularity keeps blockbusters from dominating.
export function rank(date: string, today: string, score: number, popularity: number, anime = false) {
  const age = Math.max(0, (Date.parse(today) - Date.parse(date)) / 86400000);
  const buzz = Math.min(1, Math.log1p(Math.max(0, popularity)) / Math.log(anime ? 500000 : 1000));
  return 45 * Math.exp(-age / 180) + 0.4 * score + 15 * buzz;
}
