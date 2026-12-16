// Pure logic behind the admin dashboard: periods, activity counting, day buckets, rates, money and
// per-section error isolation. No `@/` imports, so `node --test` can load it (scripts/test-admin.mjs).

export const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Period selector ──────────────────────────────────────────────────────────

export const PERIODS = [
  { value: "7d",  label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "all", label: "All time" },
] as const;

export type Period = (typeof PERIODS)[number]["value"];

export function parsePeriod(value: string | string[] | undefined): Period {
  return PERIODS.find((p) => p.value === value)?.value ?? "30d";
}

/** Midnight UTC starting the last 7 or 30 calendar days (today included), so totals match the daily charts. */
export function periodStart(period: Period, now: Date): Date | null {
  return period === "all" ? null : utcDaysStart(now, period === "7d" ? 7 : 30);
}

export function periodLabel(period: Period): string {
  return period === "all" ? "all time" : `last ${period === "7d" ? 7 : 30} days`;
}

// ─── Users and activity ───────────────────────────────────────────────────────

/** Deleted accounts keep their cost logs for 31 days under "tomb:…" ids: not a user any more. */
export const TOMBSTONE_PREFIX = "tomb:";

export function isRealUserId(id: string | null | undefined): id is string {
  return !!id && !id.startsWith(TOMBSTONE_PREFIX);
}

export type UserActivity = { userId: string | null; lastAt: Date | null };

export type ActiveUsers = { dau: number; wau: number; mau: number };

/** Distinct real users with activity in the last 1 / 7 / 30 days. Rows may repeat a user. */
export function countActiveUsers(rows: UserActivity[], now: Date): ActiveUsers {
  const within = (days: number) => {
    const from = now.getTime() - days * DAY_MS;
    const ids = new Set<string>();
    for (const row of rows) {
      if (isRealUserId(row.userId) && row.lastAt && row.lastAt.getTime() >= from) ids.add(row.userId);
    }
    return ids.size;
  };
  return { dau: within(1), wau: within(7), mau: within(30) };
}

export function latestDate(...dates: (Date | null | undefined)[]): Date | null {
  let latest: Date | null = null;
  for (const d of dates) if (d && (!latest || d > latest)) latest = d;
  return latest;
}

export function shortId(id: string): string {
  return `···${id.slice(-8)}`;
}

// ─── Funnel ───────────────────────────────────────────────────────────────────

export type FunnelCounts = { signedUp: number; generated: number; saved: number };

export type FunnelStep = { label: string; count: number; ofSignups: number | null; ofPrevious: number | null };

export function funnelSteps({ signedUp, generated, saved }: FunnelCounts): FunnelStep[] {
  const step = (label: string, count: number, previous: number): FunnelStep => ({
    label, count, ofSignups: percent(count, signedUp), ofPrevious: percent(count, previous),
  });
  return [
    step("Signed up", signedUp, signedUp),
    step("Generated at least once", generated, signedUp),
    step("Generated and saved a trip", saved, generated),
  ];
}

// ─── Daily buckets (UTC) ──────────────────────────────────────────────────────

export function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Midnight UTC of the first of the `count` calendar days that end today. */
export function utcDaysStart(now: Date, count: number): Date {
  return new Date(Date.parse(utcDayKey(now)) - (count - 1) * DAY_MS);
}

/** One row per calendar day, oldest first; days without data get `empty`. */
export function fillDays<T extends object>(rows: (T & { day: string })[], now: Date, count: number, empty: T): (T & { day: string })[] {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const first = utcDaysStart(now, count).getTime();
  return Array.from({ length: count }, (_, i) => {
    const day = utcDayKey(new Date(first + i * DAY_MS));
    return byDay.get(day) ?? { ...empty, day };
  });
}

// ─── Numbers and money ────────────────────────────────────────────────────────

/** null (shown as "—") rather than 0% when there is nothing to divide by. */
export function percent(part: number, whole: number): number | null {
  return whole > 0 ? (part / whole) * 100 : null;
}

export function average(total: number, count: number): number | null {
  return count > 0 ? total / count : null;
}

export function formatPercent(value: number | null): string {
  return value === null ? "—" : `${value.toFixed(1)}%`;
}

export function formatCount(value: number): string {
  return value.toLocaleString("en-US");
}

export function formatUsd(value: number | null, decimals = 2): string {
  if (value === null) return "—";
  const digits = Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  return `${value < 0 && /[1-9]/.test(digits) ? "-" : ""}$${digits}`;
}

/** Stripe amounts are in the currency's minor unit (cents for USD, whole yen for JPY). */
export function formatMinor(minor: number, currency: string): string {
  const format = new Intl.NumberFormat("en-US", { style: "currency", currency: currency.toUpperCase() });
  return format.format(minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
}

// ─── Dates and text ───────────────────────────────────────────────────────────

export function formatDate(date: Date | null | undefined): string {
  return date
    ? date.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
    : "—";
}

/** UTC, Pacific and Eastern, each with its own local date so cross-midnight shifts display correctly. */
export function timeZoneRows(date: Date): { label: string; datetime: string }[] {
  const row = (timeZone: string, fallback: string) => {
    const label =
      new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "short" })
        .formatToParts(date)
        .find((p) => p.type === "timeZoneName")?.value ?? fallback;
    const day = date.toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric", timeZone });
    const time = date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone });
    return { label, datetime: `${day}, ${time}` };
  };
  return [row("UTC", "UTC"), row("America/Los_Angeles", "PT"), row("America/New_York", "ET")];
}

export function excerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

// ─── Feed health ──────────────────────────────────────────────────────────────

export type FeedRow = {
  feed: string;
  lastStatus: string | null;
  lastRunAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
};

export type FeedSummary = { source: string; feeds: number; failing: number; lastRunAt: Date | null; lastSuccessAt: Date | null };

/** Groups "fcdo:japan"-style feeds by source; `failing` lists the feeds whose last run errored. */
export function summariseFeeds(rows: FeedRow[]): { sources: FeedSummary[]; failing: FeedRow[] } {
  const sources = new Map<string, FeedSummary>();
  for (const row of rows) {
    const source = row.feed.split(":")[0];
    const s = sources.get(source) ?? { source, feeds: 0, failing: 0, lastRunAt: null, lastSuccessAt: null };
    s.feeds++;
    if (row.lastStatus === "error") s.failing++;
    s.lastRunAt = latestDate(s.lastRunAt, row.lastRunAt);
    s.lastSuccessAt = latestDate(s.lastSuccessAt, row.lastSuccessAt);
    sources.set(source, s);
  }
  return {
    sources: Array.from(sources.values()).sort((a, b) => a.source.localeCompare(b.source)),
    failing: rows.filter((r) => r.lastStatus === "error"),
  };
}

// ─── Sections ─────────────────────────────────────────────────────────────────

export type Section<T> = { ok: true; data: T } | { ok: false };

/**
 * Runs page sections at most `max` at a time (each section queries sequentially, so this also caps
 * pooled database connections). A failing section is reported and returned as { ok: false }, never thrown.
 */
export function createSectionRunner(max: number, report: (name: string, error: unknown) => void) {
  let active = 0;
  const waiting: (() => void)[] = [];

  return async function section<T>(name: string, load: () => Promise<T>): Promise<Section<T>> {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve)); // the finishing section hands over its slot
    try {
      return { ok: true, data: await load() };
    } catch (error) {
      report(name, error);
      return { ok: false };
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
