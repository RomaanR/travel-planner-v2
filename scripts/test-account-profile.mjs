// Sign-up details and profile: field rules, username policy, the profile and availability handlers, their
// limiters, the client logic (draft, gate) and the wiring that keeps personal data out of logs and caches.
// Fakes only: no database, Cognito or Redis. Run: node --test scripts/test-account-profile.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { validateProfile, namePrefill, FIELD_MESSAGES } from "../src/lib/account/profileRules.ts";
import { COUNTRIES, isCountryCode } from "../src/lib/account/countries.ts";
import { checkUsername, usernameKey } from "../src/lib/account/usernamePolicy.ts";
import { handleCreateProfile, handleGetProfile, handleUpdateProfile, handleUsernameAvailability } from "../src/lib/account/profileHandlers.ts";
import { TERMS_VERSION, PRIVACY_VERSION, MARKETING_CONSENT_VERSION } from "../src/lib/legal.ts";
import { userFromCookies } from "../src/lib/auth.ts";
import { draftFromProfile, emptyDraft, firstInvalid, serverFieldErrors, usernameProblem, PROFILE_FIELD_ORDER } from "../src/components/account/profileForm.ts";
import { markProfileComplete, profileGate, shouldGate, welcomeReturnTo, welcomeUrl } from "../src/components/account/gateRules.ts";
import { afterPress, watchPresses } from "../src/components/account/afterPress.ts";
import { clearSignupDraft, peekSignupDraft, saveSignupDetails } from "../src/components/account/signupDraft.ts";
import { PROD_ENV, SUB, post, json, logger, limiter, HIT, OUTAGE_CLOSED, makeToken, keyResolver } from "./test-auth-routes-helpers.mjs";

process.env.UPSTASH_REDIS_REST_URL = "https://example.invalid";
process.env.UPSTASH_REDIS_REST_TOKEN = "unused";
const rl = await import("../src/lib/ratelimit.ts");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

const NOW = Date.parse("2027-01-05T10:00:00Z");
const good = (over = {}) => ({
  firstName: "Ada", lastName: "Lovelace", username: "Ada_L", phone: "+44 7700 900123", country: "GB",
  marketingOptIn: false, acceptTerms: true, ...over,
});
const errorsFor = (over, create = true) => validateProfile(good(over), { create }).errors;
const valuesFor = (over, create = true) => validateProfile(good(over), { create }).values;

// ─── field rules ──────────────────────────────────────────────────────────────

test("names: 1 to 50 characters, any script, trimmed, NFC and single-spaced", () => {
  for (const name of ["A", "a".repeat(50), "Анна", "李", "محمد", "प्रिया", "Σοφία", "O'Brien", "O’Brien", "Jean-Luc", "St. John", "van der Berg"]) {
    assert.deepEqual(errorsFor({ firstName: name, lastName: name }), {}, name);
  }
  assert.equal(valuesFor({ firstName: "  Mary \t  Jane \n" }).firstName, "Mary Jane");
  assert.equal(valuesFor({ lastName: "José" }).lastName, "José", "NFC");
  // 50 characters outside the basic plane are 100 UTF-16 units and still 50 characters.
  assert.deepEqual(errorsFor({ firstName: "\u{20000}".repeat(50) }), {});
  for (const bad of ["", "   ", "a".repeat(51), "1Ada", "-Ada", "'Ada", ".Ada", "Ada2", "Ada_L", "<b>", "Ada@x", "Ada\u0000", 42, null, undefined]) {
    assert.equal(errorsFor({ firstName: bad }).firstName, FIELD_MESSAGES.firstName, JSON.stringify(bad));
    assert.equal(errorsFor({ lastName: bad }).lastName, FIELD_MESSAGES.lastName, JSON.stringify(bad));
  }
});

test("phone: optional; spaces, dashes and brackets dropped; + and 7 to 15 digits", () => {
  assert.equal(valuesFor({ phone: "+44 (0)7700-900 123" }).phone, "+4407700900123");
  assert.equal(valuesFor({ phone: "+1234567" }).phone, "+1234567");
  assert.equal(valuesFor({ phone: "+123456789012345" }).phone, "+123456789012345");
  for (const empty of ["", "  ", null, undefined]) {
    assert.deepEqual(errorsFor({ phone: empty }), {});
    assert.equal(valuesFor({ phone: empty }).phone, null);
  }
  for (const bad of ["+123456", "+1234567890123456", "07700900123", "+0123456789", "+44 7700 90012x", "++447700900123", 447700900123]) {
    assert.equal(errorsFor({ phone: bad }).phone, FIELD_MESSAGES.phone, String(bad));
  }
});

