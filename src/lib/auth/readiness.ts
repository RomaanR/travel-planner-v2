// Readiness gate for the auth settings, used by GET /api/ready only. NOT used by /api/health: the ALB
// target group and the ECS container health check both call /api/health (infra/modules/alb and
// ecs-service), so a missing auth setting can never take a task out of service. /api/ready is
// blocked at the ALB listener and is only for operators and smoke tests.
import { authConfigProblems } from "./config.ts";
import type { AuthEnv } from "./config.ts";
import type { AuthLogger } from "./log.ts";

/** A 503 Response (and an error log with the NAMES of the missing settings) when production auth is not configured; null when ready. */
export function authNotReady(env: AuthEnv, log: AuthLogger): Response | null {
  const missing = authConfigProblems(env);
  if (missing.length === 0) return null;
  log("auth_config_missing", { cause: "ready", missing });
  return Response.json({ ok: false, reason: "auth_config" }, { status: 503 });
}
