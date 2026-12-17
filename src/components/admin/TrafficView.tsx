import type { ReactNode } from "react";
import { AdminShell, Block, Empty, Stat, StatGrid } from "@/components/admin/ui";
import { formatCount, formatPercent, percent, type Section } from "@/lib/admin/model";
import {
  NO_COMPARISON_NOTE, RANGES, changePercent, countryName, flagEmoji, formatChange, sharePercent, viewsPerVisitor, type Range, type RangeWindow,
} from "@/lib/admin/trafficModel";
import type { Breakdowns, BreakdownRow, SourceRow, loadConversions, loadDailyTraffic, loadTrafficTotals } from "@/lib/admin/trafficQueries";

export type TrafficData = Awaited<ReturnType<typeof loadTrafficTotals>> & Awaited<ReturnType<typeof loadConversions>>;

export type TrafficViewProps = {
  range: Range;
  win: RangeWindow;
  totals: Section<TrafficData>;
  daily: Section<Awaited<ReturnType<typeof loadDailyTraffic>>>;
  breakdowns: Section<Breakdowns>;
  sources: Section<{ sources: SourceRow[]; campaigns: SourceRow[] }>;
};

const shortDay = (day: string) => new Date(day).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

export default function TrafficView({ range, win, totals, daily, breakdowns, sources }: TrafficViewProps) {
  // The shares are of everyone seen in the range; without the totals, of what the list itself adds up to.
  const visitors = totals.ok ? totals.data.current.visitors : null;
  const noVisits = totals.ok && totals.data.current.views === 0;
  const neverAny = totals.ok && noVisits && totals.data.previous.views === 0;
  const emptyTitle = neverAny ? "No visits recorded yet" : "No visits in this range";
  const emptyHint = neverAny ? "Visits appear a few seconds after someone opens the site." : undefined;

  return (
    <AdminShell tab="traffic" title="Traffic" period={range} periods={RANGES} param="range">
      <Block
        title="Visitors"
        note={`${win.days === 1 ? "Today" : `Last ${win.days} days`} (UTC)${win.comparable ? `, compared with ${win.previousLabel}` : `. Page views are kept 90 days, so there is no period to compare with`}. Unique visitors are counted per day, so a range adds up each day's visitors.`}
        result={totals}
      >
        {(t) => {
          const perVisitor = viewsPerVisitor(t.current.views, t.current.visitors);
          const prevPerVisitor = viewsPerVisitor(t.previous.views, t.previous.visitors);
          const versus = (current: number, previous: number, comparable = true) => {
            if (!comparable) return NO_COMPARISON_NOTE;
            const change = changePercent(current, previous);
            return change === null ? `No data for ${win.previousLabel}` : `${formatChange(change)} vs ${win.previousLabel}`;
          };
          return (
            <>
              <StatGrid>
                <Stat label="Unique visitors" value={formatCount(t.current.visitors)} hint={versus(t.current.visitors, t.previous.visitors, win.comparable)} />
                <Stat label="Page views" value={formatCount(t.current.views)} hint={versus(t.current.views, t.previous.views, win.comparable)} />
                <Stat
                  label="Views per visitor"
                  value={perVisitor === null ? "—" : perVisitor.toFixed(2)}
                  hint={!win.comparable ? NO_COMPARISON_NOTE : perVisitor !== null && prevPerVisitor !== null ? versus(perVisitor, prevPerVisitor) : "Per daily visitor"}
                />
                <Stat label="Live now" value={formatCount(t.live)} hint="Visitors in the last 5 minutes" tone={t.live > 0 ? "good" : "ink"} />
                <Stat label="Sign-ups" value={formatCount(t.signups)} hint={versus(t.signups, t.prevSignups)} />
                <Stat label="Trips saved" value={formatCount(t.trips)} hint={versus(t.trips, t.prevTrips)} />
              </StatGrid>
              <p className="font-sans text-sm text-ink mt-4">
                <span className="micro-copy text-ink-light mr-3">Conversion</span>
                {formatCount(t.current.visitors)} visitors
                <Arrow />
                {formatCount(t.signups)} sign-ups <span className="text-ink-light">({formatPercent(percent(t.signups, t.current.visitors))})</span>
                <Arrow />
                {formatCount(t.trips)} trips saved <span className="text-ink-light">({formatPercent(percent(t.trips, t.signups))} of sign-ups)</span>
              </p>
              <p className="font-sans text-xs text-ink-light mt-1">
                Counts for the same period, not one group followed through. Visitors are counted per day, so they run higher than people; guests&apos; trips are not saved.
              </p>
            </>
          );
        }}
      </Block>

      {noVisits ? (
        <Empty title={emptyTitle} hint={emptyHint} />
      ) : (
        <>
          <Block title="Visitors and page views by day" result={daily}>
            {(days) => <DailyChart days={days} />}
          </Block>

          <Block title="Where visitors are" result={breakdowns}>
            {(b) => <RankList rows={b.countries.map((r) => countryRow(r))} total={visitors} empty="No countries yet" />}
          </Block>

          <div className="grid gap-10 lg:grid-cols-2">
            <Block title="Top pages" result={breakdowns}>
              {(b) => <RankList rows={b.pages.map((r) => ({ key: r.label, label: <span className="font-mono">{r.label}</span>, value: r.visitors, detail: `${formatCount(r.views)} views` }))} total={visitors} empty="No pages yet" />}
            </Block>
            <Block title="Traffic sources" note="By each visitor's first page of the day" result={sources}>
              {(s) => (
                <>
                  <RankList rows={s.sources.map((r) => ({ key: r.label, label: r.label, value: r.visitors }))} total={visitors} empty="No sources yet" />
                  {s.campaigns.length > 0 && (
                    <>
                      <h3 className="micro-copy text-ink-light mt-6 mb-1">Tagged campaigns</h3>
                      <RankList rows={s.campaigns.map((r) => ({ key: r.label, label: r.label, value: r.visitors }))} total={visitors} empty="" />
                    </>
                  )}
                </>
              )}
            </Block>
          </div>

          <div className="grid gap-10 lg:grid-cols-3">
            <Block title="Devices" result={breakdowns}>
              {(b) => <RankList rows={plain(b.devices, (label) => label[0].toUpperCase() + label.slice(1))} total={visitors} empty="No devices yet" />}
            </Block>
            <Block title="Browsers" result={breakdowns}>
              {(b) => <RankList rows={plain(b.browsers)} total={visitors} empty="No browsers yet" />}
            </Block>
            <Block title="Operating systems" result={breakdowns}>
              {(b) => <RankList rows={plain(b.systems)} total={visitors} empty="No systems yet" />}
            </Block>
          </div>
        </>
      )}
    </AdminShell>
  );
}

