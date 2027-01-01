/**
 * Date filtering utilities for trace queries.
 * Provides preset durations and timestamp conversion.
 */

export interface DateFilterOption {
  id: string;
  label: string;
  durationMinutes: number | null; // null means no time constraint or custom
  isCustom?: boolean;
}

/**
 * Available date filter presets for trace listing. Shared by all list pages
 * (traces, sessions, users, detector findings/runs) — no per-page overrides.
 */
export const DATE_FILTER_OPTIONS: DateFilterOption[] = [
  { id: "30m", label: "Last 30 minutes", durationMinutes: 30 },
  { id: "1h", label: "Last 1 hour", durationMinutes: 60 },
  { id: "3h", label: "Last 3 hours", durationMinutes: 180 },
  { id: "6h", label: "Last 6 hours", durationMinutes: 360 },
  { id: "1d", label: "Last 24 hours", durationMinutes: 1440 },
  { id: "7d", label: "Last 7 days", durationMinutes: 10080 },
  { id: "14d", label: "Last 14 days", durationMinutes: 20160 },
  { id: "30d", label: "Last 30 days", durationMinutes: 43200 },
  // 60d/90d reach the Pro plan's 90-day retention ceiling. On lower tiers they
  // render locked (isOptionLocked) and route to the upgrade flow; only the
  // presets within a plan's window are selectable.
  { id: "60d", label: "Last 60 days", durationMinutes: 86400 },
  { id: "90d", label: "Last 90 days", durationMinutes: 129600 },
  { id: "custom", label: "Custom", durationMinutes: null, isCustom: true },
];

/**
 * Check whether a date filter option exceeds the retention window.
 * Returns true if the option's duration (in days) is beyond the allowed limit.
 */
export function isOptionLocked(
  option: DateFilterOption,
  retentionDays: number | null | undefined,
): boolean {
  if (retentionDays == null) return false;
  if (option.durationMinutes == null) return false;
  return option.durationMinutes / (60 * 24) > retentionDays;
}

export const DEFAULT_DATE_FILTER = DATE_FILTER_OPTIONS.find((o) => o.id === "1d")!;

export function clampDateFilter(
  option: DateFilterOption,
  retentionDays: number | null | undefined,
): DateFilterOption {
  if (!isOptionLocked(option, retentionDays)) return option;
  // Collapse to the widest allowed *preset*. Custom is excluded: it has a null
  // duration (so isOptionLocked never flags it) and would otherwise always be
  // the last "unlocked" entry, clamping a locked preset to a dateless custom
  // range instead of the intended in-window preset.
  const unlocked = DATE_FILTER_OPTIONS.filter(
    (o) => o.durationMinutes !== null && !isOptionLocked(o, retentionDays),
  );
  return unlocked.length > 0 ? unlocked[unlocked.length - 1] : DEFAULT_DATE_FILTER;
}

/**
 * Default date filter for the detectors section (findings/runs lists). Detectors
 * default to a wider window than the other list pages, so the id is centralized
 * here and shared by both the detectors list and detail pages — a single source
 * of truth that keeps their fallback ranges from drifting apart.
 */
export const DETECTORS_DEFAULT_DATE_FILTER_ID = "14d";

/**
 * Convert a date filter option to timestamp bounds.
 */
export function toTimestampBounds(
  optionId: string,
  customStartDate?: Date,
  customEndDate?: Date,
): {
  startAfter?: string;
  endBefore?: string;
} {
  // Handle custom date range
  if (optionId === "custom") {
    return {
      startAfter: customStartDate?.toISOString(),
      endBefore: customEndDate?.toISOString(),
    };
  }

  const option = DATE_FILTER_OPTIONS.find((opt) => opt.id === optionId);
  if (!option || option.durationMinutes === null) {
    return {};
  }

  const now = new Date();
  const start = new Date(now.getTime() - option.durationMinutes * 60 * 1000);

  return {
    startAfter: start.toISOString(),
    // No endBefore for preset filters - show all traces up to now
  };
}

/**
 * Find a date filter option by ID, with fallback to default.
 */
export function findDateFilterOption(optionId: string): DateFilterOption {
  return DATE_FILTER_OPTIONS.find((opt) => opt.id === optionId) ?? DEFAULT_DATE_FILTER;
}

const ISO_DATE_RE =
  /^(\d{4}-\d{2}-\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i;

/**
 * Parses an ISO date string; null when absent, not ISO, or not a real
 * calendar day. `new Date` rolls an impossible day forward (2025-02-30 becomes
 * March 2), which would quietly query a window the link never named.
 */
export function parseUrlDate(raw: string | null | undefined): Date | null {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return null;
  const day = ISO_DATE_RE.exec(trimmed)?.[1];
  if (!day) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return null;
  const check = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(check.getTime()) || check.toISOString().slice(0, 10) !== day) return null;
  return date;
}

/**
 * Format a date for display in the filter button (yyyy/mm/dd hh:mm).
 */
export function formatFilterDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${year}/${month}/${day} ${hours}:${minutes}`;
}

/**
 * Format a single date for range display (using UTC).
 * Format: "Feb 03, 14:55" (omit year if current year)
 */
function formatSingleDateUTC(date: Date, includeYear: boolean): string {
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const month = months[date.getUTCMonth()];
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");

  if (includeYear) {
    const year = date.getUTCFullYear();
    return `${month} ${day} ${year}, ${hours}:${minutes}`;
  }
  return `${month} ${day}, ${hours}:${minutes}`;
}

/**
 * Format a date range for display (using UTC).
 * Format: "Feb 03, 14:55 - Feb 03, 15:55"
 * Omits year if both dates are in current year.
 */
export function formatDateRange(start: Date, end: Date): string {
  const currentYear = new Date().getUTCFullYear();
  const includeYear =
    start.getUTCFullYear() !== currentYear || end.getUTCFullYear() !== currentYear;

  return `${formatSingleDateUTC(start, includeYear)} - ${formatSingleDateUTC(end, includeYear)}`;
}
