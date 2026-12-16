import { AdminShell, Badge, Block, DataTable, Empty, Stat, StatGrid } from "@/components/admin/ui";
import { formatCount, formatDate, shortId, type Section } from "@/lib/admin/model";
import type { loadTripStats, loadUsersTable } from "@/lib/admin/queries";

export type UsersViewProps = {
  trips: Section<Awaited<ReturnType<typeof loadTripStats>>>;
  users: Section<Awaited<ReturnType<typeof loadUsersTable>>>;
};

export default function UsersView({ trips, users }: UsersViewProps) {
  return (
    <AdminShell tab="users" title="Users">
      <Block title="Trip Passes and plan trips" note="Balances are derived per user; nothing is stored." result={trips}>
        {(t) => (
          <StatGrid>
            <Stat label="Passes sold" value={formatCount(t.sold)} hint="All time" />
            <Stat label="Passes usable" value={formatCount(t.active)} hint="Not expired or revoked" />
            <Stat label="Passes revoked" value={formatCount(t.revoked)} hint="Refund or dispute" tone="warn" />
            <Stat label="Pass trips used" value={formatCount(t.passTrips)} hint="All time" />
            <Stat label="Subscription trips" value={formatCount(t.subscriptionTrips)} hint="Used, last 30 days" />
          </StatGrid>
        )}
      </Block>

      <Block title="Newest users" note="Names and email addresses live in Cognito, not in this database." result={users}>
        {(rows) => rows.length === 0 ? <Empty title="No users yet" /> : (
          <DataTable
            scroll
            columns={[
              { label: "User" }, { label: "Joined" }, { label: "Plan" },
              { label: "Generations, 30 days", align: "right" }, { label: "Saved trips", align: "right" }, { label: "Pass trips left", align: "right" }, { label: "Last activity" },
            ]}
            rows={rows.map((u) => ({
              key: u.id,
              cells: [
                <span key="id" className="font-mono" title={u.id}>{shortId(u.id)}</span>,
                formatDate(u.createdAt),
                u.isPremium ? <Badge key="plan" tone="good">Subscriber</Badge> : <Badge key="plan">Free</Badge>,
                formatCount(u.generations30d),
                formatCount(u.savedTrips),
                formatCount(u.passTrips),
                formatDate(u.lastActivity),
              ],
            }))}
          />
        )}
      </Block>
    </AdminShell>
  );
}
