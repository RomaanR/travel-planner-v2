import { AdminShell, Badge, Block, DataTable, Empty, Stat, StatGrid } from "@/components/admin/ui";
import { formatCount, formatDate, shortId, type Section } from "@/lib/admin/model";
import type { loadCredits, loadUsersTable } from "@/lib/admin/queries";

export type UsersViewProps = {
  credits: Section<Awaited<ReturnType<typeof loadCredits>>>;
  users: Section<Awaited<ReturnType<typeof loadUsersTable>>>;
};

export default function UsersView({ credits, users }: UsersViewProps) {
  return (
    <AdminShell tab="users" title="Users">
      <Block title="Stored credit balances" note="Free-plan balances are snapshots from the last generation." result={credits}>
        {(c) => (
          <StatGrid>
            <Stat label="In circulation" value={formatCount(c.total)} hint="Credits" />
            <Stat label="At zero" value={formatCount(c.atZero)} hint="Users" tone="warn" />
            <Stat label="Average" value={c.average === null ? "—" : c.average.toFixed(1)} hint="Credits per user" />
          </StatGrid>
        )}
      </Block>

      <Block title="Newest users" note="Names and email addresses live in Cognito, not in this database." result={users}>
        {(rows) => rows.length === 0 ? <Empty title="No users yet" /> : (
          <DataTable
            scroll
            columns={[
              { label: "User" }, { label: "Joined" }, { label: "Plan" },
              { label: "Generations, 30 days", align: "right" }, { label: "Saved trips", align: "right" }, { label: "Last activity" },
            ]}
            rows={rows.map((u) => ({
              key: u.id,
              cells: [
                <span key="id" className="font-mono" title={u.id}>{shortId(u.id)}</span>,
                formatDate(u.createdAt),
                u.isPremium ? <Badge key="plan" tone="good">Premium</Badge> : <Badge key="plan">Free</Badge>,
                formatCount(u.generations30d),
                formatCount(u.savedTrips),
                formatDate(u.lastActivity),
              ],
            }))}
          />
        )}
      </Block>
    </AdminShell>
  );
}
