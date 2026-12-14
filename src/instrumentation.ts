// Next 14.2 loads this file once per server process (experimental.instrumentationHook in next.config.mjs).
// It never reports request errors itself (Next 14 has no onRequestError hook): unhandled route and
// page errors reach stderr through console.error, which installJsonConsole() turns into one JSON line.

// ECS gives the container 120 s after SIGTERM (stopTimeout). For a service-initiated stop ECS has already
// deregistered the task from the target group before it sends SIGTERM, so the ALB sends no new requests
// by then (deregistration_delay, 120 s, only keeps existing connections open). The grace period is a
// safety net for SIGTERMs that skip that path (Spot interruption, docker stop, a lagging registration),
// not a copy of the deregistration delay. So: keep serving for the grace period, then drain what is in
// flight, then fail what is left, then leave a second for the last log lines and stream chunks to flush.
// Grace + drain + cleanup + flush = 115 s, inside the stop timeout (docs/aws-infra-requirements.md).
const DEADLINE_MS = 115_000;
const CLEANUP_MS  = 5_000;
const FLUSH_MS    = 1_000;
// SHUTDOWN_GRACE_MS is not tied to deregistration_delay; it is capped so that a typo cannot eat the
// whole drain budget. 0 stops an idle task at once.
const DEFAULT_GRACE_MS = 10_000;
const MAX_GRACE_MS     = 60_000;

function graceMs(): number {
  const raw = process.env.SHUTDOWN_GRACE_MS;
  const n = raw === undefined || raw.trim() === "" ? DEFAULT_GRACE_MS : Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.min(n, MAX_GRACE_MS) : DEFAULT_GRACE_MS;
}

export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { installJsonConsole, logEvent } = await import("@/lib/log");
  if (process.env.NODE_ENV === "production") installJsonConsole();

  if (process.env.ALLOW_UNTRUSTED_CLIENT_IP === "true" && process.env.NODE_ENV === "production") {
    logEvent("untrusted_client_ip_enabled", { note: "ALLOW_UNTRUSTED_CLIENT_IP must never be set in a deployed environment" }, "warn");
  }

  // Next's standalone server exits on SIGTERM as soon as its HTTP connections close, which cuts off
  // generations whose client already left. NEXT_MANUAL_SIG_HANDLE (set in the Dockerfile) turns that
  // handler off, and this one drains in-flight background work before exiting.
  if (!process.env.NEXT_MANUAL_SIG_HANDLE) return;

  const { drainBackground, runShutdownCleanups } = await import("@/lib/background");
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return; // a repeated signal must not cut the drain short
    shuttingDown = true;
    const grace = graceMs();
    logEvent("shutdown_draining", { signal, graceMs: grace });
    void (async () => {
      await new Promise((resolve) => setTimeout(resolve, grace));
      await drainBackground(DEADLINE_MS - grace - CLEANUP_MS - FLUSH_MS);
      await runShutdownCleanups(CLEANUP_MS);
      logEvent("shutdown_complete");
      setTimeout(() => process.exit(0), FLUSH_MS);
    })();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
