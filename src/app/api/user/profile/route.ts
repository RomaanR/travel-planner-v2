import { getCurrentUser } from "@/lib/auth";
import { getCreditStatus } from "@/lib/credits";

export async function GET() {
  const user = await getCurrentUser({ checkRevoked: true });
  if (!user) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { isPremium, remaining } = await getCreditStatus(user.userId, user.email);
  return Response.json({ isPremium, availableCredits: remaining });
}
