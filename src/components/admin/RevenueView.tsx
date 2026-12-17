import { AdminShell, Badge, Block, DataTable, Empty, Stat, StatGrid } from "@/components/admin/ui";
import {
  formatCount, formatDate, formatMinor, formatPercent, formatUsd, periodLabel, shortId, type Period, type Section,
} from "@/lib/admin/model";
import { CHECKOUT_UI_ENABLED } from "@/lib/checkout";
import type { loadBilling, loadRevenue } from "@/lib/admin/queries";

export type RevenueViewProps = {
  period: Period;
  revenue: Section<Awaited<ReturnType<typeof loadRevenue>>>;
  billing: Section<Awaited<ReturnType<typeof loadBilling>>>;
};

// Only while checkout is switched off; with it on, an empty period just means no payments yet.
const PAUSED = CHECKOUT_UI_ENABLED ? undefined : "Payments are currently paused, so zeros are expected.";

type Invoice = Awaited<ReturnType<typeof loadBilling>>["unpaid"][number];

function Invoices({ rows }: { rows: Invoice[] }) {
  return (
    <DataTable
      columns={[{ label: "Date (UTC)" }, { label: "Invoice" }, { label: "User" }, { label: "Amount", align: "right" }, { label: "Status" }]}
      rows={rows.map((i) => ({
        key: i.id,
        cells: [
          formatDate(i.paidAt ?? i.createdAt),
          <span key="id" className="font-mono">{shortId(i.id)}</span>,
          <span key="user" className="font-mono">{shortId(i.userId)}</span>,
          formatMinor(i.status === "paid" ? i.amountPaid : i.amountDue, i.currency),
          i.amountRefunded > 0 ? (
            <Badge key="s" tone="warn">Refunded {formatMinor(i.amountRefunded, i.currency)}</Badge>
          ) : (
            <Badge key="s" tone={i.status === "paid" ? "good" : "warn"}>{i.status}</Badge>
          ),
        ],
      }))}
    />
  );
}

function Statuses({ rows, what }: { rows: { status: string; count: number }[]; what: string }) {
  if (rows.length === 0) return <Empty title={`No ${what.toLowerCase()}s yet`} hint={PAUSED} />;
  return (
    <DataTable
      columns={[{ label: `${what} status` }, { label: "Count", align: "right" }]}
      rows={rows.map((r) => ({ key: r.status, cells: [r.status, formatCount(r.count)] }))}
    />
  );
}

export default function RevenueView({ period, revenue, billing }: RevenueViewProps) {
  const within = periodLabel(period);
  return (
    <AdminShell tab="revenue" title="Revenue and billing" period={period}>
      <Block title="Revenue and margin" note={`Paid invoices and Trip Passes net of refunds (lost disputes not deducted), USD · ${within}`} result={revenue}>
        {(r) => {
          const tone = r.grossProfit >= 0 ? "good" : "warn";
          const others = r.byCurrency.filter((c) => c.currency.toLowerCase() !== "usd");
          return (
            <>
              <StatGrid>
                <Stat label="Net revenue" value={formatUsd(r.netUsd)} />
                <Stat label="Paid invoices" value={formatCount(r.paidCount)} />
                <Stat label="Trip Passes" value={formatCount(r.passCount)} />
                <Stat label="Total cost" value={formatUsd(r.totalCost)} hint="Model and Places" />
                <Stat label="Gross profit" value={formatUsd(r.grossProfit)} tone={tone} />
                <Stat label="Profit margin" value={formatPercent(r.margin)} tone={r.margin === null ? "ink" : tone} />
              </StatGrid>
              {r.paidCount + r.passCount === 0 && <p className="font-sans text-xs text-ink-light mt-2">No payments in this period.{PAUSED && ` ${PAUSED}`}</p>}
              {others.length > 0 && (
                <p className="font-sans text-xs text-burnt-orange mt-2">
                  Not included above: {others.map((c) => formatMinor(c.net, c.currency)).join(", ")}.
                </p>
              )}
              {r.recentPaid.length > 0 && (
                <div className="mt-4">
                  <Invoices rows={r.recentPaid} />
                </div>
              )}
            </>
          );
        }}
      </Block>

      <Block title="Subscriptions and invoices" note="Current state, all time" result={billing}>
        {(b) => (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="min-w-0"><Statuses rows={b.subscriptions} what="Subscription" /></div>
            <div className="min-w-0"><Statuses rows={b.invoices} what="Invoice" /></div>
          </div>
        )}
      </Block>

      <Block title="Failed and open invoices" note="Latest 20. A failed payment stays open." result={billing}>
        {(b) => b.unpaid.length === 0 ? <Empty title="Nothing outstanding" /> : <Invoices rows={b.unpaid} />}
      </Block>

      <Block title="Disputes" note="Latest 20, all time" result={billing}>
        {(b) => b.disputes.length === 0 ? <Empty title="No disputes" /> : (
          <>
            <p className="font-sans text-xs text-ink-light mb-2">{formatCount(b.disputeCount)} in total</p>
            <DataTable
              columns={[{ label: "Opened (UTC)" }, { label: "Dispute" }, { label: "Reason" }, { label: "Amount", align: "right" }, { label: "Status" }]}
              rows={b.disputes.map((d) => ({
                key: d.id,
                cells: [
                  formatDate(d.createdAt),
                  <span key="id" className="font-mono">{shortId(d.id)}</span>,
                  d.reason,
                  formatMinor(d.amount, d.currency),
                  <Badge key="s" tone="warn">{d.status}</Badge>,
                ],
              }))}
            />
          </>
        )}
      </Block>
    </AdminShell>
  );
}
