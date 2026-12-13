import { EventSchema, MAX_EVENT_BODY_BYTES } from "@/lib/analyticsEvent";
import { logEvent } from "@/lib/log";
import { eventsRatelimit, getClientIp, limitFailOpen } from "@/lib/ratelimit";
import { readBodyLimited } from "@/lib/readBody";

// Product analytics sink: validated events are written to the log as one JSON line each (no IP,
// no user identity). The response is always 204 so the client never reacts to a rejected event.
// Only application/json is processed: a cross-site form post cannot set that type without a
// CORS preflight, which this route does not answer, so it cannot inject events.
export async function POST(req: Request) {
  try {
    if (req.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
      const body = await readBodyLimited(req, MAX_EVENT_BODY_BYTES);
      const parsed = body === null ? null : EventSchema.safeParse(JSON.parse(body));
      if (parsed?.success && (await limitFailOpen(eventsRatelimit, getClientIp(req.headers, "/api/events") ?? "unknown"))) {
        logEvent("analytics", { event: parsed.data.name, props: parsed.data.props ?? {} });
      }
    }
  } catch {
    // Malformed JSON: analytics is best effort.
  }
  return new Response(null, { status: 204 });
}
