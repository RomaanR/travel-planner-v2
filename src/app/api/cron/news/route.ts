import { NextRequest } from "next/server";
import { runInBackground } from "@/lib/background";
import { isValidCronRequest } from "@/lib/cronAuth";
import { logEvent } from "@/lib/log";
import { runNewsIngest } from "@/lib/news/ingest";

export const runtime = "nodejs";

// Daily ingest of official travel feeds (schedule in docs/aws-cron-schedules.md).
// The scheduler sends Authorization: Bearer <CRON_SECRET>; anything else is rejected.
//
// The ingest takes ~17 s, longer than the short timeout of the scheduler's invoker (a small Lambda),
// so the request only starts it and answers 202. The work is tracked by
// runInBackground, so a deploy's SIGTERM waits for it. Its outcome is the "cron_news_complete" log
// line (and NewsFeedState in the database), not the HTTP status.
let running = false;

async function ingest(): Promise<void> {
  try {
    const { results, totalAdded } = await runNewsIngest();
    const failed = results.filter((r) => r.status === "error");
    // A few failed feeds are normal (the failure is recorded in NewsFeedState), so this stays a warning.
    logEvent(
      "cron_news_complete",
      { feeds: results.length, added: totalAdded, failed: failed.length, failedFeeds: failed.slice(0, 10).map((r) => r.feed) },
      failed.length > 0 ? "warn" : "info",
    );
  } finally {
    running = false;
  }
}

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error("[cron/news] CRON_SECRET env var is not configured");
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isValidCronRequest(req)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  // A retry of the scheduler must not start a second ingest next to the first.
  if (running) return Response.json({ status: "already_running" }, { status: 202 });
  running = true;
  runInBackground(ingest());
  return Response.json({ status: "started" }, { status: 202 });
}
