const savedDate = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

export function SavedDateBadge({ date }: { date: string | null }) {
  if (!date || !Number.isFinite(Date.parse(date))) return null;
  return <time className="candidate-saved-date" dateTime={date}>上次保存 {savedDate.format(new Date(date))}</time>;
}