test("country: optional ISO 3166-1 alpha-2 from the static list", () => {
  assert.equal(valuesFor({ country: "LK" }).country, "LK");
  assert.equal(valuesFor({ country: "" }).country, null);
  for (const bad of ["XX", "gb", "GBR", "United Kingdom", 1]) assert.equal(errorsFor({ country: bad }).country, FIELD_MESSAGES.country, String(bad));
  assert.equal(COUNTRIES.length, 249);
  assert.equal(new Set(COUNTRIES.map((c) => c.code)).size, 249);
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
  for (const { code, name } of COUNTRIES) {
    assert.ok(names.of(code), `${code} is not a known region`);
    assert.ok(name.length > 1 && isCountryCode(code), code);
  }
});

test("terms must be literally true on create only; marketing defaults to no on create and must be said on update", () => {
  for (const bad of [false, "true", 1, undefined, null]) assert.equal(errorsFor({ acceptTerms: bad }).acceptTerms, FIELD_MESSAGES.acceptTerms, String(bad));
  assert.equal(errorsFor({ acceptTerms: undefined }, false).acceptTerms, undefined);
  assert.equal(valuesFor({ marketingOptIn: undefined }).marketingOptIn, false);
  assert.equal(errorsFor({ marketingOptIn: undefined }, false).marketingOptIn, FIELD_MESSAGES.marketingOptIn);
  for (const bad of ["yes", 1]) assert.equal(errorsFor({ marketingOptIn: bad }).marketingOptIn, FIELD_MESSAGES.marketingOptIn);
});

test("name prefill from a provider's full name; unusable parts are left empty", () => {
  assert.deepEqual(namePrefill("Ada Lovelace"), { firstName: "Ada", lastName: "Lovelace" });
  assert.deepEqual(namePrefill("  Jan  van der Berg "), { firstName: "Jan", lastName: "van der Berg" });
  assert.deepEqual(namePrefill("Cher"), { firstName: "Cher", lastName: "" });
  assert.deepEqual(namePrefill("R2D2 Unit"), { firstName: "", lastName: "Unit" });
  assert.deepEqual(namePrefill(undefined), { firstName: "", lastName: "" });
});

// ─── username policy ──────────────────────────────────────────────────────────

test("username format: 3 to 20 ASCII, starts with a letter, no double or trailing underscore", () => {
  for (const ok of ["abc", "a".repeat(20), "Ada_Lovelace", "a1_b2", "Zed99"]) assert.equal(checkUsername(ok), null, ok);
  for (const bad of ["", "ab", "a".repeat(21), "1abc", "_abc", "abc_", "a__b", "ab c", "ab-c", "ab.c", "abç", "аdmin", "abc\n"]) {
    assert.equal(checkUsername(bad), "format", JSON.stringify(bad));
  }
});

test("username: reserved, look-alike and offensive names are refused", () => {
  const refused = [
    "admin", "Root", "SUPPORT", "info", "null", "r00t", "sup_p0rt", "he1p", "bi1ling", "bi11ing", "m_e", "t34m", "offic1al",
    "Adm1n", "the_admin_1", "x4dmin99", "TravalBee", "trav4lbee_fan", "mr_0psisx", "x_fuck_x", "fu_ck", "a55hole", "sh1t", "cunt", "N4zi",
  ];
  for (const name of refused) assert.equal(checkUsername(name), "not_allowed", name);
});

test("username: ordinary names that only contain a short word stay usable", () => {
  for (const name of ["Scunthorpe", "Dickens", "teamwork", "information", "Sussex", "analyst", "Cockburn", "rootsie", "apiary", "Matthew"]) {
    assert.equal(checkUsername(name), null, name);
  }
  assert.equal(usernameKey("Ada_L"), "ada_l");
});

// ─── handlers ─────────────────────────────────────────────────────────────────

const USER = { userId: SUB, email: "ada@example.com", emailVerified: true, provider: "google", cognitoUsername: "Google_1", name: "Ada Lovelace" };

const dbError = (code, message = "Invalid prisma invocation: ada@example.com Lovelace +447700900123 Ada_L") =>
  Object.assign(new Error(message), { code, name: "PrismaClientKnownRequestError" });

const stored = (over = {}) => ({
  userId: SUB, firstName: "Ada", lastName: "Lovelace", username: "Ada_L", usernameKey: "ada_l", phone: "+447700900123", country: "GB",
  termsVersion: "old", privacyVersion: "old", termsAcceptedAt: new Date("2026-01-01"), marketingOptIn: false,
  marketingConsentAt: null, marketingConsentVersion: null, ...over,
});

