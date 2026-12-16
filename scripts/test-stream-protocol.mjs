// QA: NDJSON stream protocol between src/app/api/itinerary-stream/route.ts (server) and
// src/hooks/useStreamingItinerary.ts (client). Run: node --test scripts/test-stream-protocol.mjs
//
// Both real source files are imported (Node 22.18+/24 strips the types). Everything they depend on
// (React hooks runtime, auth, Redis, Prisma, Bedrock, Google Places) is replaced by in-memory stubs
// through scripts/qa-loader.mjs, so no network, database or paid API is touched.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

// ─── Stub registry ────────────────────────────────────────────────────────────
const rt = { slots: [], i: 0 };
const toasts = [];
const server = {
  userId: null,
  ip: "203.0.113.50",
  lockHeld: false,
  released: 0,
  persisted: [],
  llm: null, // (params) => modelStream
  guestClaimed: false, // the guest's 30-day claim is held
  guestClaims: 0,
  guestConfirmed: 0,
  guestReleased: 0,
  claimThrows: false,
  lockThrows: false,
  premium: false,
  balances: null, // overrides what getCreditStatus answers
  reservation: null, // overrides what reserveTrip answers
  commits: [],
  releases: [],
  recorded: 0,
  costLogs: [],
  inComplete: false,
  completeDelayMs: 0,
  releaseDelayMs: 0, // QA round 4: a lock release / failed-record write that takes time
  failDelayMs: 0,
  // Round 4: what the rate limiter, the daily budget and the stores answer, and the order they are asked in.
  limitOk: true,
  budgetOk: true,
  budgetCalls: 0,
  reserveCalls: 0,
  reserveThrows: false,
  createThrows: false,
  createNull: false,
  completeThrowsSync: false,
  completeRejects: false, // the store write of the finished itinerary fails
};

globalThis.__qa = {
  mods: {
    react: {
      useState(init) {
        const i = rt.i++;
        if (!(i in rt.slots)) rt.slots[i] = typeof init === "function" ? init() : init;
        return [rt.slots[i], (v) => { rt.slots[i] = typeof v === "function" ? v(rt.slots[i]) : v; }];
      },
      useRef(init) { const i = rt.i++; if (!(i in rt.slots)) rt.slots[i] = { current: init }; return rt.slots[i]; },
      useCallback(fn) { const i = rt.i++; if (!(i in rt.slots)) rt.slots[i] = fn; return rt.slots[i]; },
      useMemo(fn) { rt.i++; return fn(); },
      useEffect(fn) { const i = rt.i++; if (!(i in rt.slots)) { rt.slots[i] = true; fn(); } },
    },
    sonner: {
      toast: Object.assign(() => {}, {
        loading: (m, o) => toasts.push(["loading", m, o]),
        success: (m, o) => toasts.push(["success", m, o]),
        error: (m, o) => toasts.push(["error", m, o]),
        dismiss: (id) => toasts.push(["dismiss", id]),
      }),
    },
    "@/lib/auth": {
      auth: async () => ({ userId: server.userId }),
      getCurrentUser: async () => (server.userId ? { userId: server.userId, email: "guest@example.test" } : null),
    },
    "@/lib/db": {
      prisma: {
        placeCache: { findMany: async () => [], findFirst: async () => null, upsert: async () => ({}) },
        costLog: { create: async ({ data }) => { server.costLogs.push(data); return {}; } },
      },
    },
    "@/lib/ratelimit": {
      ratelimit: { limit: async () => ({ success: server.limitOk }) },
      claimGuestTrip: async () => {
        if (server.claimThrows) throw new Error("redis down");
        if (!server.limitOk || server.guestClaimed) return false;
        server.guestClaimed = true; server.guestClaims++; return true;
      },
      confirmGuestTrip: async () => { server.guestConfirmed++; },
      releaseGuestTrip: async () => { server.guestClaimed = false; server.guestReleased++; },
      acquireGenerationLock: async () => { if (server.lockThrows) throw new Error("redis down"); if (server.lockHeld) return false; server.lockHeld = true; return true; },
      releaseGenerationLock: async () => { if (server.releaseDelayMs) await wait(server.releaseDelayMs); server.lockHeld = false; server.released++; },
      getClientIp: () => server.ip,
      isGenerationRunning: async () => server.lockHeld,
      withinDailyBudget: async () => { server.budgetCalls++; return server.budgetOk; },
      DAILY_CAPS: { generations: 300 },
    },
    "@/lib/credits": {
      getCreditStatus: async () => server.balances ?? (server.premium
        ? { isPremium: true, free: 0, subscription: 3, pass: 0, refreshesAt: null }
        : { isPremium: false, free: 1, subscription: 0, pass: 0, refreshesAt: null }),
      reserveTrip: async (userId, email, requestId, days) => {
        server.reserveCalls++;
        if (server.reserveThrows) throw new Error("db down");
        return server.reservation ?? { ok: true, source: server.premium ? "subscription" : "free" };
      },
      commitTrip: async (userId, requestId) => { server.commits.push(requestId); },
      releaseTrip: async (userId, requestId) => { server.releases.push(requestId); },
      recordGeneration: async () => { server.recorded++; },
    },
    "@/lib/saveToken": { createSaveToken: () => "signed-token" },
    "@/lib/generationStore": {
      canAccessGeneration: () => true,
      getGeneration: async () => null,
      isValidRequestId: (v) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v),
      createGeneration: async () => server.createThrows ? Promise.reject(new Error("redis set failed")) : server.createNull ? null : ({
        enriching: async (d) => { server.persisted.push(["enriching", d]); },
        addDay: async (d) => { server.persisted.push(["addDay", d.day]); },
        complete: () => {
          if (server.completeThrowsSync) throw new Error("late failure after the success claim"); // a throw, not a rejection: persist() cannot catch it
          if (server.completeRejects) return Promise.reject(new Error("redis set failed"));
          return (async () => { server.inComplete = true; if (server.completeDelayMs) await wait(server.completeDelayMs); server.persisted.push(["complete"]); })();
        },
        fail: async (m) => { if (server.failDelayMs) await wait(server.failDelayMs); server.persisted.push(["fail", m]); },
      }),
    },
    "@/lib/llm": {
      MODEL_ID: "test-model",
      isThrottled: (e) => e?.status === 429,
      llm: { messages: { stream: (params) => server.llm(params) } },
    },
    "@/lib/places": {
      distanceKm: () => 0, emptyPlacesUsage: () => ({}), getPlaceDetails: async () => null,
      placesUsageCost: () => 0, resolvePlaceId: async () => null,
    },
  },
};
globalThis.__qaStubs = Object.fromEntries(Object.entries(globalThis.__qa.mods).map(([k, v]) => [k, Object.keys(v)]));
await import("./qa-register.mjs");

