import { NextRequest } from "next/server";
import { isValidCronRequest } from "@/lib/cronAuth";
import { runInBackground } from "@/lib/background";
import { prisma } from "@/lib/db";
import { runCleanupJobs } from "@/lib/cleanupJobs";
import { logEvent } from "@/lib/log";

export const runtime = "nodejs";

let running = false;

async function cleanup(): Promise<void> {
  try {
    const counts = await runCleanupJobs(prisma, Date.now(), logEvent);
    logEvent("cron_cleanup_complete", {
      placeCacheDeleted:  counts.placeCacheDeleted,
      stripeEventsPruned: counts.stripeEventsPruned,
      tombstonesCleared:  counts.tombstonesCleared,
      pageViewsDeleted:   counts.pageViewsDeleted,
    });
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
