import { AdminShell, BarChart, Block, DataTable, Empty, Stat, StatGrid } from "@/components/admin/ui";
import {
  formatCount, formatPercent, formatUsd, funnelSteps, periodLabel, type Period, type Section,
} from "@/lib/admin/model";
import type {
  loadActiveUsers, loadAudience, loadDailyGenerations, loadDailySignups, loadFunnel, loadGenerationStats,
  loadTopDestinations, loadUserTotals,
} from "@/lib/admin/queries";

type Data<F extends (...args: never[]) => unknown> = Section<Awaited<ReturnType<F>>>;

export type OverviewViewProps = {
  period: Period;
  users: Data<typeof loadUserTotals>;
  active: Data<typeof loadActiveUsers>;
  generations: Data<typeof loadGenerationStats>;
  savedTrips: Section<number>;
  dailyGenerations: Data<typeof loadDailyGenerations>;
  dailySignups: Data<typeof loadDailySignups>;
  funnel: Data<typeof loadFunnel>;
  audience: Data<typeof loadAudience>;
  destinations: Data<typeof loadTopDestinations>;
};

function Destinations({ rows, what }: { rows: { destination: string; count: number }[]; what: string }) {
  if (rows.length === 0) return <Empty title={`No ${what.toLowerCase()} yet`} />;
  return (
    <DataTable
      columns={[{ label: "Destination" }, { label: what, align: "right" }]}
      rows={rows.map((r) => ({
        key: r.destination,
        cells: [<span key="d" className="whitespace-normal break-words">{r.destination}</span>, formatCount(r.count)],
      }))}
    />
  );
}

export default function OverviewView(props: OverviewViewProps) {
  const within = periodLabel(props.period);
  return (
    <AdminShell tab="overview" title="Overview" period={props.period}>
      <Block title="Users" result={props.users}>
        {(u) => (
          <StatGrid>
            <Stat label="Total users" value={formatCount(u.total)} hint="Accounts today" />
            <Stat label="New users" value={formatCount(u.added)} hint={`Signed up, ${within}`} />
            <Stat label="Premium users" value={formatCount(u.premium)} hint="Active subscription today" />
          </StatGrid>
        )}
      </Block>

      <Block
        title="Active users"
        note="Activity, not logins: signed-in users with a generation attempt or a saved trip in the window."
        result={props.active}
      >
        {(a) => (
          <StatGrid>
            <Stat label="DAU" value={formatCount(a.dau)} hint="Last 24 hours" />
            <Stat label="WAU" value={formatCount(a.wau)} hint="Last 7 days" />
            <Stat label="MAU" value={formatCount(a.mau)} hint="Last 30 days" />
          </StatGrid>
        )}
      </Block>

      <Block title="Generations and cost" note={`Every attempt, failed ones included · ${within}`} result={props.generations}>
        {(g) => (
          <StatGrid>
            <Stat label="Generations" value={formatCount(g.count)} hint={`${formatCount(g.failed)} failed`} />
            <Stat label="Success rate" value={formatPercent(g.successRate)} hint={`${formatCount(g.succeeded)} succeeded`} />
            <Stat label="Total cost" value={formatUsd(g.totalCost)} hint="Model and Places" />
            <Stat label="Avg cost" value={formatUsd(g.averageCost, 4)} hint="Per generation" />
            <Stat label="Cache hit rate" value={formatPercent(g.cacheHitRate)} hint="Place lookups" />
            <Stat
              label="Saved trips"
              value={props.savedTrips.ok ? formatCount(props.savedTrips.data) : "—"}
              hint={props.savedTrips.ok ? `Saved, ${within}` : "Could not be loaded"}
            />
          </StatGrid>
        )}
      </Block>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        <Block title="Generations per day" note="Last 30 days" result={props.dailyGenerations}>
          {(days) => (
            <BarChart
              label="Generations per day"
              series={[{ label: "Succeeded", className: "bg-emerald-accent" }, { label: "Failed", className: "bg-burnt-orange" }]}
              days={days.map((d) => ({ day: d.day, values: [d.ok, d.failed] }))}
              format={formatCount}
            />
          )}
        </Block>
        <Block title="New users per day" note="Last 30 days" result={props.dailySignups}>
          {(days) => (
            <BarChart
              label="New users per day"
              series={[{ label: "New users", className: "bg-ink" }]}
              days={days.map((d) => ({ day: d.day, values: [d.count] }))}
              format={formatCount}
            />
          )}
        </Block>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        <Block title="Engagement funnel" note={`Users who signed up, ${within}`} result={props.funnel}>
          {(f) => f.signedUp === 0 ? <Empty title="No sign-ups in this period" /> : (
            <>
              <ol className="border border-ink/10 divide-y divide-ink/10">
                {funnelSteps(f).map((step, i) => (
                  <li key={step.label} className="px-3 py-3 font-sans text-xs">
                    <div className="flex justify-between gap-3">
                      <span className="text-ink">{step.label}</span>
                      <span className="text-ink tabular-nums">
                        {formatCount(step.count)}
                        <span className="text-ink-light"> &middot; {formatPercent(step.ofSignups)} of sign-ups</span>
                      </span>
                    </div>
                    <div aria-hidden="true" className="h-2 bg-paper-dark mt-2">
                      <div className="h-2 bg-ink" style={{ width: `${step.ofSignups ?? 0}%` }} />
                    </div>
                    {i > 0 && <p className="text-ink-light mt-1">{formatPercent(step.ofPrevious)} of the step above</p>}
                  </li>
                ))}
              </ol>
              {f.savedOnly > 0 && (
                <p className="font-sans text-xs text-ink-light mt-2">
                  Not counted above: {formatCount(f.savedOnly)} saved a trip without a signed-in generation (for example, planned as a guest).
                </p>
              )}
            </>
          )}
        </Block>

        <Block title="Guest and signed-in share" note={`Generation attempts, ${within}`} result={props.audience}>
          {(a) => a.total === 0 ? <Empty title="No generations in this period" /> : (
            <>
              <StatGrid narrow>
                <Stat label="Guest" value={formatPercent(a.guestShare)} hint={`${formatCount(a.guest)} attempts`} />
                <Stat label="Signed in" value={formatCount(a.signedIn)} hint="Attempts" />
                <Stat label="Deleted accounts" value={formatCount(a.deleted)} hint="Attempts" />
              </StatGrid>
              <p className="font-sans text-xs text-ink-light mt-2">
                Logs of deleted accounts are made anonymous after 31 days, and from then on count as guest.
              </p>
            </>
          )}
        </Block>
      </div>

      <Block title="Top destinations" note={within} result={props.destinations}>
        {(d) => (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="min-w-0"><Destinations rows={d.byGenerations} what="Generations" /></div>
            <div className="min-w-0"><Destinations rows={d.byTrips} what="Saved trips" /></div>
          </div>
        )}
      </Block>
    </AdminShell>
  );
}