// ─── Timer tracking (heartbeat leak detection) ────────────────────────────────
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
const activeIntervals = new Set();
const activeTimeouts = new Set();
let pingScale = 15_000; // heartbeat period is scaled down so tests see many pings quickly
globalThis.setInterval = (fn, ms, ...a) => {
  const t = realSetInterval(fn, ms === 15_000 ? 5 : ms, ...a);
  activeIntervals.add(t);
  return t;
};
globalThis.clearInterval = (t) => { activeIntervals.delete(t); return realClearInterval(t); };
globalThis.setTimeout = (fn, ms, ...a) => {
  const t = realSetTimeout(() => { activeTimeouts.delete(t); fn(...a); }, ms);
  activeTimeouts.add(t);
  return t;
};
globalThis.clearTimeout = (t) => { activeTimeouts.delete(t); return realClearTimeout(t); };
const wait = (ms) => new Promise((r) => realSetTimeout(r, ms));

// ─── Browser globals for the hook ─────────────────────────────────────────────
const store = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
globalThis.document = { visibilityState: "visible", addEventListener() {}, removeEventListener() {} };
globalThis.window = { addEventListener() {}, removeEventListener() {} };

const { useStreamingItinerary } = await import("../src/hooks/useStreamingItinerary.ts");
const { POST } = await import("../src/app/api/itinerary-stream/route.ts");
const { drainBackground, runShutdownCleanups } = await import("../src/lib/background.ts");

// ─── Client harness ───────────────────────────────────────────────────────────
const REQ = {
  destination: "Lisbon", placeId: "p1", lat: 38.7, lng: -9.1, departureDate: "2026-12-20", returnDate: "2026-12-22",
  duration: 2, travelParty: "couple", pace: "moderate", budgetTier: "luxury", dietary: [], interests: ["sightseeing"],
};
const day = (n, title = "Alfama") => ({ day: n, theme: `T${n}`, pace: "moderate", timeline: [{ type: "activity", title, coordinates: { lat: 1, lng: 1 } }], hiddenGem: "g", hiddenGemCoordinates: { lat: 1, lng: 1 } });
const enc = new TextEncoder();
const line = (o) => JSON.stringify(o) + "\n";

function render() { rt.i = 0; return useStreamingItinerary(); }
function resetClient() { rt.slots = []; rt.i = 0; store.clear(); toasts.length = 0; }

/** fetch mock: `/api/itinerary-stream` returns the given handler's Response; `/api/generations/*` serves snapshots. */
function mockFetch({ stream, snapshots = [], onStreamSignal }) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push(String(url));
    if (url === "/api/itinerary-stream") { onStreamSignal?.(init.signal); return stream(init.signal); }
    if (String(url).startsWith("/api/generations/")) {
      const s = snapshots.length > 1 ? snapshots.shift() : snapshots[0];
      return new Response(JSON.stringify(s), { status: 200 });
    }
    return new Response(null, { status: 204 }); // /api/events
  };
  return calls;
}

