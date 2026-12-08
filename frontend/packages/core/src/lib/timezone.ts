/**
 * IANA timezone helpers shared by the server and the browser: validating a
 * zone name, its canonical spelling, and its UTC offset at an instant.
 */

/** Whether the runtime (and so Postgres and ClickHouse) knows `name` as an IANA timezone. */
export function isValidTimeZone(name: unknown): name is string {
  if (typeof name !== "string" || name.trim() === "") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

// ICU (V8 / Chrome / Node.js) resolves certain regions to legacy IANA links
// that minimal Postgres tzdb builds (like Docker postgres:17) omit.
const LEGACY_IANA_TIMEZONES: Record<string, string> = {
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

/**
 * The canonical spelling of a timezone ("europe/berlin" -> "Europe/Berlin",
 * "Asia/Calcutta" -> "Asia/Kolkata"), so one zone is stored cleanly and
 * recognized by both Postgres and ClickHouse, or null when invalid.
 */
export function canonicalTimeZone(name: unknown): string | null {
  if (!isValidTimeZone(name)) return null;
  const resolved = new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
  return LEGACY_IANA_TIMEZONES[resolved] ?? resolved;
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