function Arrow() {
  return <span aria-hidden="true" className="mx-2 text-ink-light">&rarr;</span>;
}

type Rank = { key: string; label: ReactNode; value: number; detail?: string };

const plain = (rows: BreakdownRow[], name: (label: string) => string = (label) => label): Rank[] =>
  rows.map((r) => ({ key: r.label, label: name(r.label), value: r.visitors, detail: `${formatCount(r.views)} views` }));

function countryRow(r: BreakdownRow): Rank {
  const flag = flagEmoji(r.label);
  return {
    key: r.label,
    label: (
      <span>
        {flag && <span aria-hidden="true" className="mr-2">{flag}</span>}
        {countryName(r.label)}
      </span>
    ),
    value: r.visitors,
    detail: `${formatCount(r.views)} views`,
  };
}

/** Rows with a share bar each. `total` is the denominator for the share; when it is unknown, the sum of the rows. */
function RankList({ rows, total, empty }: { rows: Rank[]; total: number | null; empty: string }) {
  if (rows.length === 0) return empty ? <Empty title={empty} /> : null;
  const whole = total && total > 0 ? total : rows.reduce((n, r) => n + r.value, 0);
  return (
    <ol className="border border-ink/10 px-3 font-sans text-sm">
      {rows.map((r) => {
        const share = sharePercent(r.value, whole);
        return (
          <li key={r.key} className="py-2 border-t border-ink/10 first:border-t-0">
            <div className="flex items-baseline justify-between gap-4">
              <span className="min-w-0 truncate text-ink">{r.label}</span>
              <span className="shrink-0 tabular-nums text-ink">
                {formatCount(r.value)}
                <span className="text-ink-light"> &middot; {share.toFixed(share < 10 ? 1 : 0)}%</span>
              </span>
            </div>
            <div aria-hidden="true" className="mt-1 h-1 bg-ink/10">
              <div className="h-full bg-burnt-orange" style={{ width: `${share}%` }} />
            </div>
            {r.detail && <p className="font-sans text-xs text-ink-light mt-0.5">{r.detail}</p>}
          </li>
        );
      })}
    </ol>
  );
}

/** Two bars per day, plain HTML: page views behind (light), unique visitors in front (dark). */
function DailyChart({ days }: { days: { day: string; views: number; visitors: number }[] }) {
  const max = Math.max(0, ...days.map((d) => d.views));
  if (max === 0) return <Empty title="Nothing in this period" />;
  const totalViews = days.reduce((n, d) => n + d.views, 0);
  const totalVisitors = days.reduce((n, d) => n + d.visitors, 0);
  return (
    <figure className="border border-ink/10 px-3 py-3">
      <figcaption className="flex flex-wrap justify-between gap-2 font-sans text-xs text-ink-light mb-2">
        <span className="flex flex-wrap gap-x-4">
          <span className="flex items-center gap-1.5"><span aria-hidden="true" className="w-2 h-2 bg-ink" />Visitors {formatCount(totalVisitors)}</span>
          <span className="flex items-center gap-1.5"><span aria-hidden="true" className="w-2 h-2 bg-ink/25" />Page views {formatCount(totalViews)}</span>
        </span>
        <span>Peak day {formatCount(max)} views</span>
      </figcaption>
      <div
        role="img"
        aria-label={`Visitors and page views, last ${days.length} days: ${formatCount(totalVisitors)} visitors, ${formatCount(totalViews)} page views`}
        className="flex items-stretch gap-px h-32 border-b border-ink/20"
      >
        {days.map((d) => (
          <div
            key={d.day}
            title={`${shortDay(d.day)}: ${formatCount(d.visitors)} visitors, ${formatCount(d.views)} page views`}
            className="flex-1 min-w-0 flex items-end gap-px hover:bg-ink/5"
          >
            <div className="flex-1 bg-ink/25" style={{ height: `${(d.views / max) * 100}%` }} />
            <div className="flex-1 bg-ink" style={{ height: `${(d.visitors / max) * 100}%` }} />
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