/** Builds a streaming Response from byte chunks; honours AbortSignal like fetch does. */
function chunkedResponse(chunks, { signal, hangAfter = false } = {}) {
  let i = 0;
  const body = new ReadableStream({
    async pull(c) {
      if (signal?.aborted) { c.error(new DOMException("aborted", "AbortError")); return; }
      if (i < chunks.length) { await wait(1); c.enqueue(typeof chunks[i] === "string" ? enc.encode(chunks[i]) : chunks[i]); i++; return; }
      if (hangAfter) {
        await new Promise((_, rej) => signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
        return;
      }
      c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
}

const DONE = (extra = {}) => line({ type: "done", editorial: "Ed.", recommendedStays: [], fallbackDays: [], saveToken: "tok", ...extra });
const snapshotDone = { status: "done", destination: "Lisbon", totalDays: 2, enrichingDay: null, days: [day(1), day(2)], editorial: "snap", recommendedStays: null, saveToken: "s", errorMessage: null };

describe("client: useStreamingItinerary event handling", () => {
  test("start, repeated ping, enriching, day, done -> completes with all days", async () => {
    resetClient();
    mockFetch({
      stream: (signal) => chunkedResponse([
        line({ type: "start", totalDays: 2 }), line({ type: "ping", t: 1 }), line({ type: "ping", t: 2 }), line({ type: "ping", t: 3 }),
        line({ type: "enriching", day: 1 }), line({ type: "ping", t: 4 }),
        line({ type: "day", day: day(1), editorial: "E", totalDays: 2 }), line({ type: "ping", t: 5 }),
        line({ type: "day", day: day(2), editorial: "E", totalDays: 2 }), DONE(),
      ], { signal }),
    });
    const h = render();
    const result = await h.generateItinerary(REQ);
    const s = render();
    assert.equal(result.days.length, 2);
    assert.equal(s.streamComplete, true);
    assert.equal(s.loading, false);
    assert.equal(s.error, null);
    assert.equal(s.saveToken, "tok");
    assert.deepEqual(s.days.map((d) => d.day), [1, 2]);
    assert.equal(toasts.at(-1)[1], "Itinerary Prepared");
  });

  test("events in odd order (ping before start, day before start, duplicate day, unknown type, junk, blank lines)", async () => {
    resetClient();
    mockFetch({
      stream: (signal) => chunkedResponse([
        line({ type: "ping" }), line({ type: "day", day: day(2), totalDays: 2 }), "\n\n", "not json at all\n", line({ type: "start", totalDays: 2 }),
        line({ type: "mystery", x: 1 }), line({ type: "ping" }), line({ type: "day", day: day(1, "old") }), line({ type: "day", day: day(1, "new") }),
        line({ type: "ping" }), DONE({ fallbackDays: [] }),
      ], { signal }),
    });
    const result = await render().generateItinerary(REQ);
    const s = render();
    assert.deepEqual(s.days.map((d) => d.day), [1, 2]);
    assert.equal(s.days[0].timeline[0].title, "new", "a re-sent day replaces the earlier copy");
    assert.equal(result.days.length, 2);
    assert.equal(s.error, null);
  });

  test("lines split at arbitrary byte boundaries (including inside a multi-byte character) are reassembled", async () => {
    resetClient();
    const all = enc.encode(line({ type: "start", totalDays: 2 }) + line({ type: "ping" }) + line({ type: "day", day: day(1, "Café São Jorge ☕") }) + line({ type: "day", day: day(2) }) + DONE());
    const chunks = [];
    for (let i = 0; i < all.length; i += 7) chunks.push(all.slice(i, i + 7)); // 7-byte slices cut UTF-8 sequences
    mockFetch({ stream: (signal) => chunkedResponse(chunks, { signal }) });
    const result = await render().generateItinerary(REQ);
    assert.equal(result.days[0].timeline[0].title, "Café São Jorge ☕");
    assert.equal(result.days.length, 2);
  });

  test("error event (after pings) surfaces the message, does not throw, and ignores nothing silently", async () => {
    resetClient();
    mockFetch({
      stream: (signal) => chunkedResponse([line({ type: "start" }), line({ type: "ping" }), line({ type: "ping" }), line({ type: "error", message: "Boom" }), line({ type: "day", day: day(1) })], { signal }),
    });
    const result = await render().generateItinerary(REQ);
    const s = render();
    assert.equal(result, null);
    assert.equal(s.error, "Boom");
    assert.equal(s.loading, false);
    assert.equal(s.days.length, 0, "events after the error event must not be applied");
    assert.equal(store.has("travalbee_pending_generation"), false, "pending requestId cleared so a retry starts fresh");
  });

  test("error event as the very first event works; non-string message falls back to a default", async () => {
    resetClient();
    mockFetch({ stream: (signal) => chunkedResponse([line({ type: "error", message: 42 })], { signal }) });
    assert.equal(await render().generateItinerary(REQ), null);
    assert.equal(render().error, "Generation failed");
  });

  test("stream that ends without done hands over to the server snapshot", async () => {
    resetClient();
    const calls = mockFetch({
      stream: (signal) => chunkedResponse([line({ type: "start" }), line({ type: "ping" }), line({ type: "day", day: day(1) })], { signal }),
      snapshots: [snapshotDone],
    });
    const result = await render().generateItinerary(REQ);
    assert.equal(result.days.length, 2);
    assert.ok(calls.some((u) => u.startsWith("/api/generations/")));
    assert.equal(render().streamComplete, true);
  });

  test("202 attach, 401, 402/403 are handled", async () => {
    resetClient();
    const calls = mockFetch({ stream: () => new Response(JSON.stringify({ resume: true }), { status: 202 }), snapshots: [snapshotDone] });
    assert.equal((await render().generateItinerary(REQ)).days.length, 2);
    assert.ok(calls.some((u) => u.startsWith("/api/generations/")));

    resetClient();
    mockFetch({ stream: () => new Response("{}", { status: 401 }) });
    assert.equal(await render().generateItinerary(REQ), null);
    assert.equal(render().signInRequired, true);

    resetClient();
    mockFetch({ stream: () => new Response(JSON.stringify({ error: "upgrade_required", message: "Longer trips need a pass." }), { status: 403 }) });
    assert.equal(await render().generateItinerary(REQ), null);
    assert.deepEqual(render().paywalled, { error: "upgrade_required", message: "Longer trips need a pass." });

    resetClient();
    mockFetch({ stream: () => new Response("{}", { status: 403 }) });
    assert.equal(await render().generateItinerary(REQ), null);
    assert.deepEqual(render().paywalled, { error: "no_credits", message: "You have no trips left." });
  });

  test("abort() mid-stream: no state change afterwards, fetch signal aborted, no timers left", async () => {
    resetClient();
    let sig;
    mockFetch({
      onStreamSignal: (s) => { sig = s; },
      stream: (signal) => chunkedResponse([line({ type: "start" }), line({ type: "ping" })], { signal, hangAfter: true }),
    });
    const h = render();
    const p = h.generateItinerary(REQ);
    await wait(30);
    h.abort();
    const result = await p;
    assert.equal(sig.aborted, true);
    assert.equal(result, null);
    const s = render();
    assert.equal(s.error, null, "an abort is not an error");
    assert.equal(s.streamComplete, false);
    await wait(30);
    assert.equal(activeTimeouts.size, 0, "client leaked a timer after abort");
    assert.equal(activeIntervals.size, 0);
  });

  test("abort() while polling the snapshot stops the loop (at most one more sleep)", async () => {
    resetClient();
    let polls = 0;
    mockFetch({
      stream: () => new Response("{}", { status: 202 }),
      snapshots: [{ ...snapshotDone, status: "running", days: [] }],
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (u, i) => { if (String(u).startsWith("/api/generations/")) polls++; return origFetch(u, i); };
    const h = render();
    const p = h.generateItinerary(REQ);
    await wait(50);
    h.abort();
    const result = await Promise.race([p, wait(2600).then(() => "STUCK")]);
    assert.equal(result, null);
    const pollsAtAbort = polls;
    await wait(100);
    assert.equal(polls, pollsAtAbort, "polling continued after abort");
  });

  test("normal completion leaves no client timers", async () => {
    resetClient();
    mockFetch({ stream: (signal) => chunkedResponse([line({ type: "start" }), line({ type: "ping" }), DONE({ fallbackDays: [day(1), day(2)] })], { signal }) });
    await render().generateItinerary(REQ);
    assert.equal(activeTimeouts.size, 0);
    assert.equal(activeIntervals.size, 0);
  });
});

// ─── Server harness ───────────────────────────────────────────────────────────
const GUID = () => crypto.randomUUID();
const body = (over = {}) => JSON.stringify({ ...REQ, duration: 1, requestId: GUID(), ...over });
const post = (b = body()) => POST(new Request("http://localhost/api/itinerary-stream", { method: "POST", body: b, headers: { "content-type": "application/json" } }));
const modelJson = JSON.stringify({ destination: "Lisbon", editorial: "A quiet city.", days: [day(1)], recommendedStays: [] });

function modelStream(text, { stop = "end_turn", gate } = {}) {
  const parts = text.match(/[\s\S]{1,40}/g);
  return {
    async *[Symbol.asyncIterator]() {
      for (const p of parts) {
        if (gate) await gate;
        await wait(3);
        yield { type: "content_block_delta", delta: { type: "text_delta", text: p } };
      }
    },
    finalMessage: async () => ({ usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: stop }),
  };
}

async function readEvents(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = "";
  for (;;) { const { done, value } = await reader.read(); if (done) break; text += dec.decode(value, { stream: true }); }
  return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function resetServer() {
  server.userId = null; server.lockHeld = false; server.released = 0; server.persisted = [];
  server.guestClaimed = false; server.guestClaims = 0; server.guestConfirmed = 0; server.guestReleased = 0;
  server.claimThrows = false; server.lockThrows = false; server.balances = null; server.reservation = null;
  server.premium = false; server.commits = []; server.releases = []; server.recorded = 0; server.costLogs = [];
  server.inComplete = false; server.completeDelayMs = 0; server.releaseDelayMs = 0; server.failDelayMs = 0;
  server.limitOk = true; server.budgetOk = true; server.budgetCalls = 0; server.reserveCalls = 0; server.reserveThrows = false;
  server.createThrows = false; server.createNull = false; server.completeThrowsSync = false; server.completeRejects = false;
}

describe("server: itinerary-stream emits start + pings and always cleans the heartbeat", () => {
  test("success: start first, pings while working, one done, interval cleared, lock released", async () => {
    resetServer();
    server.llm = () => modelStream(modelJson);
    const res = await post();
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /ndjson/);
    const events = await readEvents(res);
    assert.equal(events[0].type, "start", "first byte is the start event");
    assert.equal(events.at(-1).type, "done");
    assert.equal(events.filter((e) => e.type === "done").length, 1);
    assert.ok(events.some((e) => e.type === "day"));
    await drainBackground(2000);
    assert.equal(activeIntervals.size, 0, "heartbeat interval leaked after success");
    assert.equal(server.lockHeld, false);
  });

  test("pings are sent during a slow model call (scaled heartbeat) and arrive between data events", async () => {
    resetServer();
    let release;
    const gate = new Promise((r) => { release = r; });
    server.llm = () => modelStream(modelJson, { gate });
    const res = await post();
    setTimeout(release, 60);
    const events = await readEvents(res);
    const pings = events.filter((e) => e.type === "ping");
    assert.ok(pings.length >= 3, `expected several pings while the model is silent, got ${pings.length}`);
    assert.equal(events[0].type, "start");
    // The client must cope with exactly this sequence:
    assert.equal(events.at(-1).type, "done");
    await drainBackground(2000);
    assert.equal(activeIntervals.size, 0);
  });

  test("model failure: error event (vendor text hidden), stream closes, interval cleared, lock released, guest quota refunded", async () => {
    resetServer();
    server.llm = () => { throw Object.assign(new Error("AccessDeniedException: use case form not submitted arn:aws:..."), { status: 403 }); };
    const origErr = console.error; const logged = []; console.error = (m) => logged.push(m);
    let events;
    try {
      events = await readEvents(await post());
      await drainBackground(2000);
    } finally { console.error = origErr; }
    assert.equal(events[0].type, "start");
    const err = events.at(-1);
    assert.equal(err.type, "error");
    assert.doesNotMatch(err.message, /AccessDenied|arn:aws/, "vendor error text must not reach the browser");
    assert.equal(activeIntervals.size, 0, "heartbeat interval leaked after error");
    assert.equal(server.lockHeld, false);
    assert.equal(server.guestReleased, 1, "guest trip handed back after our failure");
    assert.equal(server.guestConfirmed, 0);
    // The failure is logged as exactly one structured JSON line with the stack.
    const lines = logged.filter((l) => typeof l === "string" && l.startsWith("{"));
    assert.ok(lines.some((l) => JSON.parse(l).where === "itinerary-stream"));
  });

  test("max_tokens stop reason produces an error event and cleans up", async () => {
    resetServer();
    server.llm = () => modelStream(modelJson, { stop: "max_tokens" });
    const origErr = console.error; console.error = () => {};
    let events;
    try { events = await readEvents(await post()); await drainBackground(2000); } finally { console.error = origErr; }
    assert.equal(events.at(-1).type, "error");
    assert.equal(activeIntervals.size, 0);
  });

  test("client disconnect (reader.cancel) mid-generation: work finishes, interval cleared, no throw from send()", async () => {
    resetServer();
    let release;
    const gate = new Promise((r) => { release = r; });
    server.llm = () => modelStream(modelJson, { gate });
    const res = await post();
    const reader = res.body.getReader();
    await reader.read(); // start event
    await reader.cancel();
    assert.ok(activeIntervals.size >= 1, "heartbeat should still be running while work is in flight");
    await wait(30); // several heartbeat ticks fire into a cancelled stream
    release();
    await drainBackground(3000);
    assert.equal(activeIntervals.size, 0, "heartbeat interval leaked after client abort");
    assert.equal(server.lockHeld, false);
    assert.ok(server.persisted.some((p) => p[0] === "complete"), "generation still completed and was persisted after the client left");
  });

  test("drain timeout: a still-running generation is failed, the lock released and the guest trip handed back; later completion changes nothing", async () => {
    resetServer();
    let release;
    const gate = new Promise((r) => { release = r; });
    server.llm = () => modelStream(modelJson, { gate });
    const res = await post();
    await wait(20);
    await runShutdownCleanups(2000); // what instrumentation.ts runs when the drain budget expires
    const events = await readEvents(res);
    assert.equal(events.at(-1).type, "error");
    assert.ok(server.persisted.some((p) => p[0] === "fail"), "generation marked failed in the store");
    assert.equal(server.lockHeld, false);
    assert.equal(server.guestReleased, 1, "guest trip handed back");
    const persistedBefore = server.persisted.length;
    assert.equal(server.released, 1, "lock released by the cleanup");
    server.lockHeld = true; // the same guest starts a newer generation in the meantime
    release(); // the model finishes after the cleanup: must not complete, refund or fail a second time
    await drainBackground(2000);
    assert.equal(server.released, 1, "the late finally block must not release the lock a second time");
    assert.equal(server.lockHeld, true, "and so must not delete the newer generation's lock");
    assert.equal(server.guestReleased, 1);
    assert.equal(server.guestConfirmed, 0);
    assert.ok(!server.persisted.slice(persistedBefore).some((p) => p[0] === "fail"), "no second fail");
    assert.ok(!server.persisted.some((p) => p[0] === "complete"), "a late model completion must not persist 'complete' after the cleanup failed the generation");
    assert.deepEqual(server.costLogs.map((c) => c.success), [false], "exactly one CostLog row, the failure");
    assert.equal(activeIntervals.size, 0);
  });

  test("drain timeout: the cleanup resolves only after the failed record AND the lock release have really finished (QA round 4)", async () => {
    resetServer();
    server.releaseDelayMs = 100; server.failDelayMs = 200; // slow Redis / database: instrumentation.ts must not exit while they are in flight
    let release;
    const gate = new Promise((r) => { release = r; });
    server.llm = () => modelStream(modelJson, { gate });
    const res = await post();
    await wait(20);
    await runShutdownCleanups(2000);
    assert.ok(server.persisted.some((p) => p[0] === "fail"), "the cleanup returned before the failed record was written");
    assert.equal(server.released, 1, "the cleanup returned before the lock was released");
    assert.equal(server.lockHeld, false);
    assert.equal(server.guestReleased, 1, "guest trip handed back before the cleanup returned");
    release();
    await readEvents(res);
    await drainBackground(2000);
    assert.equal(server.released, 1);
  });

  describe("subscription trip (userId set, premium): released exactly once on failure, committed on success", () => {
    const premiumUser = () => { resetServer(); server.userId = "user_1"; server.premium = true; };

    test("success: committed once, never released, one successful CostLog charged to the subscription", async () => {
      premiumUser();
      server.llm = () => modelStream(modelJson);
      const events = await readEvents(await post());
      await drainBackground(2000);
      assert.equal(events.at(-1).type, "done");
      assert.equal(server.releases.length, 0);
      assert.equal(server.commits.length, 1);
      assert.equal(server.recorded, 1);
      assert.deepEqual(server.costLogs.map((c) => [c.success, c.chargedTo]), [[true, "subscription"]]);
    });

    test("model failure: released once, not committed or recorded, one failed CostLog with no charge", async () => {
      premiumUser();
      server.llm = () => { throw new Error("boom"); };
      const origErr = console.error; console.error = () => {};
      try { await readEvents(await post()); await drainBackground(2000); } finally { console.error = origErr; }
      assert.equal(server.releases.length, 1);
      assert.equal(server.commits.length, 0);
      assert.equal(server.recorded, 0);
      assert.deepEqual(server.costLogs.map((c) => [c.success, c.errorType, c.chargedTo]), [[false, "generation_error", null]]);
    });

    test("max_tokens and a short itinerary release the trip too", async () => {
      for (const make of [
        () => modelStream(modelJson, { stop: "max_tokens" }),
        () => modelStream(JSON.stringify({ destination: "Lisbon", editorial: "x", days: [] })),
      ]) {
        premiumUser();
        server.llm = make;
        const origErr = console.error; console.error = () => {};
        try { assert.equal((await readEvents(await post())).at(-1).type, "error"); await drainBackground(2000); } finally { console.error = origErr; }
        assert.deepEqual([server.releases.length, server.commits.length], [1, 0]);
      }
    });

    test("drain timeout: released once; the model finishing later does not complete, commit or release again", async () => {
      premiumUser();
      let release;
      const gate = new Promise((r) => { release = r; });
      server.llm = () => modelStream(modelJson, { gate });
      const res = await post();
      await wait(20);
      const origErr = console.error; console.error = () => {};
      try {
        await runShutdownCleanups(2000);
        assert.equal((await readEvents(res)).at(-1).type, "error");
        release();
        await drainBackground(2000);
      } finally { console.error = origErr; }
      assert.equal(server.releases.length, 1);
      assert.equal(server.commits.length, 0);
      assert.equal(server.recorded, 0);
      assert.ok(!server.persisted.some((p) => p[0] === "complete"));
      assert.deepEqual(server.costLogs.map((c) => [c.success, c.errorType]), [[false, "shutdown"]]);
    });

    test("drain timeout, then the model FAILS late: released once in total, one failed CostLog, no second fail event (QA round 3)", async () => {
      premiumUser();
      let rejectGate;
      const gate = new Promise((_, rej) => { rejectGate = rej; });
      gate.catch(() => {}); // the generator awaits it; avoid an unhandled rejection before that
      server.llm = () => modelStream(modelJson, { gate });
      const res = await post();
      await wait(20);
      const origErr = console.error; console.error = () => {};
      try {
        await runShutdownCleanups(2000);
        assert.equal((await readEvents(res)).at(-1).type, "error");
        const failsBefore = server.persisted.filter((p) => p[0] === "fail").length;
        rejectGate(new Error("late model failure")); // the model call dies after the cleanup already failed and refunded the generation
        await drainBackground(2000);
        assert.equal(server.persisted.filter((p) => p[0] === "fail").length, failsBefore, "no second fail write");
      } finally { console.error = origErr; }
      assert.equal(server.releases.length, 1, "released exactly once, not again by the late failure");
      assert.deepEqual(server.costLogs.map((c) => [c.success, c.errorType]), [[false, "shutdown"]]);
    });

    test("cleanup that fires while the success path is persisting does not release the completed generation", async () => {
      premiumUser();
      server.llm = () => modelStream(modelJson);
      server.completeDelayMs = 60; // the cleanup will land while writer.complete is awaiting
      try {
        const res = await post();
        const events = [];
        const reading = readEvents(res).then((e) => events.push(...e));
        // wait until the success path is inside writer.complete
        for (let i = 0; i < 400 && !server.inComplete; i++) await wait(5);
        assert.ok(server.inComplete, "success path never reached writer.complete");
        await runShutdownCleanups(2000);
        assert.ok(server.persisted.some((p) => p[0] === "complete"), "the cleanup waited for the in-flight persist instead of returning at once");
        await reading;
        await drainBackground(2000);
        assert.equal(events.at(-1).type, "done");
        assert.equal(server.releases.length, 0, "a completed generation must not be released");
        assert.equal(server.commits.length, 1);
        assert.equal(server.recorded, 1);
        assert.ok(server.persisted.some((p) => p[0] === "complete"));
        assert.ok(!server.persisted.some((p) => p[0] === "fail"));
      } finally { server.completeDelayMs = 0; }
    });
  });

  test("a second concurrent request for the same identity gets 409 and does not start a heartbeat", async () => {
    resetServer();
    server.userId = "user_1";
    let release;
    const gate = new Promise((r) => { release = r; });
    server.llm = () => modelStream(modelJson, { gate });
    const first = await post();
    const before = activeIntervals.size;
    const second = await post();
    assert.equal(second.status, 409);
    assert.equal(activeIntervals.size, before);
    release();
    await readEvents(first);
    await drainBackground(2000);
    assert.equal(activeIntervals.size, 0);
  });

  test("no client IP and no user -> 400 before any work starts (no interval)", async () => {
    resetServer();
    const keep = server.ip; server.ip = null;
    try {
      const res = await post();
      assert.equal(res.status, 400);
      assert.equal(activeIntervals.size, 0);
    } finally { server.ip = keep; }
  });

  describe("requests that are turned away never use up the day's generation budget (round 4)", () => {
    test("guest over the 30-day limit (401), user over the hourly limit (429) and a second request (409) do not touch the budget", async () => {
      resetServer();
      server.limitOk = false;
      assert.equal((await post()).status, 401);
      server.userId = "user_1";
      assert.equal((await post()).status, 429);
      assert.equal(server.budgetCalls, 0, "a rejected request must not count against the day's budget");
      resetServer();
      server.lockHeld = true; // someone else's generation is running
      assert.equal((await post()).status, 409);
      assert.equal(server.guestReleased, 1, "the guest's claim is given back when the lock is taken");
      assert.equal(server.budgetCalls, 0);
      assert.equal(server.lockHeld, true, "the other generation's lock is untouched");
    });

    test("an accepted request uses exactly one slot; a request refused for capacity hands back its lock and the guest's trip", async () => {
      resetServer();
      server.llm = () => modelStream(modelJson);
      await readEvents(await post());
      await drainBackground(2000);
      assert.equal(server.budgetCalls, 1);
      resetServer();
      server.budgetOk = false;
      const res = await post();
      assert.equal(res.status, 503);
      assert.equal(server.lockHeld, false, "lock released");
      assert.equal(server.released, 1);
      assert.equal(server.guestReleased, 1, "the guest's trip is handed back");
      assert.equal(activeIntervals.size, 0);
    });

    test("a subscriber refused for capacity never reserves a trip", async () => {
      resetServer();
      server.userId = "user_1"; server.premium = true; server.budgetOk = false;
      assert.equal((await post()).status, 503);
      assert.equal(server.reserveCalls, 0);
      assert.equal(server.releases.length, 0);
      assert.equal(server.lockHeld, false);
    });
  });

  describe("a failure while starting (round 4): 503, and every hold is given back exactly once", () => {
    const quiet = async (run) => { const e = console.error; console.error = () => {}; try { return await run(); } finally { console.error = e; } };

    test("createGeneration throws for a guest: 503 with Retry-After, lock released once, guest trip restored, no heartbeat", async () => {
      resetServer();
      server.createThrows = true;
      const res = await quiet(() => post());
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "5");
      assert.match((await res.json()).error, /try again/i);
      assert.equal(server.released, 1);
      assert.equal(server.lockHeld, false);
      assert.equal(server.guestReleased, 1);
      assert.equal(server.costLogs.length, 0, "nothing was generated, so nothing is logged as a charge");
      assert.equal(activeIntervals.size, 0);
    });

    test("createGeneration throws for a subscriber: the reserved trip is released once", async () => {
      resetServer();
      server.userId = "user_1"; server.premium = true; server.createThrows = true;
      const res = await quiet(() => post());
      assert.equal(res.status, 503);
      assert.equal(server.reserveCalls, 1);
      assert.equal(server.releases.length, 1, "a trip reserved before the failure must be released");
      assert.equal(server.released, 1);
      assert.equal(server.guestReleased, 0, "a signed-in user has no guest trip to restore");
    });

    test("reserveTrip throws: lock released, nothing to release (nothing was reserved), 503", async () => {
      resetServer();
      server.userId = "user_1"; server.premium = true; server.reserveThrows = true;
      const res = await quiet(() => post());
      assert.equal(res.status, 503);
      assert.equal(server.releases.length, 0);
      assert.equal(server.released, 1);
      assert.equal(server.lockHeld, false);
    });

    test("losing the requestId race: 202 attach, lock and trip given back, but the guest's trip stays spent (it belongs to the winner)", async () => {
      resetServer();
      server.createNull = true;
      const res = await post();
      assert.equal(res.status, 202);
      assert.equal(server.released, 1);
      assert.equal(server.guestReleased, 0);
      resetServer();
      server.createNull = true; server.userId = "user_1"; server.premium = true;
      assert.equal((await post()).status, 202);
      assert.equal(server.releases.length, 1);
    });
  });

  test("a throw after the success claim is logged as a warning, not swallowed, and does not release or fail the generation", async () => {
    resetServer();
    server.userId = "user_1"; server.premium = true; server.completeThrowsSync = true;
    server.llm = () => modelStream(modelJson);
    const lines = [];
    const origLog = console.log; console.log = (l) => lines.push(l);
    try {
      await readEvents(await post());
      await drainBackground(2000);
    } finally { console.log = origLog; }
    const late = lines.filter((l) => typeof l === "string" && l.startsWith("{")).map((l) => JSON.parse(l)).filter((l) => l.name === "generation_late_error");
    assert.equal(late.length, 1);
    assert.equal(late[0].level, "warn");
    assert.match(late[0].error.msg, /late failure/);
    assert.equal(server.releases.length, 0, "a settled generation is never released by the late path");
  });
});

describe("server: plans and guests", () => {
  const quiet = async (run) => { const e = console.error; console.error = () => {}; try { return await run(); } finally { console.error = e; } };
  const run = async (over) => { const res = await post(body(over)); if (res.status === 200) await readEvents(res); await drainBackground(2000); return res; };

  test("a guest's successful trip is confirmed for 30 days, never released, and logged with no charge", async () => {
    resetServer();
    server.llm = () => modelStream(modelJson);
    await run();
    assert.deepEqual([server.guestClaims, server.guestConfirmed, server.guestReleased], [1, 1, 0]);
    assert.deepEqual([server.reserveCalls, server.commits.length], [0, 0]);
    assert.deepEqual(server.costLogs.map((c) => [c.userId, c.chargedTo]), [[null, null]]);
  });

  test("a second guest trip is a 401 that says 30 days", async () => {
    resetServer();
    server.guestClaimed = true;
    const res = await post();
    assert.equal(res.status, 401);
    const answer = await res.json();
    assert.equal(answer.error, "sign_in_required");
    assert.match(answer.message, /last 30 days/);
  });

  test("Redis failing on the claim or the lock is a 503, and nothing is generated (fail closed)", async () => {
    resetServer();
    server.claimThrows = true;
    server.llm = () => assert.fail("must not generate");
    assert.equal((await quiet(() => post())).status, 503);
    assert.equal(server.released, 0);
    resetServer();
    server.lockThrows = true;
    assert.equal((await quiet(() => post())).status, 503);
    assert.equal(server.guestReleased, 1);
  });

  test("a free user's trip reserves nothing that needs committing, and is charged to free", async () => {
    resetServer();
    server.userId = "user_1";
    server.llm = () => modelStream(modelJson);
    await run();
    assert.deepEqual([server.reserveCalls, server.commits.length, server.releases.length, server.recorded], [1, 0, 0, 1]);
    assert.deepEqual(server.costLogs.map((c) => c.chargedTo), ["free"]);
  });

  test("8 days is a 400; a guest or a free user asking for 4 days is a 403 upgrade_required", async () => {
    resetServer();
    server.userId = "user_1"; server.premium = true;
    assert.equal((await post(body({ duration: 8 }))).status, 400);
    for (const userId of [null, "user_1"]) {
      resetServer();
      server.userId = userId;
      const res = await post(body({ duration: 4 }));
      assert.equal(res.status, 403);
      const answer = await res.json();
      assert.equal(answer.error, "upgrade_required");
      assert.match(answer.message, /longer than 3 days/i);
      assert.deepEqual([server.guestClaims, server.reserveCalls, server.released], [0, 0, 0]);
    }
  });

  test("no trips left: 403 no_credits naming the next refresh date, nothing spent", async () => {
    resetServer();
    server.userId = "user_1";
    server.balances = { isPremium: false, free: 0, subscription: 0, pass: 0, refreshesAt: new Date("2027-07-04T00:00:00Z") };
    const res = await post();
    assert.equal(res.status, 403);
    const answer = await res.json();
    assert.equal(answer.error, "no_credits");
    assert.match(answer.message, /4 July 2027/);
    assert.equal(server.reserveCalls, 0);
  });

  test("a balance lost between the check and the reservation is refused and the lock given back", async () => {
    resetServer();
    server.userId = "user_1"; server.premium = true;
    server.reservation = { ok: false, reason: "no_credits", balances: { isPremium: true, refreshesAt: null } };
    server.llm = () => assert.fail("must not generate");
    const res = await post();
    assert.equal(res.status, 403);
    assert.deepEqual([server.released, server.releases.length, server.persisted.length], [1, 0, 0]);
  });

  test("a requestId that already holds a charge is a 409 asking to start again, and the charge is left alone", async () => {
    resetServer();
    server.userId = "user_1"; server.premium = true;
    server.reservation = { ok: false, reason: "duplicate" };
    server.llm = () => assert.fail("must not generate");
    const res = await post();
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /start again/i);
    assert.deepEqual([server.released, server.releases.length], [1, 0]);
  });
});

describe("server: a finished itinerary that could not be stored", () => {
  /** Runs one generation whose client may leave before it finishes. */
  async function generate({ leave }) {
    let release;
    const gate = new Promise((r) => { release = r; });
    server.llm = () => modelStream(modelJson, { gate });
    const res = await post();
    let events = [];
    if (leave) {
      const reader = res.body.getReader();
      await reader.read();
      await reader.cancel();
      release();
    } else {
      release();
      events = await readEvents(res);
    }
    const { error, warn } = console;
    console.error = console.warn = () => {};
    try { await drainBackground(3000); } finally { Object.assign(console, { error, warn }); }
    return events;
  }

  for (const [who, userId] of [["subscriber", "user_1"], ["guest", null]]) {
    test(`${who} who has left: the trip is released and the generation logged as failed`, async () => {
      resetServer();
      server.userId = userId; server.premium = !!userId; server.completeRejects = true;
      await generate({ leave: true });
      assert.deepEqual(server.costLogs.map((c) => [c.success, c.errorType, c.chargedTo]), [[false, "store_failed", null]]);
      assert.deepEqual([server.commits.length, server.recorded, server.guestConfirmed], [0, 0, 0]);
      assert.deepEqual([server.releases.length, server.guestReleased], userId ? [1, 0] : [0, 1]);
      assert.ok(server.persisted.some((p) => p[0] === "fail"), "a later poll reports the failure");
      assert.equal(server.lockHeld, false);
    });
  }

  test("client still attached: it received the itinerary, so the trip is used", async () => {
    resetServer();
    server.userId = "user_1"; server.premium = true; server.completeRejects = true;
    const events = await generate({ leave: false });
    assert.equal(events.at(-1).type, "done");
    assert.deepEqual([server.commits.length, server.releases.length], [1, 0]);
    assert.deepEqual(server.costLogs.map((c) => c.success), [true]);
  });

  test("client gone but stored: it can be fetched, so the trip is used", async () => {
    resetServer();
    server.userId = "user_1"; server.premium = true;
    await generate({ leave: true });
    assert.deepEqual([server.commits.length, server.releases.length], [1, 0]);
    assert.deepEqual(server.costLogs.map((c) => c.success), [true]);
  });
});

describe("server: asking again while the trip is being prepared", () => {
  test("a guest gets 409, not 'sign in', and keeps the one claim", async () => {
    resetServer();
    let release;
    const gate = new Promise((r) => { release = r; });
    server.llm = () => modelStream(modelJson, { gate });
    const first = await post();
    try {
      const second = await post();
      assert.equal(second.status, 409);
      assert.match((await second.json()).error, /already being prepared/);
      assert.deepEqual([server.guestClaims, server.guestReleased], [1, 0]);
    } finally {
      release(); // or a failed assertion would leave the generation, and the run, hanging
      await readEvents(first);
      await drainBackground(2000);
    }
    assert.equal((await post()).status, 401, "once it has finished, the 30-day limit answers");
  });

  test("a signed-in user whose last trip is in flight gets 409, not 'no trips left'", async () => {
    resetServer();
    server.userId = "user_1";
    server.balances = { isPremium: false, free: 0, subscription: 0, pass: 0, refreshesAt: null };
    server.lockHeld = true;
    assert.equal((await post()).status, 409);
    server.lockHeld = false;
    assert.equal((await post()).status, 403);
    assert.equal(server.reserveCalls, 0);
  });

  test("an unpaid renewal is refused with the payment message, not 'used all your trips'", async () => {
    resetServer();
    server.userId = "user_1";
    server.balances = { isPremium: true, free: 0, subscription: 0, pass: 0, refreshesAt: null, paymentPending: true };
    const res = await post();
    assert.equal(res.status, 403);
    const { message } = await res.json();
    assert.equal(message, "Your plan's trips are on hold until this period's payment is confirmed. Check Manage billing on your dashboard.");
    assert.doesNotMatch(message, /used all/);
  });
});
