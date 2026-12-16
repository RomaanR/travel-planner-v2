// Sign-in dialog logic (src/components/auth/authFlow.ts): step machine, error copy, password rule,
// returnTo builder, API helper, session probe. Run: node --test scripts/test-auth-ui-flow.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  CODE_RESEND_COOLDOWN_MS, NOTICES, authFetch, buildReturnTo, checkPassword, cooldownSeconds, deleteAccountMessage,
  flowReducer, googleStartUrl, needsGoogleReauth, tabTrapTarget, initialFlowState, isAuthErrorCode, isCodeComplete, isPlausibleEmail, messageForCode,
  normalizeEmail, normalizeReturnTo, probeSession, probeSessionWithRetry,
} from "../src/components/auth/authFlow.ts";

const CODES = [
  "BAD_REQUEST", "INVALID_CREDENTIALS", "USER_NOT_CONFIRMED", "USER_EXISTS", "INVALID_PASSWORD", "CODE_MISMATCH", "CODE_EXPIRED",
  "RATE_LIMITED", "ACCOUNT_USES_GOOGLE", "CAPTCHA_FAILED", "DISPOSABLE_EMAIL", "UNAVAILABLE", "CSRF", "REAUTH_REQUIRED", "VALIDATION", "USERNAME_TAKEN",
];

const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

// ─── error copy ───────────────────────────────────────────────────────────────

test("every contract error code has the specified friendly message", () => {
  const exact = {
    INVALID_CREDENTIALS: "Incorrect email or password.",
    USER_NOT_CONFIRMED: "Check your email for a verification code.",
    USER_EXISTS: "An account with this email already exists. Try signing in.",
    ACCOUNT_USES_GOOGLE: "This email uses Google sign-in.",
    INVALID_PASSWORD: "Use at least 10 characters with upper and lower case letters and a number.",
    RATE_LIMITED: "Too many attempts. Please try again shortly.",
    DISPOSABLE_EMAIL: "Please use a permanent email address.",
    CAPTCHA_FAILED: "Verification failed. Please retry.",
    UNAVAILABLE: "Service temporarily unavailable. Please try again.",
  };
  for (const [code, msg] of Object.entries(exact)) assert.equal(messageForCode(code), msg, code);
  for (const code of CODES) {
    assert.ok(isAuthErrorCode(code));
    assert.ok(messageForCode(code).length > 10, code);
  }
  assert.match(messageForCode("CODE_MISMATCH"), /not correct/);
  assert.match(messageForCode("CODE_EXPIRED"), /expired/);
});

test("codes are distinct where they must be, and copy never names the technology (brand rule)", () => {
  const msgs = new Set(CODES.map(messageForCode));
  assert.ok(msgs.size >= CODES.length - 2, "BAD_REQUEST / CSRF may share generic wording only");
  for (const code of CODES) assert.doesNotMatch(messageForCode(code), /\bAI\b|cognito|clerk|exception/i);
});

test("unknown codes and prototype keys fall back to the generic message", () => {
  for (const bad of ["NOPE", "", undefined, null, 42, "constructor", "__proto__", "toString"]) {
    assert.equal(messageForCode(bad), messageForCode("BAD_REQUEST"), String(bad));
    assert.equal(isAuthErrorCode(bad), false);
  }
});

test("delete-account copy: Google users are told to sign in with Google again; password users get a plain wrong-password message", () => {
  assert.match(deleteAccountMessage("REAUTH_REQUIRED", "google"), /Google/);
  assert.doesNotMatch(deleteAccountMessage("REAUTH_REQUIRED", "password"), /Google/);
  assert.equal(deleteAccountMessage("INVALID_CREDENTIALS", "password"), "Incorrect password.");
  assert.equal(deleteAccountMessage("RATE_LIMITED", "password"), messageForCode("RATE_LIMITED"));
  assert.equal(deleteAccountMessage("weird", null), messageForCode("BAD_REQUEST"));
});

// ─── password rule and small validators ──────────────────────────────────────