/** An in-memory accountProfile table with the real unique rules. `fail` maps a method to an error. */
function table(rows = [], fail = {}) {
  const calls = [];
  const find = (where) => rows.find((r) => Object.entries(where).every(([k, v]) => r[k] === v)) ?? null;
  const run = (name, args, work) => {
    calls.push({ name, args });
    const f = fail[name];
    if (f) { const err = typeof f === "function" ? f(rows, args) : f; if (err) throw err; }
    return work();
  };
  return {
    rows,
    calls,
    names: () => calls.map((c) => c.name),
    findUnique: async (args) => run("findUnique", args, () => (find(args.where) ? { ...find(args.where) } : null)),
    create: async (args) => run("create", args, () => {
      if (rows.some((r) => r.userId === args.data.userId || r.usernameKey === args.data.usernameKey)) throw dbError("P2002");
      rows.push({ ...args.data });
      return { ...args.data };
    }),
    update: async (args) => run("update", args, () => {
      const row = find(args.where);
      if (!row) throw dbError("P2025");
      if (rows.some((r) => r !== row && r.usernameKey === args.data.usernameKey)) throw dbError("P2002");
      Object.assign(row, args.data);
      return { ...row };
    }),
  };
}

const deps = (over = {}) => ({
  env: PROD_ENV, log: logger(), getUser: async () => USER, profiles: table(), limitProfileWrite: limiter(), now: () => NOW, ...over,
});
const create = (d, body = good(), opts) => handleCreateProfile(post("/api/account/profile", body, opts), d);
const update = (d, body, opts) => {
  const source = post("/api/account/profile", body, opts);
  return handleUpdateProfile(new Request(source, { method: "PUT" }), d);
};

