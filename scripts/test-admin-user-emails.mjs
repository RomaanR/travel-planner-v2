// Admin Users table: the live Cognito email lookup (src/lib/admin/userEmails.ts) driven with a fake Cognito client
// (no network), plus static guards that it stays server-only and admin-gated.
// Run: node --test scripts/test-admin-user-emails.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createEmailLookup, EMAIL_CACHE_MAX, EMAIL_CACHE_TTL_MS, EMAIL_CONCURRENCY, EMAIL_DEADLINE_MS, EMAIL_TIMEOUT_MS } from "../src/lib/admin/userEmails.ts";
import { adminFindUserBySub, createAdminSend } from "../src/lib/auth/admin.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

const ENV = { COGNITO_REGION: "us-east-2", COGNITO_USER_POOL_ID: "us-east-2_Pool" };
const sub = (n) => `${String(n).padStart(8, "0")}-aaaa-4bbb-8ccc-dddddddddddd`;
const emailOf = (id) => `person-${id.slice(0, 8)}@example.com`;
const named = (name, message = "boom") => Object.assign(new Error(message), { name });
const userReply = (id, email = emailOf(id)) => ({ Username: id, Enabled: true, UserAttributes: [{ Name: "sub", Value: id }, ...(email ? [{ Name: "email", Value: email }] : [])] });

/**
 * A fake send(): `handler(username)` answers AdminGetUser and `list(command.input)` answers ListUsers (nobody found by
 * default); every call is recorded with the options it was given.
 */
function fakeCognito(handler, list = async () => ({ Users: [] })) {
  const calls = [];
  const state = { inFlight: 0, maxInFlight: 0 };
  const send = async (command, options) => {
    calls.push({ name: command.constructor.name, input: command.input, options });
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try { return command.constructor.name === "ListUsersCommand" ? await list(command.input) : await handler(command.input.Username); } finally { state.inFlight--; }
  };
  return { send, calls, state };
}

function setup(handler, extra = {}, list) {
  const cognito = fakeCognito(handler, list);
  const logs = [];
  const lookup = createEmailLookup({ env: ENV, send: cognito.send, log: (name, fields) => logs.push({ name, ...fields }), ...extra });
  return { ...cognito, logs, lookup };
}

const listed = (email) => ({ Users: [{ Username: "Google_123", Attributes: [{ Name: "sub", Value: "x" }, ...(email ? [{ Name: "email", Value: email }] : [])] }] });

test("success: the email comes back, from AdminGetUser with the sub as Username on the configured pool", async () => {
  const id = sub(1);
  const { lookup, calls } = setup(async (u) => userReply(u));
  const out = await lookup([id]);
  assert.deepEqual(out.get(id), { kind: "email", email: emailOf(id) });
  assert.deepEqual(calls.map((c) => [c.name, c.input]), [["AdminGetUserCommand", { UserPoolId: "us-east-2_Pool", Username: id }]]);
});

test("not found by AdminGetUser and by ListUsers: Legacy account, not an error, and no failure is logged", async () => {
  const id = sub(2);
  const { lookup, logs, calls } = setup(async () => { throw named("UserNotFoundException"); });
  assert.deepEqual((await lookup([id])).get(id), { kind: "legacy" });
  assert.deepEqual(logs, []);
  assert.deepEqual(calls.map((c) => c.name), ["AdminGetUserCommand", "ListUsersCommand"]);
});

test("a Google user AdminGetUser cannot resolve is found by sub with ListUsers (Limit 1) and cached", async () => {
  const id = sub(70);
  const { lookup, calls } = setup(async () => { throw named("UserNotFoundException"); }, {}, async () => listed("g@example.com"));
  assert.deepEqual((await lookup([id])).get(id), { kind: "email", email: "g@example.com" });
  assert.deepEqual(calls[1].input, { UserPoolId: "us-east-2_Pool", Filter: `sub = "${id}"`, Limit: 1 });
  await lookup([id]);
  assert.equal(calls.length, 2, "cached");
});

