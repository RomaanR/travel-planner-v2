import { prisma } from "@/lib/db";
import { logEvent } from "@/lib/log";
import { handlePageView } from "@/lib/pageviewHandler";
import { createSaltProvider } from "@/lib/pageviewSalt";
import { getClientIp, limitFailOpen, pageviewRatelimit, redis } from "@/lib/ratelimit";

export const runtime = "nodejs";

// Without the PageView table (docs/sql/2026-12-analytics.sql not applied yet) every view would log: once a
// minute per process is enough to notice it.
let lastSaveWarning = 0;
function warnSaveFailed(err: unknown): void {
  const now = Date.now();
  if (now - lastSaveWarning < 60_000) return;
  lastSaveWarning = now;
  // Name and code only: database error messages can quote row values.
  const { name, code } = (err ?? {}) as { name?: string; code?: string };
  logEvent("pageview_save_failed", { errorName: name ?? "unknown", code }, "warn");
}

const salt = createSaltProvider({
  store: redis,
  warnOnFallback: process.env.NODE_ENV === "production",
  // Counts can run high while tasks use salts of their own, so say so (the provider limits this to once a minute).
  warn: (reason) => logEvent("pageview_salt_fallback", { reason }, "warn"),
});

// First-party visitor analytics sink (see src/lib/pageview.ts for what is and is not kept).
export function POST(req: Request) {
  return handlePageView(req, {
    env: process.env,
    limit: (ip) => limitFailOpen(pageviewRatelimit, ip),
    salt,
    save: async (row) => { await prisma.pageView.create({ data: row }); },
    clientIp: (headers) => getClientIp(headers, "/api/analytics/pageview"),
    onSaveError: warnSaveFailed,
    now: () => new Date(),
  });
}