test("POST creates the profile for the session's user, stamping versions and times; userId and email from the body are ignored", async () => {
  const d = deps();
  const res = await create(d, good({ userId: "someone-else", email: "evil@example.com", usernameKey: "zzz", termsVersion: "1999" }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await json(res), {
    ok: true,
    complete: true,
    profile: { firstName: "Ada", lastName: "Lovelace", username: "Ada_L", phone: "+447700900123", country: "GB", marketingOptIn: false },
  });
  assert.deepEqual(d.profiles.rows, [stored({
    termsVersion: TERMS_VERSION, privacyVersion: PRIVACY_VERSION, termsAcceptedAt: new Date(NOW),
  })]);
  assert.deepEqual(d.limitProfileWrite.keys, [SUB]);
});

test("POST with marketing ticked records when and which wording", async () => {
  const d = deps();
  await create(d, good({ marketingOptIn: true }));
  assert.equal(d.profiles.rows[0].marketingOptIn, true);
  assert.deepEqual(d.profiles.rows[0].marketingConsentAt, new Date(NOW));
  assert.equal(d.profiles.rows[0].marketingConsentVersion, MARKETING_CONSENT_VERSION);
});

test("POST is create-only: an existing profile comes back unchanged, whatever the body says", async () => {
  const d = deps({ profiles: table([stored()]) });
  const res = await create(d, { firstName: "Mallory" });
  assert.equal(res.status, 200);
  assert.equal((await json(res)).profile.firstName, "Ada");
  assert.deepEqual(d.profiles.names(), ["findUnique"]);
});

test("POST names every bad field with a fixed sentence and never echoes the input", async () => {
  const d = deps();
  const res = await create(d, { firstName: "<script>", lastName: "", username: "admin", phone: "nope-ada", country: "zz" });
  assert.equal(res.status, 400);
  const body = await json(res);
  assert.equal(body.code, "VALIDATION");
  assert.deepEqual(body.fields, {
    firstName: FIELD_MESSAGES.firstName, lastName: FIELD_MESSAGES.lastName, username: FIELD_MESSAGES.usernameNotAllowed,
    phone: FIELD_MESSAGES.phone, country: FIELD_MESSAGES.country, acceptTerms: FIELD_MESSAGES.acceptTerms,
  });
  assert.doesNotMatch(JSON.stringify(body), /<script>|nope-ada/);
  assert.ok(!d.profiles.names().includes("create"));
});

test("P2002 both ways: this user's row already there is success, somebody else's username is USERNAME_TAKEN", async () => {
  // A second request from the same user wins between the read and the create.
  const raced = deps({ profiles: table([], { create: (rows) => { rows.push(stored()); return dbError("P2002"); } }) });
  const won = await create(raced);
  assert.equal(won.status, 200);
  assert.equal((await json(won)).complete, true);

  const taken = deps({ profiles: table([stored({ userId: "other" })]) });
  const res = await create(taken, good({ username: "ADA_L" }));
  assert.equal(res.status, 409);
  assert.equal((await json(res)).code, "USERNAME_TAKEN");
  assert.equal(taken.profiles.rows.length, 1);
});

test("without the table (P2021) GET, POST, PUT and the availability check are 503, never a redirect or a crash", async () => {
  const missing = () => table([], { findUnique: dbError("P2021"), create: dbError("P2021") });
  const got = await handleGetProfile(deps({ profiles: missing() }));
  assert.equal(got.status, 503);
  assert.equal(got.headers.get("location"), null);
  assert.equal((await json(got)).code, "UNAVAILABLE");
  assert.equal((await create(deps({ profiles: missing() }))).status, 503);
  assert.equal((await update(deps({ profiles: missing() }), good())).status, 503);
  const check = await handleUsernameAvailability(post("/api/account/username-availability", { username: "Ada_L" }), availability({ profiles: missing() }));
  assert.equal(check.status, 503);
});

test("GET: the profile, or incomplete with a name prefill", async () => {
  const none = await json(await handleGetProfile(deps()));
  assert.deepEqual(none, { ok: true, complete: false, profile: null, prefill: { firstName: "Ada", lastName: "Lovelace" } });
  const some = await json(await handleGetProfile(deps({ profiles: table([stored()]) })));
  assert.equal(some.complete, true);
  assert.equal(some.prefill, null);
  assert.deepEqual(Object.keys(some.profile).sort(), ["country", "firstName", "lastName", "marketingOptIn", "phone", "username"]);
});

test("unauthenticated and revoked sessions get 401 REAUTH_REQUIRED and touch nothing", async () => {
  const token = await makeToken({ claims: { auth_time: 1_700_000_000, name: "Ada Lovelace" } });
  const cookie = (n) => (n === "__Host-tb-id" ? token : undefined);
  const session = (revoked) => () => userFromCookies(cookie, { env: PROD_ENV, keyResolver, checkRevoked: true, revocation: { isRevoked: async () => revoked } });
  assert.equal((await session(false)()).name, "Ada Lovelace", "the ID token's name claim reaches the prefill");

  for (const getUser of [async () => null, session(true)]) {
    const d = deps({ getUser });
    for (const res of [await handleGetProfile(d), await create(d), await update(d, good())]) {
      assert.equal(res.status, 401);
      assert.equal((await json(res)).code, "REAUTH_REQUIRED");
    }
    assert.deepEqual(d.profiles.calls, []);
    assert.deepEqual(d.limitProfileWrite.keys, []);
  }
});

test("CSRF: a foreign or missing Origin, or a non-JSON body, is refused before anything runs", async () => {
  for (const headers of [{ origin: "https://evil.example" }, { origin: null }, { "content-type": "text/plain" }]) {
    const d = deps();
    for (const res of [await create(d, good(), { headers }), await update(d, good(), { headers })]) {
      assert.equal(res.status, 403);
      assert.equal((await json(res)).code, "CSRF");
    }
    assert.deepEqual(d.profiles.calls, []);
    const a = availability();
    const res = await handleUsernameAvailability(post("/api/account/username-availability", { username: "Ada_L" }, { headers }), a);
    assert.equal(res.status, 403);
    assert.equal(a.limitUsernameCheck.keys.length, 0);
  }
});

test("writes are limited per user and fail closed", async () => {
  for (const [outcome, status] of [[HIT, 429], [OUTAGE_CLOSED, 503]]) {
    const d = deps({ profiles: table([stored()]), limitProfileWrite: limiter(outcome) });
    assert.equal((await create(d)).status, status);
    assert.equal((await update(d, good())).status, status);
    assert.deepEqual(d.profiles.calls, []);
  }
});

test("PUT: updates editable fields only; no profile is 409", async () => {
  const none = await update(deps(), good());
  assert.equal(none.status, 409);
  assert.equal((await json(none)).ok, false);

  const d = deps({ profiles: table([stored()]) });
  const res = await update(d, good({ firstName: "Augusta", phone: "", country: "", userId: "other", termsVersion: "x", email: "e@x.io" }));
  assert.equal(res.status, 200);
  assert.deepEqual(d.profiles.rows, [stored({ firstName: "Augusta", phone: null, country: null })]);
  assert.deepEqual(d.profiles.calls.at(-1).args.where, { userId: SUB });
});

test("PUT: consent time and wording change only when the marketing choice changes, in both directions", async () => {
  const before = new Date("2026-02-02");
  const d = deps({ profiles: table([stored()]) });
  await update(d, good({ marketingOptIn: false }));
  assert.equal(d.profiles.rows[0].marketingConsentAt, null, "unchanged: no record");
  await update(d, good({ marketingOptIn: true }));
  assert.deepEqual(d.profiles.rows[0].marketingConsentAt, new Date(NOW));
  assert.equal(d.profiles.rows[0].marketingConsentVersion, MARKETING_CONSENT_VERSION);

  d.profiles.rows[0].marketingConsentAt = before;
  await update(d, good({ marketingOptIn: true }));
  assert.equal(d.profiles.rows[0].marketingConsentAt, before, "unchanged: the original time is kept");
  await update(d, good({ marketingOptIn: false }));
  assert.equal(d.profiles.rows[0].marketingOptIn, false);
  assert.deepEqual(d.profiles.rows[0].marketingConsentAt, new Date(NOW), "withdrawal is recorded");
});

test("PUT: a missing marketing choice is refused, so it can never withdraw or keep a consent by accident", async () => {
  const d = deps({ profiles: table([stored({ marketingOptIn: true })]) });
  const res = await update(d, { ...good(), marketingOptIn: undefined });
  assert.equal(res.status, 400);
  assert.equal(d.profiles.rows[0].marketingOptIn, true);
});

test("PUT: a taken username is USERNAME_TAKEN; a new one is checked; an unchanged one is not re-checked", async () => {
  const d = deps({ profiles: table([stored(), stored({ userId: "other", username: "Grace", usernameKey: "grace" })]) });
  const taken = await update(d, good({ username: "GRACE" }));
  assert.equal(taken.status, 409);
  assert.equal((await json(taken)).code, "USERNAME_TAKEN");
  const reserved = await update(d, good({ username: "support" }));
  assert.equal((await json(reserved)).fields.username, FIELD_MESSAGES.usernameNotAllowed);

  const old = deps({ profiles: table([stored({ username: "support", usernameKey: "support" })]) });
  assert.equal((await update(old, good({ username: "Support", firstName: "Augusta" }))).status, 200, "grandfathered");
});

test("nothing personal reaches the log or an error response", async () => {
  const personal = /Ada|Lovelace|447700900123|example\.com|prisma invocation/i;
  const runs = [
    deps({ profiles: table([], { findUnique: dbError("P2021") }) }),
    deps({ profiles: table([], { create: dbError("P1001") }) }),
    deps({ profiles: table([stored()], { update: dbError("P1001") }) }),
  ];
  const responses = [await handleGetProfile(runs[0]), await create(runs[1]), await update(runs[2], good())];
  for (const [i, d] of runs.entries()) {
    assert.equal(d.log.calls.length, 1);
    assert.deepEqual(d.log.calls[0].fields, { cause: "PrismaClientKnownRequestError" });
    assert.doesNotMatch(d.log.text(), personal);
    assert.doesNotMatch(JSON.stringify(await json(responses[i])), personal);
  }
});

// ─── availability ─────────────────────────────────────────────────────────────

function availability(over = {}) {
  return { env: PROD_ENV, log: logger(), clientIp: () => "203.0.113.9", limitUsernameCheck: limiter(), profiles: table([stored()]), ...over };
}
const check = (d, username) => handleUsernameAvailability(post("/api/account/username-availability", { username }), d);

test("availability: free, taken (any case), bad format and not allowed, without saying who holds a name", async () => {
  const d = availability();
  for (const [username, expected] of [
    ["Grace", { ok: true, available: true }],
    ["ADA_l", { ok: true, available: false, reason: "taken" }],
    ["a", { ok: true, available: false, reason: "format" }],
    ["adm1n", { ok: true, available: false, reason: "not_allowed" }],
  ]) {
    assert.deepEqual(await json(await check(d, username)), expected, username);
  }
  assert.equal(d.limitUsernameCheck.keys.length, 4, "every check counts");
});

test("availability: per-IP limit that fails closed; no client IP is refused", async () => {
  for (const [over, status] of [[{ limitUsernameCheck: limiter(HIT) }, 429], [{ limitUsernameCheck: limiter(OUTAGE_CLOSED) }, 503], [{ clientIp: () => null }, 400]]) {
    const d = availability(over);
    assert.equal((await check(d, "Grace")).status, status);
    assert.deepEqual(d.profiles.calls, []);
  }
});

test("account limiters: closed on an outage, keyed by user id or IP (/64 for IPv6)", async () => {
  const seen = [];
  const down = { limit: async (key) => { seen.push(key); throw new Error("redis"); } };
  for (const limit of [rl.limitUsernameCheck, rl.limitProfileWrite, rl.limitPasswordChange]) {
    assert.deepEqual(await limit("203.0.113.9", down), { allowed: false, unavailable: true });
  }
  await rl.limitUsernameCheck("2001:db8:1:2:aaaa:bbbb:cccc:dddd", down);
  assert.equal(seen.at(-1), "2001:0db8:0001:0002::/64");
  const source = read("src/lib/ratelimit.ts");
  for (const [name, window] of [["usernameCheckRatelimit", '30, "10 m"'], ["profileWriteRatelimit", '20, "1 h"'], ["passwordChangeRatelimit", '5, "15 m"']]) {
    assert.match(source, new RegExp(`${name} = new Ratelimit\\(\\{[^}]*slidingWindow\\(${window}\\)[^}]*analytics: false`), name);
  }
});

// ─── client: draft and saving after sign-up ───────────────────────────────────

const draft = (email = "Ada@Example.com") => ({ email, values: emptyDraft({ firstName: "Ada", acceptTerms: true }) });
const signedIn = { userId: "u-draft", email: "ada@example.com" };

test("sign-up details are posted only after this dialog verified the address and that account signed in", async () => {
  const posts = [];
  const save = async (values) => { posts.push(values); return { ok: true }; };
  assert.equal(await saveSignupDetails(null, "ada@example.com", signedIn, save), "skipped");
  assert.equal(await saveSignupDetails(draft(), null, signedIn, save), "skipped", "not from the confirm step");
  assert.equal(await saveSignupDetails(draft(), "other@example.com", signedIn, save), "skipped");
  assert.equal(await saveSignupDetails(draft(), "ada@example.com", { userId: "u2", email: "bob@example.com" }, save), "skipped");
  assert.equal(await saveSignupDetails(draft(), "ada@example.com", undefined, save), "skipped");
  assert.equal(posts.length, 0);
  assert.equal(await saveSignupDetails(draft(), "ada@example.com", signedIn, save), "saved");
  assert.deepEqual(posts, [draft().values]);
});

test("a failed save keeps the details for the same account only", async () => {
  clearSignupDraft();
  assert.equal(await saveSignupDetails(draft(), "ada@example.com", signedIn, async () => ({ ok: false })), "failed");
  assert.equal(peekSignupDraft("ADA@example.com").values.firstName, "Ada");
  assert.equal(peekSignupDraft("bob@example.com"), null);
  assert.equal(peekSignupDraft("ada@example.com"), null, "another account discarded it");
});

test("the default save posts to the profile route and treats a network failure as a failed save", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => { seen.push([url, init.method]); throw new Error("offline"); };
  try {
    assert.equal(await saveSignupDetails(draft(), "ada@example.com", signedIn), "failed");
  } finally {
    globalThis.fetch = realFetch;
    clearSignupDraft();
  }
  assert.deepEqual(seen, [["/api/account/profile", "POST"]]);
});