test("password rule needs 10+ characters, an upper case letter, a lower case letter and a digit", () => {
  assert.equal(checkPassword("Abcdefgh1").valid, false, "9 chars");
  assert.equal(checkPassword("Abcdefghi1").valid, true, "exactly 10");
  assert.equal(checkPassword("abcdefghi1").valid, false, "no upper");
  assert.equal(checkPassword("ABCDEFGHI1").valid, false, "no lower");
  assert.equal(checkPassword("Abcdefghij").valid, false, "no digit");
  assert.deepEqual(checkPassword("abc"), { length: false, upper: false, lower: true, digit: false, valid: false });
  assert.deepEqual(checkPassword(""), { length: false, upper: false, lower: false, digit: false, valid: false });
  assert.equal(checkPassword("Abcdefghi1 !é").valid, true, "symbols and spaces are allowed");
});

test("email is trimmed; code must be exactly six digits; cooldown counts down in whole seconds", () => {
  assert.equal(normalizeEmail("  a@b.co \n"), "a@b.co");
  assert.equal(isPlausibleEmail(" a@b.co "), true);
  assert.equal(isPlausibleEmail("a@b"), false);
  assert.equal(isCodeComplete("123456"), true);
  assert.equal(isCodeComplete("12345"), false);
  assert.equal(isCodeComplete("1234567"), false);
  assert.equal(isCodeComplete("12345a"), false);
  assert.equal(CODE_RESEND_COOLDOWN_MS, 30_000);
  assert.equal(cooldownSeconds(31_000, 1_000), 30);
  assert.equal(cooldownSeconds(1_001, 1_000), 1);
  assert.equal(cooldownSeconds(1_000, 1_000), 0);
  assert.equal(cooldownSeconds(500, 1_000), 0);
});

// ─── returnTo ─────────────────────────────────────────────────────────────────

test("returnTo is path + query, never absolute", () => {
  assert.equal(buildReturnTo("/itinerary", "?a=1&b=two"), "/itinerary?a=1&b=two");
  assert.equal(buildReturnTo("/trips", ""), "/trips");
  assert.equal(buildReturnTo("/", "?"), "/");
  assert.equal(buildReturnTo("/x", "no-question-mark"), "/x");
  for (const bad of ["https://evil.example/", "//evil.example", "/\\evil.example", "evil", "", "/a\\b", "/a\nb"]) {
    assert.equal(buildReturnTo(bad, "?q=1"), "/", JSON.stringify(bad));
  }
  assert.equal(buildReturnTo("/p".padEnd(3000, "a"), "?q=1"), "/", "oversized falls back");
  const huge = buildReturnTo("/p", `?${"q=".padEnd(3000, "a")}`);
  assert.equal(huge, "/p", "oversized query is dropped, path kept");
});

test("returnTo drops auth_error so a failed attempt is not replayed, and keeps other params", () => {
  assert.equal(buildReturnTo("/itinerary", "?auth_error=google"), "/itinerary");
  assert.equal(buildReturnTo("/itinerary", "?x=1&auth_error=google&y=2"), "/itinerary?x=1&y=2");
});

test("normalizeReturnTo accepts a caller path with query, drops the hash, rejects absolute URLs", () => {
  assert.equal(normalizeReturnTo("/trips?x=1#top"), "/trips?x=1");
  assert.equal(normalizeReturnTo("/trips#top"), "/trips");
  assert.equal(normalizeReturnTo("https://evil.example/trips"), "/");
  assert.equal(normalizeReturnTo("//evil.example"), "/");
});

test("google start URL encodes returnTo", () => {
  assert.equal(googleStartUrl("/itinerary?a=1&b=2"), "/api/auth/google/start?returnTo=%2Fitinerary%3Fa%3D1%26b%3D2");
  const u = new URL(googleStartUrl("/x?y=z&w=1"), "http://h.test");
  assert.equal(u.searchParams.get("returnTo"), "/x?y=z&w=1");
  assert.equal(u.searchParams.get("w"), null, "the inner query must not leak into the outer one");
});

// ─── authFetch ────────────────────────────────────────────────────────────────