test("ListUsers denied (permission not granted yet) is Unavailable, logged by name, never cached, never a crash", async () => {
  const id = sub(71);
  let allowed = false;
  const { lookup, calls, logs } = setup(async () => { throw named("UserNotFoundException"); }, {}, async () => { if (!allowed) throw named("AccessDeniedException", `not authorized for ${id}`); return listed("later@example.com"); });
  assert.deepEqual((await lookup([id])).get(id), { kind: "unavailable" });
  assert.deepEqual(logs, [{ name: "admin_user_emails_failed", failed: 1, asked: 1, errors: { AccessDeniedException: 1 } }]);
  assert.ok(!JSON.stringify(logs).includes(id));
  allowed = true;
  assert.deepEqual((await lookup([id])).get(id), { kind: "email", email: "later@example.com" });
  assert.equal(calls.length, 4, "asked again, not served from a cached failure");
});

test("a ListUsers match without an email is Unavailable", async () => {
  const id = sub(72);
  const { lookup } = setup(async () => { throw named("UserNotFoundException"); }, {}, async () => listed(null));
  assert.deepEqual((await lookup([id])).get(id), { kind: "unavailable" });
});

test("adminFindUserBySub refuses anything but a sub before building the filter", async () => {
  const sent = [];
  const send = async (c) => { sent.push(c); return { Users: [] }; };
  for (const bad of ['x" or username ^= "', `${sub(1)}" or sub = "${sub(2)}`, "user_abc", "", sub(1).toUpperCase()]) {
    await assert.rejects(adminFindUserBySub(bad, { env: ENV, send }), /not a sub/, bad);
  }
  assert.equal(sent.length, 0);
  assert.equal(await adminFindUserBySub(sub(1), { env: ENV, send }), null);
});

test("an id that looks like a filter injection is Legacy and never reaches Cognito", async () => {
  const bad = `${sub(1)}" or sub ^= "`;
  const { lookup, calls } = setup(async (u) => userReply(u));
  assert.deepEqual((await lookup([bad])).get(bad), { kind: "legacy" });
  assert.equal(calls.length, 0);
});

test("ids that are not a Cognito sub (Clerk-era, short ids) are Legacy account without any call", async () => {
  const ids = ["user_2abcDEF123", "a1b2c3d4", "", "tomb:xyz", sub(3).toUpperCase()];
  const { lookup, calls } = setup(async (u) => userReply(u));
  const out = await lookup(ids);
  for (const id of ids) assert.deepEqual(out.get(id), { kind: "legacy" }, id);
  assert.equal(calls.length, 0);
});

test("throttling is Unavailable, is logged by error name and count only, and is not cached", async () => {
  const id = sub(4);
  let throttle = true;
  const { lookup, calls, logs } = setup(async (u) => { if (throttle) throw named("TooManyRequestsException"); return userReply(u); });
  assert.deepEqual((await lookup([id])).get(id), { kind: "unavailable" });
  assert.deepEqual(logs, [{ name: "admin_user_emails_failed", failed: 1, asked: 1, errors: { TooManyRequestsException: 1 } }]);
  throttle = false;
  assert.deepEqual((await lookup([id])).get(id), { kind: "email", email: emailOf(id) });
  assert.equal(calls.length, 2, "a failed lookup is asked again next time");
});

test("a call slower than the timeout is Unavailable (2 s by default) and the page does not wait for it", async () => {
  assert.equal(EMAIL_TIMEOUT_MS, 2_000);
  const id = sub(5);
  const { lookup, logs } = setup(() => new Promise(() => {}), { timeoutMs: 25 });
  const started = Date.now();
  assert.deepEqual((await lookup([id])).get(id), { kind: "unavailable" });
  assert.ok(Date.now() - started < 1_000);
  assert.deepEqual(logs[0].errors, { LookupTimeout: 1 });
});

test("a timed-out call is really cancelled: its AbortSignal fires; a call that finished in time is not aborted", async () => {
  const [slow, fast] = [sub(80), sub(81)];
  const { lookup, calls } = setup((u) => (u === slow ? new Promise(() => {}) : Promise.resolve(userReply(u))), { timeoutMs: 25 });
  await lookup([slow, fast]);
  const signalOf = (id) => calls.find((c) => c.input.Username === id).options.abortSignal;
  assert.ok(signalOf(slow) instanceof AbortSignal);
  assert.equal(signalOf(slow).aborted, true);
  assert.equal(signalOf(fast).aborted, false);
});