test("server field messages: only our own sentences are shown; a taken username lands on the field", () => {
  assert.deepEqual(serverFieldErrors({ ok: false, code: "USERNAME_TAKEN", message: "x" }), { username: FIELD_MESSAGES.usernameTaken });
  assert.deepEqual(
    serverFieldErrors({ ok: false, code: "VALIDATION", message: "x", fields: { phone: FIELD_MESSAGES.phone, firstName: "raw server text" } }),
    { phone: FIELD_MESSAGES.phone },
  );
  assert.equal(firstInvalid({ phone: "x", lastName: "y" }, PROFILE_FIELD_ORDER), "lastName");
  assert.equal(firstInvalid({ phone: undefined }, PROFILE_FIELD_ORDER), null);
  assert.deepEqual(draftFromProfile({ firstName: "A", lastName: "B", username: "abc", phone: null, country: null, marketingOptIn: true }),
    emptyDraft({ firstName: "A", lastName: "B", username: "abc", marketingOptIn: true }));
});

test("usernameProblem: free, taken, not allowed, and unknown when it cannot be checked", async () => {
  const answer = (status, body) => async () => ({ ok: status < 300, status, json: async () => body });
  assert.equal(await usernameProblem("abc", answer(200, { ok: true, available: true })), null);
  assert.equal(await usernameProblem("abc", answer(200, { ok: true, available: false, reason: "taken" })), FIELD_MESSAGES.usernameTaken);
  assert.equal(await usernameProblem("abc", answer(200, { ok: true, available: false, reason: "not_allowed" })), FIELD_MESSAGES.usernameNotAllowed);
  assert.equal(await usernameProblem("abc", answer(503, { ok: false, code: "UNAVAILABLE" })), undefined);
});

