// Pure logic behind /admin/traffic: the range selector and its previous period, change figures, shares,
// and country names and flags. No `@/` imports, so `node --test` can load it (scripts/test-admin-traffic.mjs).
import { PAGE_VIEW_RETENTION_DAYS } from "../cleanupJobs.ts";
import { DAY_MS, fillDays, utcDayKey, utcDaysStart } from "./model.ts";

export { fillDays };

// ─── Range selector ───────────────────────────────────────────────────────────

export const RANGES = [
  { value: "today", label: "Today",   days: 1,  previous: "yesterday" },
  { value: "7d",    label: "7 days",  days: 7,  previous: "the previous 7 days" },
  { value: "30d",   label: "30 days", days: 30, previous: "the previous 30 days" },
  { value: "90d",   label: "90 days", days: 90, previous: "the previous 90 days" },
] as const;

export type Range = (typeof RANGES)[number]["value"];

export const DEFAULT_RANGE: Range = "7d";

export function parseRange(value: string | string[] | undefined): Range {
  return RANGES.find((r) => r.value === value)?.value ?? DEFAULT_RANGE;
}

export type RangeWindow = {
  range: Range;
  days: number;
  /** First and last UTC day of the range ("YYYY-MM-DD"; the last is today) and the exclusive end day. */
  start: string;
  end: string;
  /** The equal period just before it. */
  prevStart: string;
  prevEnd: string;
  /** What the previous period is called ("yesterday", "the previous 7 days"). */
  previousLabel: string;
  /** False when page views of the previous period are no longer kept: a range longer than half the retention (PAGE_VIEW_RETENTION_DAYS). */
  comparable: boolean;
};

export const NO_COMPARISON_NOTE = "n/a: retention is 90 days";

const dayAfter = (day: string) => utcDayKey(new Date(Date.parse(day) + DAY_MS));

/**
 * Whole UTC days, today included, so the totals match the daily chart. "Today" is compared with all of
 * yesterday. The previous period is as long as the range and ends the day before it starts.
 */
export function rangeWindow(range: Range, now: Date): RangeWindow {
  const { days, previous } = RANGES.find((r) => r.value === range)!;
  const start = utcDaysStart(now, days);
  return {
    range,
    days,
    start: utcDayKey(start),
    end: dayAfter(utcDayKey(now)),
    prevStart: utcDayKey(new Date(start.getTime() - days * DAY_MS)),
    prevEnd: utcDayKey(start),
    previousLabel: previous,
    comparable: days * 2 <= PAGE_VIEW_RETENTION_DAYS,
  };
}

// ─── Numbers ──────────────────────────────────────────────────────────────────

/** Percentage change from `previous` to `current`; null when there is no previous figure to compare with. */
export function changePercent(current: number, previous: number): number | null {
  return previous > 0 ? ((current - previous) / previous) * 100 : null;
}

/** "+12.3%", "-4.0%", "0.0%"; "—" when there is nothing to compare with. */
export function formatChange(change: number | null): string {
  if (change === null) return "—";
  const text = Math.abs(change).toFixed(1);
  return `${change > 0 && text !== "0.0" ? "+" : change < 0 && text !== "0.0" ? "-" : ""}${text}%`;
}

/** Of `whole`, as a percentage in 0..100; 0 when there is no whole. */
export function sharePercent(part: number, whole: number): number {
  return whole > 0 ? Math.min(100, (part / whole) * 100) : 0;
}

/** Views divided by visitors, one decimal; null with no visitors. */
export function viewsPerVisitor(views: number, visitors: number): number | null {
  return visitors > 0 ? views / visitors : null;
}

// ─── Countries ────────────────────────────────────────────────────────────────

let names: Intl.DisplayNames | null | undefined;

/** Codes that mean "no country": our own XX, ISO's ZZ (unknown), and CloudFront's / MaxMind's Tor, proxy, satellite and other. */
const UNKNOWN_CODES = new Set(["XX", "ZZ", "T1", "A1", "A2", "O1"]);

const isCountryCode = (code: string) => /^[A-Z]{2}$/.test(code) && !UNKNOWN_CODES.has(code);

/** "United States" for "US"; "Unknown" for "XX", "ZZ" and the like, and for a code that is not a region. */
export function countryName(code: string): string {
  if (!isCountryCode(code)) return "Unknown";
  try {
    names ??= new Intl.DisplayNames(["en"], { type: "region" });
    const name = names.of(code);
    return name && name !== code ? name : code;
  } catch {
    return code;
  }
}

/** The flag emoji for a two-letter code (two regional indicator symbols); an empty string for an unknown country. */
export function flagEmoji(code: string): string {
  if (!isCountryCode(code)) return "";
  return String.fromCodePoint(...Array.from(code, (c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}