test("authFetch posts JSON, same-origin, with no hand-set Origin header", async () => {
  let seen;
  const res = await authFetch("/api/auth/sign-in", { email: "a@b.co", password: "pw" }, async (url, init) => {
    seen = { url, init };
    return jsonRes(200, { ok: true, user: { userId: "u1" } });
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.user, { userId: "u1" });
  assert.equal(seen.url, "/api/auth/sign-in");
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.credentials, "same-origin");
  assert.equal(seen.init.headers["Content-Type"], "application/json");
  assert.equal(Object.keys(seen.init.headers).some((h) => h.toLowerCase() === "origin"), false);
  assert.deepEqual(JSON.parse(seen.init.body), { email: "a@b.co", password: "pw" });
});

test("authFetch: undefined optional fields are not sent (no turnstileToken when there is no widget)", async () => {
  let body;
  await authFetch("/api/auth/sign-up", { email: "a@b.co", password: "x", turnstileToken: undefined }, async (_u, init) => {
    body = init.body;
    return jsonRes(200, { ok: true });
  });
  assert.equal("turnstileToken" in JSON.parse(body), false);
});

test("authFetch: PUT when asked, and VALIDATION keeps its field names", async () => {
  let method;
  const fields = { phone: "x" };
  const res = await authFetch("/api/account/profile", {}, async (_u, init) => {
    method = init.method;
    return jsonRes(400, { ok: false, code: "VALIDATION", message: "raw server text", fields });
  }, "PUT");
  assert.equal(method, "PUT");
  assert.deepEqual(res, { ok: false, code: "VALIDATION", message: messageForCode("VALIDATION"), fields });
});

test("authFetch: a network failure is UNAVAILABLE and never throws", async () => {
  const res = await authFetch("/api/auth/sign-in", {}, async () => { throw new TypeError("Failed to fetch"); });
  assert.deepEqual(res, { ok: false, code: "UNAVAILABLE", message: messageForCode("UNAVAILABLE") });
});

test("authFetch maps every contract failure code to its own copy", async () => {
  for (const code of CODES) {
    const res = await authFetch("/x", {}, async () => jsonRes(400, { ok: false, code, message: "raw server text" }));
    assert.equal(res.ok, false);
    assert.equal(res.code, code);
    assert.equal(res.message, messageForCode(code));
  }
});

test("authFetch never surfaces raw server error text", async () => {
  const leak = "NotAuthorizedException: SECRET stack at line 12 clientId=abc";
  const bodies = [
    { ok: false, code: "INVALID_CREDENTIALS", message: leak },
    { ok: false, code: "TOTALLY_NEW_CODE", message: leak },
    { ok: false, message: leak },
    { error: leak },
  ];
  for (const body of bodies) {
    for (const status of [400, 401, 500]) {
      const res = await authFetch("/x", {}, async () => jsonRes(status, body));
      assert.equal(res.ok, false);
      assert.ok(!JSON.stringify(res).includes("SECRET"), JSON.stringify(res));
      assert.ok(!JSON.stringify(res).includes("Exception"), JSON.stringify(res));
    }
  }
});

test("authFetch: unreadable bodies are classified by HTTP status", async () => {
  const noJson = (status) => async () => ({ ok: status < 300, status, json: async () => { throw new SyntaxError("Unexpected token <"); } });
  assert.equal((await authFetch("/x", {}, noJson(502))).code, "UNAVAILABLE");
  assert.equal((await authFetch("/x", {}, noJson(500))).code, "UNAVAILABLE");
  assert.equal((await authFetch("/x", {}, noJson(429))).code, "RATE_LIMITED");
  assert.equal((await authFetch("/x", {}, noJson(403))).code, "CSRF");
  assert.equal((await authFetch("/x", {}, noJson(400))).code, "BAD_REQUEST");
  assert.equal((await authFetch("/x", {}, noJson(200))).code, "UNAVAILABLE", "a 200 that is not JSON is not success");
});

test("authFetch: success needs both HTTP 2xx and ok:true", async () => {
  assert.equal((await authFetch("/x", {}, async () => jsonRes(200, { ok: false, code: "RATE_LIMITED" }))).code, "RATE_LIMITED");
  assert.equal((await authFetch("/x", {}, async () => jsonRes(200, {}))).ok, false);
  assert.equal((await authFetch("/x", {}, async () => jsonRes(500, { ok: true }))).ok, false);
  assert.equal((await authFetch("/x", {}, async () => jsonRes(200, null))).ok, false);
});

