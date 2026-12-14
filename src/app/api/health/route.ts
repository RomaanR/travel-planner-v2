// Liveness probe for the load balancer and container healthcheck. No dependencies on purpose:
// it must stay green while the database or Redis is down, otherwise ECS would restart healthy tasks.
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ ok: true });
}
