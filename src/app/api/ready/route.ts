import { prisma } from "@/lib/db";
import { authNotReady } from "@/lib/auth/readiness";
import { authError } from "@/lib/auth/log";
import { reportError } from "@/lib/log";

// Readiness probe: can this task serve traffic, i.e. is the database reachable? Not public
// information; infrastructure restricts it to the load balancer / VPC path. It also reports not ready
// when production auth settings are missing. Only THIS route is gated that way: the ALB and the ECS
// container health check use /api/health, so a missing setting cannot take a task out of service.
export const dynamic = "force-dynamic";

const TIMEOUT_MS = 5_000;

export async function GET() {
  const authProblem = authNotReady(process.env, authError);
  if (authProblem) return authProblem;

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