test("the batch has a total budget (4 s by default): once spent, the rest are Unavailable, not asked and not cached", async () => {
  assert.equal(EMAIL_DEADLINE_MS, 4_000);
  const ids = Array.from({ length: 8 }, (_, i) => sub(90 + i));
  let slow = true;
  const { lookup, calls, logs } = setup(async (u) => { if (slow) await new Promise((r) => setTimeout(r, 30)); return userReply(u); }, { concurrency: 1, deadlineMs: 75, timeoutMs: 1_000 });
  const out = await lookup(ids);
  const kinds = ids.map((id) => out.get(id).kind);
  assert.ok(kinds.includes("email") && kinds.includes("unavailable"), kinds.join());
  assert.ok(calls.length < ids.length, "ids past the deadline are not asked");
  assert.equal(kinds.filter((k) => k === "unavailable").length, ids.length - calls.length + (logs[0].errors.LookupTimeout ?? 0), "skipped, plus at most the call cut off at the budget");
  assert.equal(logs[0].errors.DeadlineExceeded, ids.length - calls.length);
  slow = false;
  const again = await lookup(ids);
  assert.ok(ids.every((id) => again.get(id).kind === "email"), "skipped ids were not cached as failures");
});

test("a call running when the budget ends is cut off at the budget, not at its own longer timeout", async () => {
  const id = sub(99);
  const { lookup } = setup(() => new Promise(() => {}), { deadlineMs: 30, timeoutMs: 5_000 });
  const started = Date.now();
  assert.equal((await lookup([id])).get(id).kind, "unavailable");
  assert.ok(Date.now() - started < 1_000);
});

test("one failing lookup does not break the others", async () => {
  const [a, b, c, d] = [sub(10), sub(11), sub(12), sub(13)];
  const { lookup } = setup(async (u) => {
    if (u === b) throw named("InternalErrorException");
    if (u === c) throw named("UserNotFoundException");
    return userReply(u);
  });
  const out = await lookup([a, b, c, d]);
  assert.deepEqual([a, b, c, d].map((id) => out.get(id).kind), ["email", "unavailable", "legacy", "email"]);
});

test("a user with no email attribute is Unavailable, not a blank cell", async () => {
  const id = sub(14);
  const { lookup } = setup(async (u) => userReply(u, null));
  assert.deepEqual((await lookup([id])).get(id), { kind: "unavailable" });
});

test("never more than 5 lookups in flight, and all of them are made", async () => {
  assert.equal(EMAIL_CONCURRENCY, 5);
  const ids = Array.from({ length: 23 }, (_, i) => sub(100 + i));
  const { lookup, state, calls } = setup(async (u) => { await new Promise((r) => setTimeout(r, 5)); return userReply(u); });
  const out = await lookup(ids);
  assert.equal(state.maxInFlight, 5);
  assert.equal(calls.length, 23);
  assert.ok(ids.every((id) => out.get(id).kind === "email"));
});

test("duplicate ids are asked once", async () => {
  const id = sub(20);
  const { lookup, calls } = setup(async (u) => userReply(u));
  await lookup([id, id, id]);
  assert.equal(calls.length, 1);
});

test("a cache hit avoids a second call (emails and Legacy alike) until the 5 minute TTL passes", async () => {
  assert.equal(EMAIL_CACHE_TTL_MS, 300_000);
  const [real, legacy] = [sub(30), sub(31)];
  let t = 1_000;
  const { lookup, calls } = setup(async (u) => { if (u === legacy) throw named("UserNotFoundException"); return userReply(u); }, { now: () => t });
  await lookup([real, legacy]);
  t += EMAIL_CACHE_TTL_MS - 1;
  const again = await lookup([real, legacy]);
  assert.equal(calls.length, 3, "served from the cache (the Legacy one took a get and a list)");
  assert.deepEqual(again.get(real), { kind: "email", email: emailOf(real) });
  assert.deepEqual(again.get(legacy), { kind: "legacy" });
  t += 2;
  await lookup([real, legacy]);
  assert.equal(calls.length, 6, "expired entries are fetched again");
});

