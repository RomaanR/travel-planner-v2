// Fire-and-forget product analytics. Events go to our own /api/events route, which writes them to
// the server log: no third-party script, no cookies, no identifiers.

type Prop = string | number | boolean | null | undefined;

export function track(name: string, props?: Record<string, Prop>): void {
  try {
    const flat: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(props ?? {})) {
      if (value !== null && value !== undefined) flat[key] = value;
    }
    const body = JSON.stringify({ name, props: flat });
    // sendBeacon survives page unloads (link clicks that navigate away); fetch keepalive is the fallback.
    // The JSON content type is required: /api/events ignores anything else.
    if (navigator.sendBeacon?.("/api/events", new Blob([body], { type: "application/json" }))) return;
    void fetch("/api/events", {
      method:    "POST",
      headers:   { "Content-Type": "application/json" },
      body,
      keepalive: true,
    }).catch(() => {});
  } catch {
    // Analytics must never break the UI.
  }
}
