import { prisma } from "@/lib/db";
import { reportError } from "@/lib/log";

// Readiness probe: can this task serve traffic, i.e. is the database reachable? Not public
// information; infrastructure restricts it to the load balancer / VPC path.
export const dynamic = "force-dynamic";

const TIMEOUT_MS = 5_000;

export async function GET() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("database check timed out")), TIMEOUT_MS); }),
    ]);
    return Response.json({ ok: true });
  } catch (err) {
    reportError(err, { where: "ready" });
    return Response.json({ ok: false }, { status: 503 });
  } finally {
    clearTimeout(timer);
  }
}
