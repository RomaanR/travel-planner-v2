// Shared building blocks of the admin dashboard. Server components, plain props, no data access.
import Link from "next/link";
import type { ReactNode } from "react";
import { PERIODS, type Period, type Section } from "@/lib/admin/model";

const TABS = [
  { key: "overview",   label: "Overview",   href: "/admin/metrics" },
  { key: "users",      label: "Users",      href: "/admin/users" },
  { key: "costs",      label: "Costs",      href: "/admin/costs" },
  { key: "revenue",    label: "Revenue",    href: "/admin/revenue" },
  { key: "traffic",    label: "Traffic",    href: "/admin/traffic" },
  { key: "operations", label: "Operations", href: "/admin/operations" },
] as const;

export type AdminTab = (typeof TABS)[number]["key"];

const FOCUS = "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink";

/** The other tabs choose among PERIODS; a page with its own choices (Traffic) passes all three of period, periods and param. */
type PeriodChoice =
  | { period?: Period; periods?: undefined; param?: undefined }
  | { period: string; periods: readonly { value: string; label: string }[]; param: string };

/**
 * Header, tab bar and (when `period` is given) the period selector. A custom choice (Traffic) is not carried
 * to the other tabs, which only know `period`.
 */
export function AdminShell({ tab, title, children, ...choice }: { tab: AdminTab; title: string; children: ReactNode } & PeriodChoice) {
  const { period } = choice;
  const periods: readonly { value: string; label: string }[] = choice.periods ?? PERIODS;
  const param = choice.param ?? "period";
  const current = TABS.find((t) => t.key === tab)!;
  const query = period && param === "period" ? `?period=${period}` : "";
  return (
    <div className="min-h-screen bg-paper">
      <header className="border-b border-ink/10 px-4 md:px-10 pt-6">
        <p className="micro-copy text-ink-light mb-1">Admin &middot; TravalBee</p>
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 mb-4">
          <h1 className="font-serif italic text-4xl md:text-5xl text-ink leading-none">{title}</h1>
          {period && (
            <nav aria-label="Period" className="flex border border-ink/20">
              {periods.map((p) => (
                <Link
                  key={p.value}
                  href={`${current.href}?${param}=${p.value}`}
                  aria-current={p.value === period ? "page" : undefined}
                  className={`micro-copy px-3 py-2 ${FOCUS} ${p.value === period ? "bg-ink text-paper" : "text-ink-light hover:text-ink"}`}
                >
                  {p.label}
                </Link>
              ))}
            </nav>
          )}
        </div>
        <nav aria-label="Admin sections" className="flex flex-wrap gap-x-6">
          {TABS.map((t) => (
            <Link
              key={t.key}
              href={`${t.href}${query}`}
              aria-current={t.key === tab ? "page" : undefined}
              className={`micro-copy whitespace-nowrap py-2 border-b-2 ${FOCUS} ${
                t.key === tab ? "border-burnt-orange text-ink" : "border-transparent text-ink-light hover:text-ink"
              }`}
            >
              {t.label}
            </Link>
          ))}
        </nav>
      </header>
      <main className="px-4 md:px-10 py-8 space-y-10 motion-safe:animate-fade-in-up [animation-fill-mode:both]">{children}</main>
    </div>
  );
}

/** A titled block that shows an inline error instead of its content when its query failed. */
export function Block<T>({ title, note, result, children }: {
  title: string;
  note?: string;
  result: Section<T>;
  children: (data: T) => ReactNode;
}) {
  return (
    <section className="min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 mb-3">
        <h2 className="micro-copy text-ink">{title}</h2>
        {note && <p className="font-sans text-xs text-ink-light">{note}</p>}
      </div>
      {result.ok ? (
        children(result.data)
      ) : (
        <p role="alert" className="border border-burnt-orange/40 px-4 py-3 font-sans text-sm text-burnt-orange">
          This section could not be loaded. Reload the page to try again.
        </p>
      )}
    </section>
  );
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="border border-ink/10 px-4 py-8 text-center">
      <p className="font-serif italic text-2xl text-ink-light">{title}</p>
      {hint && <p className="font-sans text-xs text-ink-light mt-1">{hint}</p>}
    </div>
  );
}

/** `narrow` is for a grid inside a half-width column. */
export function StatGrid({ children, narrow = false }: { children: ReactNode; narrow?: boolean }) {
  // Hairlines come from each cell's ring, so a part-filled last row leaves no grey blocks.
  return <dl className={`grid grid-cols-2 sm:grid-cols-3 gap-px p-px ${narrow ? "" : "lg:grid-cols-4 xl:grid-cols-6"}`}>{children}</dl>;
}