test("the cache is bounded: the oldest entry goes first", async () => {
  const ids = Array.from({ length: EMAIL_CACHE_MAX + 1 }, (_, i) => sub(1000 + i));
  const { lookup, calls } = setup(async (u) => userReply(u));
  await lookup(ids);
  assert.equal(calls.length, ids.length);
  await lookup([ids[ids.length - 1]]);
  assert.equal(calls.length, ids.length, "newest is still cached");
  await lookup([ids[0]]);
  assert.equal(calls.length, ids.length + 1, "oldest was evicted");
});

test("missing Cognito configuration: every row Unavailable, no call, no crash", async () => {
  const ids = [sub(40), sub(41)];
  for (const env of [{}, { COGNITO_REGION: "us-east-2" }, { COGNITO_USER_POOL_ID: "p" }, { COGNITO_REGION: " ", COGNITO_USER_POOL_ID: " " }]) {
    const cognito = fakeCognito(async (u) => userReply(u));
    const logs = [];
    const lookup = createEmailLookup({ env, send: cognito.send, log: (name, f) => logs.push({ name, ...f }) });
    const out = await lookup(ids);
    assert.deepEqual(ids.map((id) => out.get(id)), [{ kind: "unavailable" }, { kind: "unavailable" }], JSON.stringify(env));
    assert.equal(cognito.calls.length, 0);
    assert.deepEqual(logs, [{ name: "admin_user_emails_unconfigured", users: 2 }]);
  }
  // No fake client either (local dev): still no crash.
  const out = await createEmailLookup({ env: {} })(ids);
  assert.equal(out.get(ids[0]).kind, "unavailable");
});

test("nothing logged contains an email or an id, even when Cognito's own error message quotes them", async () => {
  const ids = [sub(50), sub(51), sub(52)];
  const { lookup, logs } = setup(async (u) => {
    const email = emailOf(u);
    if (u === ids[0]) throw named("TooManyRequestsException", `Rate exceeded for ${email} (${u})`);
    if (u === ids[1]) throw named("InternalErrorException", `failed for ${u} <${email}>`);
    return new Promise(() => {});
  }, { timeoutMs: 20 });
  await lookup(ids);
  assert.ok(logs.length > 0);
  const logged = JSON.stringify(logs);
  for (const id of ids) {
    assert.ok(!logged.includes(id), "id leaked");
    assert.ok(!logged.includes(id.slice(0, 8)), "id prefix leaked");
    assert.ok(!logged.includes(emailOf(id)), "email leaked");
  }
  assert.ok(!logged.includes("@"));
});

test("an error name that is not a plain short string cannot flood or break the log", async () => {
  const id = sub(60);
  const { lookup, logs } = setup(async () => { throw named("x".repeat(500)); });
  await lookup([id]);
  assert.equal(Object.keys(logs[0].errors)[0].length, 64);
  const { lookup: lookup2, logs: logs2 } = setup(async () => { throw null; });
  await lookup2([id]);
  assert.deepEqual(logs2[0].errors, { unknown: 1 });
});

// ─── createAdminSend ──────────────────────────────────────────────────────────

function fakeSdk(record) {
  return {
    CognitoIdentityProviderClient: class {
      constructor(config) { record.configs.push(config); }
      send(command, options) { record.sent.push({ command, options }); return Promise.resolve("reply"); }
    },
  };
}

test("createAdminSend builds the client with a single attempt and passes the abort signal on", async () => {
  const record = { configs: [], sent: [] };
  const send = createAdminSend(ENV, async () => fakeSdk(record));
  const signal = new AbortController().signal;
  assert.equal(await send("cmd", { abortSignal: signal }), "reply");
  await send("cmd2");
  assert.equal(record.configs.length, 1, "one shared client");
  assert.deepEqual(record.configs[0], { region: "us-east-2", maxAttempts: 1 });
  assert.equal(record.sent[0].options.abortSignal, signal);
});

