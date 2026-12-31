/**
 * IANA timezone helpers shared by the server and the browser: validating a
 * zone name, its canonical spelling, and its UTC offset at an instant.
 */

/**
 * Legacy IANA timezone links that browsers/Node's `Intl` still accept and return
 * as canonical, but slim `tzdata` builds without `tzdata-legacy` (including the
 * official `postgres:17` Debian image) reject in `AT TIME ZONE`.
 */
const LEGACY_TIMEZONE_ALIASES: Readonly<Record<string, string>> = {
  "Africa/Asmera": "Africa/Asmara",
  "America/Buenos_Aires": "America/Argentina/Buenos_Aires",
  "America/Catamarca": "America/Argentina/Catamarca",
  "America/Cordoba": "America/Argentina/Cordoba",
  "America/Godthab": "America/Nuuk",
  "America/Indianapolis": "America/Indiana/Indianapolis",
  "America/Jujuy": "America/Argentina/Jujuy",
  "America/Louisville": "America/Kentucky/Louisville",
  "America/Mendoza": "America/Argentina/Mendoza",
  "Asia/Calcutta": "Asia/Kolkata",
  "Asia/Katmandu": "Asia/Kathmandu",
  "Asia/Rangoon": "Asia/Yangon",
  "Asia/Saigon": "Asia/Ho_Chi_Minh",
  "Atlantic/Faeroe": "Atlantic/Faroe",
  "Europe/Kiev": "Europe/Kyiv",
  "Pacific/Enderbury": "Pacific/Kanton",
  "Pacific/Ponape": "Pacific/Pohnpei",
  "Pacific/Truk": "Pacific/Chuuk",
};

/** Whether the runtime knows `name` as an IANA timezone. Use `canonicalTimeZone` before passing to Postgres. */
export function isValidTimeZone(name: unknown): name is string {
  if (typeof name !== "string" || name.trim() === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/**
 * The canonical spelling of a timezone ("europe/berlin" -> "Europe/Berlin"),
 * mapping legacy IANA aliases ("Asia/Calcutta" -> "Asia/Kolkata") so Postgres
 * without `tzdata-legacy` accepts it, or null when the name is not a timezone.
 */
export function canonicalTimeZone(name: unknown): string | null {
  if (!isValidTimeZone(name)) return null;
  const resolved = new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  return LEGACY_TIMEZONE_ALIASES[resolved] ?? resolved;
}

/**
 * `tz`'s UTC offset at `date`, in minutes east of UTC (negative west). Computed by
 * reading the zone's wall clock at this instant and comparing it to the instant
 * itself, so a DST change elsewhere in the year has no bearing on the answer.
 */
export function tzOffsetMinutes(date: Date, tz: string): number {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const part = Object.fromEntries(format.formatToParts(date).map((p) => [p.type, p.value]));
  const asIfUtc = Date.UTC(
    Number(part.year),
    Number(part.month) - 1,
    Number(part.day),
    Number(part.hour),
    Number(part.minute),
    Number(part.second),
  );
  return Math.round((asIfUtc - date.getTime()) / 60_000);
}
