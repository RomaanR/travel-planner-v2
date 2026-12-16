// The idempotent UserProfile row for a signed-in user (id = Cognito sub). Free-tier defaults come from
// the schema; an existing row is never touched (update is empty), so sign-in can never reset credits.
export type ProfileDb = {
  userProfile: { upsert(args: { where: { id: string }; create: { id: string }; update: Record<string, never> }): Promise<unknown> };
};

export async function ensureProfile(db: ProfileDb, sub: string): Promise<void> {
  await db.userProfile.upsert({ where: { id: sub }, create: { id: sub }, update: {} });
}