const TONES = { ink: "text-ink", good: "text-emerald-accent", warn: "text-burnt-orange" };

export function Stat({ label, value, hint, tone = "ink" }: { label: string; value: string; hint?: string; tone?: keyof typeof TONES }) {
  return (
    <div className="ring-1 ring-ink/10 px-3 py-4 md:px-4 min-w-0">
      <dt className="micro-copy text-ink-light">{label}</dt>
      <dd className={`font-serif italic text-3xl leading-none mt-2 break-words ${TONES[tone]}`}>{value}</dd>
      {hint && <dd className="font-sans text-xs text-ink-light mt-1">{hint}</dd>}
    </div>
  );
}

export type Column = { label: string; align?: "right" };

/** Scrolls sideways on narrow screens; `scroll` also caps the height and keeps the header in view. */
export function DataTable({ columns, rows, scroll = false }: {
  columns: Column[];
  rows: { key: string; cells: ReactNode[] }[];
  scroll?: boolean;
}) {
  return (
    <div tabIndex={0} className={`border border-ink/10 overflow-x-auto ${scroll ? "max-h-[32rem] overflow-y-auto" : ""} ${FOCUS}`}>
      <table className="w-full border-collapse font-sans text-xs">
        <thead className={scroll ? "sticky top-0" : ""}>
          <tr className="bg-paper-dark">
            {columns.map((c) => (
              <th key={c.label} scope="col" className={`micro-copy font-bold text-ink-light whitespace-nowrap px-3 py-2 ${c.align === "right" ? "text-right" : "text-left"}`}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className="border-t border-ink/10 even:bg-paper-dark/40 align-top">
              {row.cells.map((cell, i) => (
                <td key={columns[i].label} className={`px-3 py-2 whitespace-nowrap text-ink ${columns[i].align === "right" ? "text-right tabular-nums" : ""}`}>
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Badge({ children, tone = "ink" }: { children: ReactNode; tone?: keyof typeof TONES }) {
  return <span className={`micro-copy border border-current px-1.5 py-0.5 ${TONES[tone]}`}>{children}</span>;
}

export type Series = { label: string; className: string };

/** Stacked per-day bars in plain HTML. Each day carries one value per series. */
export function BarChart({ label, series, days, format }: {
  label: string;
  series: Series[];
  days: { day: string; values: number[] }[];
  format: (value: number) => string;
}) {
  const totals = days.map((d) => d.values.reduce((a, b) => a + b, 0));
  const max = Math.max(0, ...totals);
  const sums = series.map((s, i) => `${s.label} ${format(days.reduce((n, d) => n + d.values[i], 0))}`);
  const shortDay = (day: string) => new Date(day).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

  if (max === 0) return <Empty title="Nothing in the last 30 days" />;

  return (
    <figure className="border border-ink/10 px-3 py-3">
      <figcaption className="flex flex-wrap justify-between gap-2 font-sans text-xs text-ink-light mb-2">
        <span className="flex flex-wrap gap-x-4">
          {series.map((s, i) => (
            <span key={s.label} className="flex items-center gap-1.5">
              <span aria-hidden="true" className={`w-2 h-2 ${s.className}`} />
              {sums[i]}
            </span>
          ))}
        </span>
        <span>Peak day {format(max)}</span>
      </figcaption>
      <div role="img" aria-label={`${label}, last ${days.length} days: ${sums.join(", ")}`} className="flex items-stretch gap-px h-32 border-b border-ink/20">
        {days.map((d, i) => (
          <div
            key={d.day}
            title={`${shortDay(d.day)}: ${series.map((s, j) => `${s.label} ${format(d.values[j])}`).join(", ")}`}
            className="flex-1 min-w-0 flex flex-col-reverse hover:bg-ink/5"
          >
            {totals[i] > 0 && d.values.map((v, j) => (
              <div key={series[j].label} className={series[j].className} style={{ height: `${(v / max) * 100}%` }} />
            ))}
          </div>
        ))}
      </div>
      <div className="flex justify-between font-sans text-xs text-ink-light mt-1">
        <span>{shortDay(days[0].day)}</span>
        <span>{shortDay(days[days.length - 1].day)} (UTC)</span>
      </div>
    </figure>
  );
}