// ─── session probe ────────────────────────────────────────────────────────────

test("probeSession reads signed-in, signed-out and rejects malformed answers", async () => {
  const f = (status, body) => async () => jsonRes(status, body);
  assert.deepEqual(await probeSession(f(200, { userId: "u1", email: "a@b.co", provider: "google" })), {
    ok: true, session: { userId: "u1", email: "a@b.co", provider: "google" },
  });
  assert.deepEqual(await probeSession(f(200, { userId: "u1" })), { ok: true, session: { userId: "u1", email: null, provider: null } });
  assert.deepEqual(await probeSession(f(200, { userId: null })), { ok: true, session: null });
  for (const bad of [{}, { userId: "" }, { userId: 5 }, [], "x", null]) {
    assert.deepEqual(await probeSession(f(200, bad)), { ok: false }, JSON.stringify(bad));
  }
  assert.deepEqual(await probeSession(f(500, { userId: "u1" })), { ok: false });
  assert.deepEqual(await probeSession(async () => { throw new Error("offline"); }), { ok: false });
});

test("probeSession never sends cookies by hand and always bypasses caches", async () => {
  let init;
  await probeSession(async (_u, i) => { init = i; return jsonRes(200, { userId: null }); });
  assert.equal(init.cache, "no-store");
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.headers, undefined);
});

test("probeSessionWithRetry retries exactly once", async () => {
  let calls = 0;
  const flaky = async () => { calls++; if (calls === 1) throw new Error("blip"); return jsonRes(200, { userId: "u1" }); };
  assert.equal((await probeSessionWithRetry(flaky, 0)).ok, true);
  assert.equal(calls, 2);

  calls = 0;
  const down = async () => { calls++; throw new Error("down"); };
  assert.deepEqual(await probeSessionWithRetry(down, 0), { ok: false });
  assert.equal(calls, 2, "one retry, no more");

  calls = 0;
  const fine = async () => { calls++; return jsonRes(200, { userId: null }); };
  await probeSessionWithRetry(fine, 0);
  assert.equal(calls, 1, "no retry when the first read works");
});

test("probeSessionWithRetry waits the retry delay between attempts", async () => {
  const waits = [];
  const down = async () => { throw new Error("down"); };
  await probeSessionWithRetry(down, 800, async (ms) => { waits.push(ms); });
  assert.deepEqual(waits, [800]);
});

// ─── reducer ──────────────────────────────────────────────────────────────────

const run = (actions, from = initialFlowState()) => actions.reduce(flowReducer, from);
const field = (f, value) => ({ type: "FIELD", field: f, value });

test("initial state is the choose step with every secret empty", () => {
  const s = initialFlowState();
  assert.equal(s.step, "choose");
  assert.equal(s.password, "");
  assert.equal(s.code, "");
  assert.equal(s.newPassword, "");
  assert.equal(s.busy, false);
  assert.equal(initialFlowState({ step: "sign-in", error: "x" }).error, "x");
});

test("sign-up success moves to the code step with a notice and keeps the password for the follow-up sign-in", () => {
  const s = run([{ type: "GO", step: "sign-up" }, field("email", "a@b.co"), field("password", "Abcdefghi1"), { type: "SUBMIT" }, { type: "SIGN_UP_OK" }]);
  assert.equal(s.step, "code");
  assert.equal(s.busy, false);
  assert.equal(s.notice, NOTICES.codeSent);
  assert.equal(s.password, "Abcdefghi1");
  assert.equal(s.email, "a@b.co");
});

test("USER_NOT_CONFIRMED from sign-in moves to the code step with the verification notice", () => {
  const s = run([{ type: "GO", step: "sign-in" }, field("password", "Abcdefghi1"), { type: "SUBMIT" }, { type: "FAIL", code: "USER_NOT_CONFIRMED" }]);
  assert.equal(s.step, "code");
  assert.equal(s.notice, "Check your email for a verification code.");
  assert.equal(s.error, null);
  assert.equal(s.busy, false);
  assert.equal(s.password, "Abcdefghi1");
});

