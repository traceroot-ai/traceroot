/** Group sessions by local calendar day, including across daylight-saving changes. */
export function getTimeGroup(dateStr: string, now = new Date()): string {
  const date = new Date(dateStr);
  if (!Number.isFinite(date.getTime())) return "Unknown date";

  const dayNumber = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000;
  const days = Math.max(0, dayNumber(now) - dayNumber(date));
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days}d ago`;
  if (days < 35) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}
