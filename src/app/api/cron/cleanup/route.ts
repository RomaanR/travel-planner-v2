import { NextRequest } from "next/server";
import { isValidCronRequest } from "@/lib/cronAuth";
import { runInBackground } from "@/lib/background";
import { prisma } from "@/lib/db";
import { logEvent } from "@/lib/log";

export const runtime = "nodejs";

let running = false;

async function cleanup(): Promise<void> {
  try {
    const ninetyDaysAgo = new Date();
    ninetyDaysAgo.setDate(ninetyDaysAgo.getDate() - 90);

    const result = await prisma.placeCache.deleteMany({
      where: { updatedAt: { lt: ninetyDaysAgo } },
    });

    // Stripe retries a webhook for at most 3 days, so idempotency rows older than
    // 30 days can never match a redelivery.
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const events = await prisma.stripeEvent.deleteMany({
      where: { processedAt: { lt: thirtyDaysAgo } },
    });

    logEvent("cron_cleanup_complete", { placeCacheDeleted: result.count, stripeEventsPruned: events.count });
  } finally {
    running = false;
  }
}

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("[cron/cleanup] CRON_SECRET env var is not configured");
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isValidCronRequest(req)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Normally well under a second, but the first run after a long gap can delete a large backlog;
  // answering 202 keeps the scheduler's short HTTP timeout out of the picture (see cron/news).
  if (running) return Response.json({ status: "already_running" }, { status: 202 });
  running = true;
  runInBackground(cleanup());
  return Response.json({ status: "started" }, { status: 202 });
}