test("other failures stay on the step, release the busy flag and show the friendly message", () => {
  for (const code of CODES.filter((c) => c !== "USER_NOT_CONFIRMED")) {
    const s = run([{ type: "GO", step: "sign-in" }, { type: "SUBMIT" }, { type: "FAIL", code }]);
    assert.equal(s.step, "sign-in", code);
    assert.equal(s.busy, false, code);
    assert.equal(s.error, messageForCode(code), code);
  }
  const dup = run([{ type: "GO", step: "sign-up" }, { type: "SUBMIT" }, { type: "FAIL", code: "USER_EXISTS" }]);
  assert.equal(dup.step, "sign-up");
  assert.match(dup.error, /already exists/);
});

test("USER_NOT_CONFIRMED in the code step is just an error (no loop)", () => {
  const s = run([{ type: "GO", step: "sign-up" }, { type: "SIGN_UP_OK" }, { type: "SUBMIT" }, { type: "FAIL", code: "USER_NOT_CONFIRMED" }]);
  assert.equal(s.step, "code");
  assert.equal(s.error, messageForCode("USER_NOT_CONFIRMED"));
});

test("submit sets busy and clears stale messages; typing clears the error", () => {
  let s = run([{ type: "GO", step: "sign-in" }, { type: "FAIL", code: "INVALID_CREDENTIALS" }]);
  assert.ok(s.error);
  s = flowReducer(s, field("email", "x@y.zz"));
  assert.equal(s.error, null);
  s = run([{ type: "FAIL", code: "RATE_LIMITED" }, { type: "SUBMIT" }], s);
  assert.equal(s.busy, true);
  assert.equal(s.error, null);
  assert.equal(s.notice, null);
});

test("confirm success stays busy so the follow-up sign-in can run", () => {
  const s = run([{ type: "GO", step: "sign-up" }, field("password", "Abcdefghi1"), { type: "SIGN_UP_OK" }, { type: "SUBMIT" }, { type: "CONFIRM_OK" }]);
  assert.equal(s.busy, true);
  assert.equal(s.step, "code");
  assert.equal(s.password, "Abcdefghi1");
});

test("the password is cleared after sign-in succeeds", () => {
  const s = run([{ type: "GO", step: "sign-in" }, field("password", "Abcdefghi1"), { type: "SUBMIT" }, { type: "SIGNED_IN" }]);
  assert.equal(s.step, "done");
  assert.equal(s.password, "");
  assert.equal(s.busy, false);
});

test("the password is cleared when the dialog closes, whatever step it was on", () => {
  for (const step of ["sign-in", "sign-up", "code", "forgot", "reset"]) {
    const s = run([{ type: "GO", step }, field("password", "Abcdefghi1"), field("newPassword", "Zzzzzzzzz9"), field("code", "123456"), field("email", "a@b.co"), { type: "CLOSE" }]);
    assert.deepEqual(s, initialFlowState(), step);
  }
});

test("moving to any step other than code drops the password, code and new password", () => {
  for (const to of ["choose", "sign-in", "sign-up", "forgot", "reset"]) {
    const s = run([{ type: "GO", step: "sign-up" }, field("password", "Abcdefghi1"), field("code", "123456"), field("newPassword", "Zzzzzzzzz9"), { type: "GO", step: to }]);
    assert.equal(s.password, "", to);
    assert.equal(s.code, "", to);
    assert.equal(s.newPassword, "", to);
  }
  const toCode = run([{ type: "GO", step: "sign-in" }, field("password", "Abcdefghi1"), { type: "GO", step: "code" }]);
  assert.equal(toCode.password, "Abcdefghi1", "needed for the sign-in that follows verification");
});

test("email survives step changes (the user does not retype it)", () => {
  const s = run([field("email", "a@b.co"), { type: "GO", step: "sign-in" }, { type: "GO", step: "forgot" }, { type: "GO", step: "sign-up" }]);
  assert.equal(s.email, "a@b.co");
});