// ─── client: the gate ─────────────────────────────────────────────────────────

test("shouldGate: every exempt page and its children are left alone; lookalikes are not", () => {
  const exempt = ["/welcome", "/account", "/terms", "/privacy", "/cookies", "/refunds", "/support", "/faq", "/itinerary", "/shared", "/sample", "/admin", "/stream-test"];
  for (const path of exempt) {
    assert.equal(shouldGate(path), false, path);
    assert.equal(shouldGate(`${path}/x`), false, path);
  }
  for (const path of ["/", "/trips", "/trips/abc", "/curate", "/dashboard", "/pricing", "/news", "/welcomes", "/accounts", "/sharedx"]) {
    assert.equal(shouldGate(path), true, path);
  }
});

test("returnTo is same-origin and never /welcome, so there is no loop", () => {
  assert.equal(welcomeReturnTo("/trips?x=1"), "/trips?x=1");
  for (const bad of ["/welcome", "/welcome?returnTo=%2Ftrips", "/welcome/x", "/a/../welcome", "/..//evil.com", "/a/..//evil.com", "//evil.example", "https://evil.example", "", null, undefined]) {
    assert.equal(welcomeReturnTo(bad), "/", String(bad));
  }
  assert.equal(welcomeUrl("/trips", "?a=1&b=2"), "/welcome?returnTo=%2Ftrips%3Fa%3D1%26b%3D2");
  assert.equal(shouldGate(new URL(welcomeUrl("/trips", ""), "http://h.test").pathname), false);
});

