import { AdminShell, Badge, Block, DataTable, Empty, Stat, StatGrid } from "@/components/admin/ui";
import { excerpt, formatCount, formatDate, type Section } from "@/lib/admin/model";
import type { loadAdvisoryChanges, loadFeeds, loadNews, loadPlaceCache, loadSupport } from "@/lib/admin/queries";
import { countryByCode } from "@/lib/news/countries";

type Data<F extends (...args: never[]) => unknown> = Section<Awaited<ReturnType<F>>>;

export type OperationsViewProps = {
  support: Data<typeof loadSupport>;
  news: Data<typeof loadNews>;
  feeds: Data<typeof loadFeeds>;
  advisories: Data<typeof loadAdvisoryChanges>;
  cache: Data<typeof loadPlaceCache>;
};

const wrap = (text: string) => <span className="block min-w-[16rem] whitespace-normal break-words">{text}</span>;

export default function OperationsView({ support, news, feeds, advisories, cache }: OperationsViewProps) {
  return (
    <AdminShell tab="operations" title="Operations">
      <Block title="Support" note="Latest 20 open tickets" result={support}>
        {(s) => (
          <>
            <StatGrid>
              <Stat label="Open tickets" value={formatCount(s.open)} tone={s.open > 0 ? "warn" : "ink"} />
              <Stat label="Resolved" value={formatCount(s.resolved)} />
            </StatGrid>
            <div className="mt-4">
              {s.latest.length === 0 ? <Empty title="No open tickets" /> : (
                <DataTable
                  scroll
                  columns={[{ label: "Received (UTC)" }, { label: "From" }, { label: "Message" }]}
                  rows={s.latest.map((t) => ({
                    key: t.id,
                    cells: [
                      formatDate(t.createdAt),
                      <a key="from" href={`mailto:${encodeURIComponent(t.email).replace("%40", "@")}`} className="underline underline-offset-2 hover:text-burnt-orange">{t.email}</a>,
                      wrap(excerpt(t.message, 160)),
                    ],
                  }))}
                />
              )}
            </div>
          </>
        )}
      </Block>

      <Block title="Travel news" result={news}>
        {(n) => (
          <>
            <StatGrid>
              <Stat label="Published" value={formatCount(n.published)} />
              <Stat label="Hidden" value={formatCount(n.hidden)} />
            </StatGrid>
            <div className="mt-4">
              {n.latest.length === 0 ? <Empty title="No news published yet" /> : (
                <DataTable
                  columns={[{ label: "Date (UTC)" }, { label: "Source" }, { label: "Latest published" }]}
                  rows={n.latest.map((i) => ({ key: i.id, cells: [formatDate(i.publishedAt), i.source, wrap(i.title)] }))}
                />
              )}
            </div>
          </>
        )}
      </Block>

      <Block title="Feed health" note="One row per source, from the daily ingest" result={feeds}>
        {(f) => f.sources.length === 0 ? <Empty title="No feed has run yet" /> : (
          <div className="space-y-4">
            <DataTable
              columns={[{ label: "Source" }, { label: "Feeds", align: "right" }, { label: "Failing", align: "right" }, { label: "Last run (UTC)" }, { label: "Last success (UTC)" }]}
              rows={f.sources.map((s) => ({
                key: s.source,
                cells: [
                  s.source,
                  formatCount(s.feeds),
                  s.failing > 0 ? <Badge key="f" tone="warn">{s.failing}</Badge> : "0",
                  formatDate(s.lastRunAt),
                  formatDate(s.lastSuccessAt),
                ],
              }))}
            />
            {f.failing.length > 0 && (
              <DataTable
                scroll
                columns={[{ label: "Failing feed" }, { label: "Last success (UTC)" }, { label: "Error" }]}
                rows={f.failing.map((r) => ({ key: r.feed, cells: [r.feed, formatDate(r.lastSuccessAt), wrap(r.lastError ?? "Unknown")] }))}
              />
            )}
          </div>
        )}
      </Block>

      <Block title="Advisory level changes" note="Latest 15" result={advisories}>
        {(a) => a.latest.length === 0 ? <Empty title="No level changes recorded" /> : (
          <>
            <p className="font-sans text-xs text-ink-light mb-2">{formatCount(a.recentCount)} in the last 30 days</p>
            <DataTable
              columns={[{ label: "Date (UTC)" }, { label: "Country" }, { label: "Change" }]}
              rows={a.latest.map((c) => ({
                key: c.id,
                cells: [
                  formatDate(c.changedAt),
                  countryByCode(c.countryCode)?.name ?? c.countryCode,
                  <Badge key="c" tone={c.toLevel > c.fromLevel ? "warn" : "good"}>Level {c.fromLevel} to {c.toLevel}</Badge>,
                ],
              }))}
            />
          </>
        )}
      </Block>

      <Block title="Place cache" result={cache}>
        {(c) => (
          <StatGrid>
            <Stat label="Cached places" value={formatCount(c.count)} />
            <Stat label="Oldest data" value={formatDate(c.oldestFetch)} hint="First fetched" />
            <Stat label="Oldest untouched" value={formatDate(c.oldestUse)} hint="Removed after 90 days" />
          </StatGrid>
        )}
      </Block>
    </AdminShell>
  );
}