test("createAdminSend does not remember a failed client start: the next call tries again", async () => {
  const record = { configs: [], sent: [] };
  let loads = 0;
  const send = createAdminSend(ENV, async () => { if (++loads === 1) throw new Error("module load failed"); return fakeSdk(record); });
  await assert.rejects(send("cmd"), /module load failed/);
  assert.equal(await send("cmd"), "reply");
  assert.equal(loads, 2);
});

test("createAdminSend needs the region and pool configured", () => {
  assert.throws(() => createAdminSend({}, async () => fakeSdk({ configs: [], sent: [] })), /not configured/);
});

// ─── Static guards ────────────────────────────────────────────────────────────

function sourceFiles(dir = "src") {
  return readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    return e.isDirectory() ? sourceFiles(path) : /\.(ts|tsx|mjs|cjs|js)$/.test(e.name) ? [path] : [];
  });
}

test("only the admin Users page and its view reach the email lookup; no client component and no API route does", () => {
  const importers = sourceFiles().filter((f) => /userEmails/.test(read(f).replace(/\/\/.*$/gm, "")) && !f.startsWith("src/lib/admin/userEmails"));
  assert.deepEqual(importers.sort(), ["src/app/admin/users/page.tsx", "src/components/admin/UsersView.tsx"]);
  // The view only takes its type; the lookup itself is called from the page.
  assert.match(read("src/components/admin/UsersView.tsx"), /import type \{ EmailLookup \} from "@\/lib\/admin\/userEmails"/);
  for (const f of sourceFiles()) {
    const text = read(f);
    if (/^\s*["']use client["']/m.test(text.slice(0, 400))) assert.ok(!/userEmails/.test(text), `${f} is a client component`);
  }
  assert.deepEqual(sourceFiles("src/app/api").filter((f) => /userEmails|adminGetUser/.test(read(f))), []);
  assert.ok(!/use client/.test(read("src/components/admin/UsersView.tsx")), "the view stays a server component");
});

test("the wiring module is server-only and the lookup is called after the admin gate", () => {
  assert.match(read("src/lib/admin/userEmailsServer.ts"), /^import "server-only";$/m);
  const page = read("src/app/admin/users/page.tsx");
  const gate = page.indexOf("if (!isAdmin(userId)) notFound();");
  assert.ok(gate > 0, "admin gate present");
  assert.ok(page.indexOf("lookupUserEmails(") > gate, "lookup after the gate");
  assert.match(page, /await auth\(\{ checkRevoked: true \}\)/);
});

test("the view shows an Email column next to the user id, the three outcomes, and an accurate note", () => {
  const view = read("src/components/admin/UsersView.tsx");
  assert.match(view, /\{ label: "User" \}, \{ label: "Email" \}, \{ label: "Joined" \}/);
  for (const text of ["Legacy account", "Unavailable"]) assert.ok(view.includes(text), text);
  assert.ok(view.includes("emails.get(u.id)"));
  assert.ok(!view.includes("live in Cognito, not in this database"), "old note replaced");
  assert.match(view, /not stored in this database[\s\S]*read live from Cognito[\s\S]*visible to the admin only/);
});

test("the privacy page says the administrator can see account emails in the admin tools", () => {
  assert.match(read("src/app/privacy/page.tsx"), /administrator to see the email addresses of accounts in our admin tools/);
});

test("the task role may ListUsers, on the same pool as the other Cognito admin actions", () => {
  const tf = read("infra/modules/ecs-service/main.tf");
  const statement = tf.match(/sid\s+= "CognitoAdminOwnPool"[\s\S]*?resources = \[statement\.value\]/)?.[0] ?? "";
  assert.match(statement, /"cognito-idp:AdminGetUser", "cognito-idp:ListUsers"\]/);
  assert.ok(!/ListUsers/.test(tf.replace(statement, "").replace(/\/\/.*$/gm, "")), "ListUsers appears only in that pool-scoped statement");
});

test("server-only is an explicit dependency", () => {
  assert.match(JSON.parse(read("package.json")).dependencies["server-only"], /^\^?\d/);
  assert.ok(JSON.parse(read("package-lock.json")).packages[""].dependencies["server-only"]);
});