const at = (pathname, search = "") => () => ({ pathname, search });
const profileAnswer = (body, ok = true) => {
  const calls = [];
  const fn = async (url) => { calls.push(url); return { ok, json: async () => body }; };
  fn.calls = calls;
  return fn;
};

test("gate: an incomplete profile is sent to /welcome with a way back, asked once per user", async () => {
  const f = profileAnswer({ ok: true, complete: false });
  assert.equal(await profileGate("gate-1", at("/curate", "?to=Rome"), f), "/welcome?returnTo=%2Fcurate%3Fto%3DRome");
  assert.equal(await profileGate("gate-1", at("/trips"), f), null);
  assert.deepEqual(f.calls, ["/api/account/profile"]);
});

test("gate: nothing is asked on exempt pages, and it fails open", async () => {
  const f = profileAnswer({ ok: true, complete: false });
  assert.equal(await profileGate("gate-2", at("/itinerary"), f), null);
  assert.equal(f.calls.length, 0);
  assert.ok(await profileGate("gate-2", at("/trips"), f), "asked on the first page that is not exempt");

  assert.equal(await profileGate("gate-3", at("/"), profileAnswer({ ok: false }, false)), null, "503 without the table");
  assert.equal(await profileGate("gate-4", at("/"), async () => { throw new Error("offline"); }), null);
  assert.equal(await profileGate("gate-5", at("/"), profileAnswer({ ok: true, complete: true })), null);
  assert.equal(await profileGate("gate-6", at("/"), profileAnswer({})), null, "only a clear 'incomplete' redirects");
});

test("gate: a saved profile is never sent back, even when the answer was already on its way", async () => {
  markProfileComplete("gate-7");
  const f = profileAnswer({ ok: true, complete: false });
  assert.equal(await profileGate("gate-7", at("/"), f), null);
  assert.equal(f.calls.length, 0);

  const late = async () => { markProfileComplete("gate-8"); return { ok: true, json: async () => ({ complete: false }) }; };
  assert.equal(await profileGate("gate-8", at("/"), late), null);

  let path = "/trips";
  const moved = async () => { path = "/terms"; return { ok: true, json: async () => ({ complete: false }) }; };
  assert.equal(await profileGate("gate-9", () => ({ pathname: path, search: "" }), moved), null, "the user went to an exempt page");
});

// ─── client: blur errors and the click that caused them ───────────────────────

test("afterPress: immediate from the keyboard; during a mouse press or a tap, only after the click", async () => {
  const target = new EventTarget();
  watchPresses(target);
  watchPresses(target);
  const fire = (type) => target.dispatchEvent(new Event(type));
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const runs = [];
  afterPress(() => runs.push("tab"));
  assert.deepEqual(runs, ["tab"]);

  for (const [name, before, after] of [
    ["mouse", ["pointerdown"], ["pointerup", "mouseup"]],
    ["tap", ["pointerdown", "pointerup"], ["mouseup"]],
    ["scroll", ["pointerdown"], ["pointercancel"]],
  ]) {
    before.forEach(fire);
    afterPress(() => runs.push(name));
    await tick();
    assert.notEqual(runs.at(-1), name, `${name}: waits while the press lasts`);
    after.forEach(fire);
    assert.notEqual(runs.at(-1), name, `${name}: not before the click event`);
    await tick();
    assert.equal(runs.at(-1), name);
  }
  assert.equal(runs.length, 4, "each ran once");
});

