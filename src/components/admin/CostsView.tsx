import { AdminShell, Badge, BarChart, Block, DataTable, Empty, Stat, StatGrid, type Column } from "@/components/admin/ui";
import {
  average, formatCount, formatDate, formatPercent, formatUsd, periodLabel, shortId, timeZoneRows,
  type Period, type Section,
} from "@/lib/admin/model";
import type {
  loadCostByModel, loadDailyGenerations, loadExpensiveGenerations, loadGenerationLog, loadGenerationStats,
} from "@/lib/admin/queries";

type Log = Awaited<ReturnType<typeof loadGenerationLog>>[number];

export type CostsViewProps = {
  period: Period;
  generations: Section<Awaited<ReturnType<typeof loadGenerationStats>>>;
  daily: Section<Awaited<ReturnType<typeof loadDailyGenerations>>>;
  models: Section<Awaited<ReturnType<typeof loadCostByModel>>>;
  expensive: Section<Awaited<ReturnType<typeof loadExpensiveGenerations>>>;
  log: Section<Log[]>;
};

function costColour(total: number): string {
  if (total < 0.15) return "text-emerald-accent"; // cache doing its job
  if (total > 0.5) return "text-burnt-orange";    // cold cache / first generation
  return "text-ink";
}

const userCell = (userId: string | null) =>
  userId ? <span className="font-mono">{shortId(userId)}</span> : <span className="text-ink-light">anon</span>;

const statusCell = (log: Log) =>
  log.success ? (
    <Badge tone="good">Done</Badge>
  ) : (
    <span title={log.errorType ?? "unknown"}>
      <Badge tone="warn">{log.errorType === "max_tokens" ? "Truncated" : "Failed"}</Badge>
    </span>
  );

const costCell = (total: number) => <span className={`font-bold ${costColour(total)}`}>{formatUsd(total, 4)}</span>;

const EXPENSIVE_COLUMNS: Column[] = [
  { label: "Date (UTC)" }, { label: "Destination" }, { label: "User" }, { label: "Total", align: "right" }, { label: "Status" },
];

const LOG_COLUMNS: Column[] = [
  { label: "Date" }, { label: "Destination" }, { label: "User" }, { label: "Tokens in / out / think", align: "right" },
  { label: "Model cost", align: "right" }, { label: "Places cost", align: "right" }, { label: "Total", align: "right" },
  { label: "Cache", align: "right" }, { label: "Status" },
];

export default function CostsView({ period, generations, daily, models, expensive, log }: CostsViewProps) {
  const within = periodLabel(period);
  return (
    <AdminShell tab="costs" title="Costs" period={period}>
      <Block title="Cost performance" note={`Every attempt, failed ones included · ${within}`} result={generations}>
        {(g) => (
          <>
            <StatGrid>
              <Stat label="Total cost" value={formatUsd(g.totalCost)} />
              <Stat label="Model cost" value={formatUsd(g.modelCost)} hint={`${formatUsd(average(g.modelCost, g.count), 4)} per generation`} />
              <Stat label="Places cost" value={formatUsd(g.placesCost)} hint={`${formatUsd(average(g.placesCost, g.count), 4)} per generation`} />
              <Stat label="Avg cost" value={formatUsd(g.averageCost, 4)} hint="Per generation" />
              <Stat label="Generations" value={formatCount(g.count)} />
              <Stat label="Cache hit rate" value={formatPercent(g.cacheHitRate)} hint="Place lookups" />
            </StatGrid>
            <p className="font-sans text-xs text-ink-light mt-2">
              Tokens: {formatCount(g.inputTokens)} in &middot; {formatCount(g.outputTokens)} out
              {g.thinkingTokens > 0 && <> &middot; {formatCount(g.thinkingTokens)} thinking</>}.
              Costs are estimates at list price, recorded when each generation ran.
            </p>
          </>
        )}
      </Block>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
        <Block title="Cost per day" note="Last 30 days" result={daily}>
          {(days) => (
            <BarChart
              label="Cost per day"
              series={[{ label: "Total", className: "bg-ink" }]}
              days={days.map((d) => ({ day: d.day, values: [d.cost] }))}
              format={formatUsd}
            />
          )}
        </Block>
        <Block title="Model used" note={within} result={models}>
          {(rows) => rows.length === 0 ? <Empty title="No generations in this period" /> : (
            <DataTable
              columns={[{ label: "Model" }, { label: "Generations", align: "right" }, { label: "Total", align: "right" }, { label: "Average", align: "right" }]}
              rows={rows.map((m) => ({
                key: m.model ?? "",
                cells: [m.model ?? "Not recorded", formatCount(m.count), formatUsd(m.totalCost), formatUsd(m.averageCost, 4)],
              }))}
            />
          )}
        </Block>
      </div>

      <Block title="Most expensive generations" note={`Top 10, ${within}`} result={expensive}>
        {(rows) => rows.length === 0 ? <Empty title="No generations in this period" /> : (
          <DataTable
            columns={EXPENSIVE_COLUMNS}
            rows={rows.map((l) => ({
              key: l.id,
              cells: [formatDate(l.createdAt), l.destination, userCell(l.userId), costCell(l.totalCost), statusCell(l)],
            }))}
          />
        )}
      </Block>

      <Block title="Generation log" note={`Newest first, up to 200, ${within}`} result={log}>
        {(rows) => rows.length === 0 ? <Empty title="No generations recorded yet" hint="Generate an itinerary to see cost data here." /> : (
          <DataTable
            scroll
            columns={LOG_COLUMNS}
            rows={rows.map((l) => ({
              key: l.id,
              cells: [
                <div key="date" className="text-ink-light">
                  {timeZoneRows(l.createdAt).map((r) => <div key={r.label}>{r.datetime} {r.label}</div>)}
                </div>,
                l.destination,
                userCell(l.userId),
                `${formatCount(l.inputTokens)} / ${formatCount(l.outputTokens)}${l.thinkingTokens > 0 ? ` / ${formatCount(l.thinkingTokens)}` : ""}`,
                formatUsd(l.aiCost, 4),
                formatUsd(l.googleCost, 4),
                costCell(l.totalCost),
                `${l.cacheHits}/${l.cacheHits + l.cacheMisses}`,
                statusCell(l),
              ],
            }))}
          />
        )}
      </Block>
    </AdminShell>
  );
}
