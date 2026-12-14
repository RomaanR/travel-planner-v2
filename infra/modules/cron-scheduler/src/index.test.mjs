import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHandler } from "./index.mjs";

const SECRET = "s3cr3t-value-for-tests";
const BASE = "https://staging.example.test";

// Builds a handler with a scripted fetch: each entry is a status number or an Error to throw.
function setup(script) {
  const calls = [];
  const logs = [];
  const sleeps = [];
  const steps = [...script];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    const next = steps.shift();
    if (next instanceof Error) throw next;
    return { status: next, body: { cancel: async () => {} } };
  };
  const handler = createHandler({
    baseUrl: BASE,
    getSecret: async () => SECRET,
    fetchFn,
    sleep: async (ms) => void sleeps.push(ms),
    log: (line) => logs.push(line),
  });
  return { handler, calls, logs, sleeps };
}

describe("cron invoker", () => {
  it("rejects unknown and malformed jobs without any request", async () => {
    for (const event of [{ job: "drop" }, { job: "toString" }, {}, undefined, { job: 5 }]) {
      const { handler, calls } = setup([202]);
      await assert.rejects(handler(event), /Unknown cron job/);
      assert.equal(calls.length, 0);
    }
  });

  it("sends the right URL and bearer header for each job", async () => {
    for (const [job, path] of [["cleanup", "/api/cron/cleanup"], ["news", "/api/cron/news"]]) {
      const { handler, calls } = setup([202]);
      await handler({ job });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, `${BASE}${path}`);
      assert.equal(calls[0].init.method, "GET");
      assert.equal(calls[0].init.headers.authorization, `Bearer ${SECRET}`);
      assert.ok(calls[0].init.signal instanceof AbortSignal);
    }
  });

  it("treats 202 as success", async () => {
    const { handler, sleeps } = setup([202]);
    assert.deepEqual(await handler({ job: "news" }), { job: "news", status: 202 });
    assert.deepEqual(sleeps, []);
  });

  it("throws on 401 without retrying", async () => {
    const { handler, calls, sleeps } = setup([401, 202]);
    await assert.rejects(handler({ job: "cleanup" }), /failed: 401/);
    assert.equal(calls.length, 1);
    assert.deepEqual(sleeps, []);
  });

  it("does not retry other 4xx or unexpected 2xx", async () => {
    for (const status of [404, 200]) {
      const { handler, calls } = setup([status, 202]);
      await assert.rejects(handler({ job: "cleanup" }), new RegExp(`failed: ${status}`));
      assert.equal(calls.length, 1);
    }
  });

  it("retries once on 502 then throws", async () => {
    const { handler, calls, sleeps } = setup([502, 502, 202]);
    await assert.rejects(handler({ job: "news" }), /failed: 502/);
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [2000]);
  });

  it("succeeds when the retry after a 503 gets 202", async () => {
    const { handler, calls } = setup([503, 202]);
    assert.deepEqual(await handler({ job: "news" }), { job: "news", status: 202 });
    assert.equal(calls.length, 2);
  });

  it("retries a network error once, then succeeds or throws", async () => {
    const timeout = Object.assign(new Error("aborted"), { name: "TimeoutError" });
    const ok = setup([timeout, 202]);
    assert.equal((await ok.handler({ job: "cleanup" })).status, 202);
    assert.equal(ok.calls.length, 2);

    const bad = setup([timeout, new TypeError("fetch failed"), 202]);
    await assert.rejects(bad.handler({ job: "cleanup" }), /failed: TypeError/);
    assert.equal(bad.calls.length, 2);
  });

  it("never exposes the secret in logs or error messages", async () => {
    const outputs = [];
    const original = console.log;
    console.log = (...args) => outputs.push(args.join(" "));
    try {
      for (const script of [[202], [401], [502, 502], [new Error(`boom ${"x"}`), 202]]) {
        const { handler, logs } = setup(script);
        try {
          await handler({ job: "news" });
        } catch (e) {
          outputs.push(e.message);
        }
        outputs.push(JSON.stringify(logs));
      }
    } finally {
      console.log = original;
    }
    assert.ok(outputs.length > 0);
    for (const text of outputs) {
      assert.ok(!text.includes(SECRET), "secret leaked");
      assert.ok(!/authorization|bearer/i.test(text), "auth header leaked");
    }
  });

  it("logs the status and job on failure", async () => {
    const { handler, logs } = setup([401]);
    await assert.rejects(handler({ job: "cleanup" }));
    assert.deepEqual(logs[0], { level: "error", job: "cleanup", attempt: 1, status: 401, error: undefined, outcome: "failed" });
  });
});
