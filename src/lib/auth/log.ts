// Structured warn log for the auth library. Same one-line JSON shape as src/lib/log.ts, written
// inline because the scripts/ tests and the Edge middleware cannot load that file. Fields must never
// carry tokens, passwords, codes or raw emails.
//
// Throttled per (event, cause) so a flood of bad requests cannot flood the log, but a new kind of
// failure still shows at once. Suppressed repeats are counted and reported with the next line that
// is written (`suppressed`), so attack volume stays visible.

export type AuthLogger = (name: string, fields?: Record<string, unknown>) => void;

const THROTTLE_MS = 60_000;
const MAX_TRACKED = 200;

export function createThrottledLogger(write: (line: string) => void, now: () => number = Date.now, level: "warn" | "error" = "warn"): AuthLogger {
  const seen = new Map<string, { last: number; suppressed: number }>();
  return (name, fields = {}) => {
    const t = now();
    const key = `${name}:${String(fields.cause ?? "")}`;
    const entry = seen.get(key);
    if (entry && t - entry.last < THROTTLE_MS) {
      entry.suppressed++;
      return;
    }
    // `cause` values can come from outside (error names), so the table is bounded.
    if (!entry && seen.size >= MAX_TRACKED) seen.clear();
    const suppressed = entry?.suppressed ?? 0;
    seen.set(key, { last: t, suppressed: 0 });
    write(JSON.stringify({ ...fields, ...(suppressed > 0 ? { suppressed } : {}), level, msg: name, name, ts: new Date(t).toISOString() }));
  };
}

export const authWarn: AuthLogger = createThrottledLogger((line) => console.log(line));

/** Same throttling, error level: for misconfiguration that needs someone to act (alarms can filter on level). */
export const authError: AuthLogger = createThrottledLogger((line) => console.log(line), Date.now, "error");