// ─── wiring ───────────────────────────────────────────────────────────────────

test("sign-up dialog: saves before the app hears of the sign-in, sends only email, password and token to sign-up", () => {
  const src = read("src/components/auth/AuthDialog.tsx");
  assert.ok(src.indexOf("await saveSignupDetails(") > 0 && src.indexOf("await saveSignupDetails(") < src.indexOf("await onSignedIn()"));
  assert.match(src, /authFetch\("\/api\/auth\/sign-up", \{ email, password: state\.password, turnstileToken: token \?\? undefined \}\)/);
  assert.match(src, /name="email" autoComplete="username"/);
  assert.match(src, /select:not\(:disabled\)/);
  assert.match(src, /step !== "sign-up" && step !== "code"/);
  assert.doesNotMatch(src, /By continuing you agree/);
  const fields = read("src/components/account/ProfileFields.tsx");
  // Nothing on the step can change while the username is being checked.
  const step = src.slice(src.indexOf('case "sign-up":\n        return ('), src.indexOf('case "code":\n        return ('));
  assert.ok(step.length > 0 && !step.includes("disabled={busy"));
  assert.match(src, /const locked = busy \|\| checking;/);
  // Blur errors wait for the press that caused them.
  assert.match(src, /onBlur=\{\(\) => afterPress\(/);
  assert.match(fields, /afterPress\(\(\) => \{\s*const error = draftErrors/);
  for (const token of ["given-name", "family-name", "nickname", '"tel"', '"country"']) assert.ok(fields.includes(token), token);
});

test("personal details never go to web storage or the console", () => {
  for (const file of readdirSync(new URL("../src/components/account/", import.meta.url))) {
    if (file === "AccountActions.tsx") continue; // only removes the trips cache on deletion
    assert.doesNotMatch(read(`src/components/account/${file}`), /localStorage|sessionStorage|document\.cookie|console\./, file);
  }
});

test("account and welcome are private: network only in the service worker, noindex, revocation checked", () => {
  assert.match(read("src/app/sw.ts"), /url\.pathname\.startsWith\("\/account"\) \|\| url\.pathname\.startsWith\("\/welcome"\)\),\s*handler: new NetworkOnly\(\)/);
  for (const page of ["src/app/account/page.tsx", "src/app/welcome/page.tsx"]) {
    assert.match(read(page), /getCurrentUser\(\{ checkRevoked: true \}\)/, page);
    assert.match(read(page), /robots:\s*\{\s*index:\s*false/, page);
  }
  assert.match(read("src/app/layout.tsx"), /<AuthProvider>\s*<ProfileGate \/>/);
});

test("legal pages show the fixed versions that consent records carry", () => {
  for (const [page, constant] of [["src/app/terms/page.tsx", "TERMS_VERSION"], ["src/app/privacy/page.tsx", "PRIVACY_VERSION"]]) {
    assert.match(read(page), new RegExp(`formatTripDate\\(${constant}\\)`), page);
    assert.doesNotMatch(read(page), /new Date\(\)/, page);
  }
  const privacy = read("src/app/privacy/page.tsx").replace(/\s+/g, " ");
  for (const phrase of [/first and last name and the username/, /mobile number/, /your country/, /versions of the Terms/, /marketing consent on your account page/, /account page/]) {
    assert.match(privacy, phrase);
  }
});

test("the SQL file creates exactly the model's columns, with the unique index and row level security", () => {
  const model = read("prisma/schema.prisma").match(/model AccountProfile \{\n([\s\S]*?)\n\}/)[1];
  const sql = read("docs/sql/2026-12-account-profile.sql");
  const fields = [...model.matchAll(/^ {2}(\w+)\s/gm)].map((m) => m[1]);
  const columns = [...sql.matchAll(/^ {4}"(\w+)" /gm)].map((m) => m[1]);
  assert.deepEqual(columns, fields);
  assert.match(sql, /CHECK \("usernameKey" = lower\("username"\)\)/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS "AccountProfile_usernameKey_key"/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /^BEGIN;[\s\S]*^COMMIT;/m);
  assert.doesNotMatch(model, /@relation|UserProfile/);
});
