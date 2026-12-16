import { getCurrentUser } from "@/lib/auth";
import { getCreditStatus } from "@/lib/credits";

export async function GET() {
  const user = await getCurrentUser({ checkRevoked: true });
  if (!user) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  // { isPremium, plan, maxDays, remaining, free, subscription, pass, refreshesAt, passExpiresAt }
  return Response.json(await getCreditStatus(user.userId, user.email));
}