test("forgot-password: code sent -> reset step with the neutral notice; reset ok -> sign-in with no secrets left", () => {
  let s = run([{ type: "GO", step: "forgot" }, field("email", "a@b.co"), { type: "SUBMIT" }, { type: "FORGOT_OK" }]);
  assert.equal(s.step, "reset");
  assert.equal(s.notice, "If an account exists, a code is on its way.");
  s = run([field("code", "123456"), field("newPassword", "Zzzzzzzzz9"), { type: "SUBMIT" }, { type: "RESET_OK" }], s);
  assert.equal(s.step, "sign-in");
  assert.equal(s.notice, NOTICES.passwordUpdated);
  assert.equal(s.newPassword, "");
  assert.equal(s.code, "");
  assert.equal(s.password, "");
  assert.equal(s.email, "a@b.co");
});

test("resend ok releases busy and shows the notice without leaving the code step", () => {
  const s = run([{ type: "GO", step: "sign-up" }, { type: "SIGN_UP_OK" }, { type: "SUBMIT" }, { type: "RESEND_OK" }]);
  assert.equal(s.step, "code");
  assert.equal(s.busy, false);
  assert.equal(s.notice, NOTICES.codeResent);
});

test("the reducer does not mutate its input", () => {
  const before = initialFlowState();
  const frozen = Object.freeze({ ...before });
  flowReducer(frozen, field("email", "a@b.co"));
  flowReducer(frozen, { type: "SIGNED_IN" });
  assert.deepEqual(before, initialFlowState());
});

// ─── guard: the dialog code never persists or logs ───────────────────────────

test("auth UI sources never touch web storage for secrets or log to the console", () => {
  const dir = new URL("../src/components/auth/", import.meta.url);
  const files = readdirSync(dir).filter((f) => /\.(ts|tsx)$/.test(f));
  assert.ok(files.length >= 4, files.join(","));
  for (const f of files) {
    const src = readFileSync(new URL(f, dir), "utf8");
    assert.doesNotMatch(src, /localStorage|sessionStorage|document\.cookie|console\./, f);
    assert.doesNotMatch(src, /["']Origin["']\s*:/i, `${f} must not set Origin by hand`);
  }
});

test("google start URL: reauth flag is added only when asked for", () => {
  assert.equal(googleStartUrl("/trips", { reauth: true }), "/api/auth/google/start?returnTo=%2Ftrips&reauth=1");
  assert.equal(googleStartUrl("/trips", { reauth: false }), googleStartUrl("/trips"));
  const u = new URL(googleStartUrl("/x?y=z&reauth=0", { reauth: true }), "http://h.test");
  assert.equal(u.searchParams.get("reauth"), "1");
  assert.equal(u.searchParams.get("returnTo"), "/x?y=z&reauth=0");
});

test("delete-account: Google users who need to re-authenticate get the button, nobody else does", () => {
  assert.equal(needsGoogleReauth("REAUTH_REQUIRED", "google"), true);
  assert.equal(needsGoogleReauth("REAUTH_REQUIRED", "password"), false);
  assert.equal(needsGoogleReauth("REAUTH_REQUIRED", null), false);
  assert.equal(needsGoogleReauth("INVALID_CREDENTIALS", "google"), false);
  assert.equal(needsGoogleReauth("UNAVAILABLE", "google"), false);
  assert.doesNotMatch(deleteAccountMessage("REAUTH_REQUIRED", "google"), /sign out/i, "no longer asks the user to sign out first");
  assert.doesNotMatch(deleteAccountMessage("REAUTH_REQUIRED", "google"), /\bAI\b/);
});

test("tab trap: wraps forwards from the last item and backwards from the first item or the panel", () => {
  assert.equal(tabTrapTarget(0, -1, false), null);
  assert.equal(tabTrapTarget(3, 2, false), 0, "Tab on the last item goes to the first");
  assert.equal(tabTrapTarget(3, 0, true), 2, "Shift+Tab on the first item goes to the last");
  assert.equal(tabTrapTarget(3, -1, true), 2, "Shift+Tab on the panel itself goes to the last");
  assert.equal(tabTrapTarget(3, 1, false), null);
  assert.equal(tabTrapTarget(3, 1, true), null);
  assert.equal(tabTrapTarget(3, -1, false), null, "Tab from the panel lands on the first item naturally");
  assert.equal(tabTrapTarget(1, 0, false), 0);
  assert.equal(tabTrapTarget(1, 0, true), 0);
});
