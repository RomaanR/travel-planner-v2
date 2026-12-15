// /api/auth/sign-up, confirm, resend-code, forgot-password, reset-password (src/lib/auth/handlers/*)
// and src/lib/turnstile.ts. Every dependency is a fake: no Cognito, Cloudflare or Redis.
// Run: node --test scripts/test-auth-routes-account.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleSignUp } from "../src/lib/auth/handlers/signUp.ts";
import { handleConfirm } from "../src/lib/auth/handlers/confirm.ts";
import { handleResendCode } from "../src/lib/auth/handlers/resendCode.ts";
import { handleForgotPassword } from "../src/lib/auth/handlers/forgotPassword.ts";
import { handleResetPassword } from "../src/lib/auth/handlers/resetPassword.ts";
import { verifyTurnstile, TURNSTILE_VERIFY_URL } from "../src/lib/turnstile.ts";
import {
  PROD_ENV, DEV_ENV, post, json, logger, fakeCognito, cognitoError, limiter, HIT, OUTAGE_CLOSED, noFetch, turnstileFetch,
} from "./test-auth-routes-helpers.mjs";

const ENV = { ...PROD_ENV, TURNSTILE_SECRET_KEY: "ts-secret" };
const IP = "203.0.113.9";
const PASSWORD = "Correct-Horse-9";

const signUpDeps = (over = {}) => ({
  env: ENV, log: logger(), cognito: fakeCognito(), fetch: turnstileFetch(), clientIp: () => IP,
  limitSignUpIp: limiter(), limitEmailAction: limiter(), isDisposable: async () => false, ...over,
});
const signUpBody = (over = {}) => ({ email: "Ada@Example.com", password: PASSWORD, turnstileToken: "tok-123", ...over });
const run = (handler, deps, body, opts) => handler(post("/api/auth/x", body, opts), deps);

// ─── Turnstile ────────────────────────────────────────────────────────────────

test("turnstile: a real secret posts secret, token and remoteip to siteverify; success only on success:true", async () => {
  const f = turnstileFetch({ success: true });
  assert.deepEqual(await verifyTurnstile({ token: "tok", ip: IP, env: ENV, fetch: f, log: logger() }), { ok: true });
  assert.equal(f.calls[0].url, TURNSTILE_VERIFY_URL);
  assert.equal(TURNSTILE_VERIFY_URL, "https://challenges.cloudflare.com/turnstile/v0/siteverify");
  const sent = new URLSearchParams(f.calls[0].init.body);
  assert.equal(sent.get("secret"), "ts-secret");
  assert.equal(sent.get("response"), "tok");
  assert.equal(sent.get("remoteip"), IP);
  assert.deepEqual(await verifyTurnstile({ token: "tok", ip: IP, env: ENV, fetch: turnstileFetch({ success: false }) }), { ok: false, reason: "failed" });
  assert.deepEqual(await verifyTurnstile({ token: "tok", ip: IP, env: ENV, fetch: turnstileFetch({ success: "true" }) }), { ok: false, reason: "failed" });
  assert.deepEqual(await verifyTurnstile({ token: undefined, ip: IP, env: ENV, fetch: noFetch }), { ok: false, reason: "failed" }, "no token, no network call");
  assert.deepEqual(await verifyTurnstile({ token: "tok", ip: IP, env: ENV, fetch: turnstileFetch({}, 503), log: logger() }), { ok: false, reason: "unavailable" });
  assert.deepEqual(await verifyTurnstile({ token: "tok", ip: IP, env: ENV, fetch: noFetch, log: logger() }), { ok: false, reason: "unavailable" });
});

test("turnstile: an IPv6 /64 prefix is not sent as remoteip", async () => {
  const f = turnstileFetch();
  await verifyTurnstile({ token: "tok", ip: "2001:0db8:0000:0001::/64", env: ENV, fetch: f });
  assert.equal(new URLSearchParams(f.calls[0].init.body).has("remoteip"), false);
});

test("turnstile: unset or placeholder secret FAILS CLOSED in production (and says so), is skipped in development and test", async () => {
  for (const secret of [undefined, "", "  ", "PLACEHOLDER-set-me"]) {
    const log = logger();
    const env = { ...PROD_ENV, TURNSTILE_SECRET_KEY: secret };
    assert.deepEqual(await verifyTurnstile({ token: "tok", ip: IP, env, fetch: noFetch, log }), { ok: false, reason: "unconfigured" }, String(secret));
    assert.equal(log.calls[0].name, "turnstile_unconfigured");
    for (const dev of ["development", "test"]) {
      assert.deepEqual(await verifyTurnstile({ token: undefined, ip: IP, env: { ...DEV_ENV, NODE_ENV: dev, TURNSTILE_SECRET_KEY: secret }, fetch: noFetch }), { ok: true, skipped: true });
    }
  }
  // an unset NODE_ENV is strict too
  assert.equal((await verifyTurnstile({ token: "t", ip: IP, env: { TURNSTILE_SECRET_KEY: "PLACEHOLDER-set-me" }, fetch: noFetch, log: logger() })).ok, false);
  // a real secret verifies even in development
  assert.deepEqual(await verifyTurnstile({ token: "t", ip: IP, env: { ...DEV_ENV, TURNSTILE_SECRET_KEY: "real" }, fetch: turnstileFetch({ success: false }) }), { ok: false, reason: "failed" });
});

// ─── sign-up ──────────────────────────────────────────────────────────────────

test("sign-up: happy path normalises the email BEFORE Turnstile, limiters and Cognito", async () => {
  const deps = signUpDeps({ isDisposable: async (e) => { deps.seen.push(e); return false; } });
  deps.seen = [];
  const res = await run(handleSignUp, deps, signUpBody({ email: "  Ada.Lovelace@EXAMPLE.com \t" }));
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { ok: true, status: "code_sent" });
  assert.match(res.headers.get("cache-control"), /no-store/);
  assert.deepEqual(deps.cognito.calls, [{ name: "signUp", arg: { email: "ada.lovelace@example.com", password: PASSWORD } }]);
  assert.deepEqual(deps.seen, ["ada.lovelace@example.com"]);
  assert.deepEqual(deps.limitSignUpIp.keys, [IP]);
  assert.equal(deps.fetch.calls.length, 1, "Turnstile verified once");
  assert.equal(res.headers.getSetCookie().length, 0, "sign-up sets no session");
});

test("sign-up: the email limiter sees the lower-cased email, not the raw one", async () => {
  const deps = signUpDeps();
  await run(handleSignUp, deps, signUpBody({ email: "ADA@Example.COM" }));
  assert.deepEqual(deps.limitEmailAction.keys, ["ada@example.com"]);
});

test("sign-up: CSRF matrix (missing Origin, foreign Origin, wrong content-type, localhost in production) is 403 CSRF and reaches nothing", async () => {
  const cases = [
    { headers: { origin: null } },
    { headers: { origin: "https://evil.example" } },
    { headers: { origin: "null" } },
    { headers: { origin: "http://travalbee.com" } },
    { headers: { origin: "http://localhost:3000" } },
    { headers: { "content-type": "text/plain" } },
    { headers: { "content-type": "application/x-www-form-urlencoded" } },
    { headers: { "content-type": null } },
  ];
  for (const opts of cases) {
    const deps = signUpDeps();
    const res = await run(handleSignUp, deps, signUpBody(), opts);
    assert.equal(res.status, 403, JSON.stringify(opts));
    assert.equal((await json(res)).code, "CSRF");
    assert.equal(deps.cognito.calls.length + deps.fetch.calls.length + deps.limitSignUpIp.keys.length, 0, "nothing past the CSRF check");
  }
});

test("sign-up: validation failures are 400 BAD_REQUEST with a fixed body and no Cognito call", async () => {
  const bad = [
    signUpBody({ email: "not-an-email" }),
    signUpBody({ email: "" }),
    signUpBody({ email: `${"a".repeat(250)}@example.com` }),
    signUpBody({ password: "short" }),
    signUpBody({ password: "x".repeat(129) }),
    signUpBody({ password: 12345678901 }),
    signUpBody({ turnstileToken: 5 }),
    { password: PASSWORD },
    [],
    "not json {",
    JSON.stringify({ email: "a@b.co", password: PASSWORD, pad: "x".repeat(5000) }),
  ];
  for (const body of bad) {
    const deps = signUpDeps();
    const res = await run(handleSignUp, deps, body);
    assert.equal(res.status, 400, String(JSON.stringify(body)).slice(0, 60));
    const out = await json(res);
    assert.deepEqual(Object.keys(out).sort(), ["code", "message", "ok"]);
    assert.equal(out.code, "BAD_REQUEST");
    assert.equal(deps.cognito.calls.length, 0);
  }
});

test("sign-up: Turnstile failure, missing token and unreachable Cloudflare are refused before any limiter or Cognito call", async () => {
  const cases = [
    [{ fetch: turnstileFetch({ success: false }) }, 403, "CAPTCHA_FAILED"],
    [{ fetch: turnstileFetch({ success: true }) }, 403, "CAPTCHA_FAILED", { turnstileToken: undefined }],
    [{ fetch: noFetch }, 503, "UNAVAILABLE"],
  ];
  for (const [over, status, code, bodyOver] of cases) {
    const deps = signUpDeps(over);
    const res = await run(handleSignUp, deps, signUpBody(bodyOver));
    assert.equal(res.status, status);
    assert.equal((await json(res)).code, code);
    assert.equal(deps.cognito.calls.length, 0);
    assert.equal(deps.limitSignUpIp.keys.length, 0);
  }
});

test("sign-up: TURNSTILE_SECRET_KEY unset or placeholder in production fails closed (403) and logs it; in development it signs up", async () => {
  for (const secret of [undefined, "PLACEHOLDER-set-me"]) {
    const deps = signUpDeps({ env: { ...PROD_ENV, TURNSTILE_SECRET_KEY: secret }, fetch: noFetch });
    const res = await run(handleSignUp, deps, signUpBody({ turnstileToken: undefined }));
    assert.equal(res.status, 403);
    assert.equal((await json(res)).code, "CAPTCHA_FAILED");
    assert.equal(deps.cognito.calls.length, 0);
    assert.ok(deps.log.calls.some((c) => c.name === "turnstile_unconfigured"));
  }
  const dev = signUpDeps({ env: { ...DEV_ENV, TURNSTILE_SECRET_KEY: "PLACEHOLDER-set-me" }, fetch: noFetch });
  const res = await handleSignUp(post("/api/auth/sign-up", signUpBody({ turnstileToken: undefined }), { headers: { origin: "http://localhost:3000", host: "localhost:3000" } }), dev);
  assert.equal(res.status, 200);
  assert.equal(dev.cognito.calls.length, 1);
});

test("sign-up: limiter hit is 429 with Retry-After, an outage of a closed limiter is 503, no client IP is 400; none reach Cognito", async () => {
  const cases = [
    [{ limitSignUpIp: limiter(HIT) }, 429, "RATE_LIMITED"],
    [{ limitEmailAction: limiter(HIT) }, 429, "RATE_LIMITED"],
    [{ limitSignUpIp: limiter(OUTAGE_CLOSED) }, 503, "UNAVAILABLE"],
    [{ limitEmailAction: limiter(OUTAGE_CLOSED) }, 503, "UNAVAILABLE"],
    [{ clientIp: () => null }, 400, "BAD_REQUEST"],
  ];
  for (const [over, status, code] of cases) {
    const deps = signUpDeps(over);
    const res = await run(handleSignUp, deps, signUpBody());
    assert.equal(res.status, status);
    assert.equal((await json(res)).code, code);
    if (status === 429) assert.ok(Number(res.headers.get("retry-after")) > 0);
    else assert.equal(res.headers.get("retry-after"), null);
    assert.equal(deps.cognito.calls.length, 0);
  }
});

test("sign-up: a disposable domain is 400 DISPOSABLE_EMAIL and Cognito is not called", async () => {
  const deps = signUpDeps({ isDisposable: async (e) => e.endsWith("@mailinator.com") });
  const res = await run(handleSignUp, deps, signUpBody({ email: "x@Mailinator.com" }));
  assert.equal(res.status, 400);
  assert.equal((await json(res)).code, "DISPOSABLE_EMAIL");
  assert.equal(deps.cognito.calls.length, 0);
});

test("sign-up: Cognito errors map to the contract statuses and never leak Cognito text", async () => {
  const cases = [
    ["USER_EXISTS", 409, "USER_EXISTS"],
    ["ACCOUNT_USES_GOOGLE", 409, "ACCOUNT_USES_GOOGLE"],
    ["INVALID_PASSWORD", 400, "INVALID_PASSWORD"],
    ["INVALID_REQUEST", 400, "BAD_REQUEST"],
    ["RATE_LIMITED", 429, "RATE_LIMITED"],
    ["DELIVERY_FAILED", 503, "UNAVAILABLE"],
    ["UNAVAILABLE", 503, "UNAVAILABLE"],
    ["UNKNOWN", 503, "UNAVAILABLE"],
  ];
  for (const [cognitoCode, status, code] of cases) {
    const deps = signUpDeps({ cognito: fakeCognito({ signUp: cognitoError(cognitoCode, "SomeException") }) });
    const res = await run(handleSignUp, deps, signUpBody());
    assert.equal(res.status, status, cognitoCode);
    const out = await json(res);
    assert.equal(out.code, code);
    assert.equal(out.ok, false);
    assert.ok(!/SomeException|ada@/i.test(JSON.stringify(out)));
  }
  const crash = signUpDeps({ cognito: fakeCognito({ signUp: new Error("secret internals for ada@example.com") }) });
  const res = await run(handleSignUp, crash, signUpBody());
  assert.equal(res.status, 503);
  assert.ok(!(await res.text()).includes("secret internals"));
});

test("sign-up: logs carry no email, password or Turnstile token", async () => {
  const deps = signUpDeps({
    env: { ...PROD_ENV, TURNSTILE_SECRET_KEY: "PLACEHOLDER-set-me" },
    cognito: fakeCognito({ signUp: cognitoError("UNAVAILABLE", "InternalErrorException") }),
  });
  await run(handleSignUp, deps, signUpBody());
  const ok = signUpDeps({ cognito: fakeCognito({ signUp: cognitoError("UNAVAILABLE", "InternalErrorException") }) });
  await run(handleSignUp, ok, signUpBody());
  for (const d of [deps, ok]) {
    assert.ok(d.log.calls.length > 0, "something was logged");
    const text = d.log.text();
    for (const secret of ["ada@example.com", "Ada@Example.com", PASSWORD, "tok-123", "ts-secret"]) assert.ok(!text.includes(secret), secret);
  }
});

// ─── confirm ──────────────────────────────────────────────────────────────────

const confirmDeps = (over = {}) => ({ env: ENV, log: logger(), cognito: fakeCognito(), limitCodeVerify: limiter(), ...over });

test("confirm: happy path lower-cases the email, limits per email, does not sign in", async () => {
  const deps = confirmDeps();
  const res = await run(handleConfirm, deps, { email: " ADA@Example.com", code: " 123456 " });
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { ok: true });
  assert.deepEqual(deps.cognito.calls, [{ name: "confirmSignUp", arg: { email: "ada@example.com", code: "123456" } }]);
  assert.deepEqual(deps.limitCodeVerify.keys, ["ada@example.com"]);
  assert.equal(res.headers.getSetCookie().length, 0);
});

test("confirm: CSRF, validation, limiter hit and outage", async () => {
  assert.equal((await run(handleConfirm, confirmDeps(), { email: "a@b.co", code: "123456" }, { headers: { origin: null } })).status, 403);
  for (const body of [{ email: "a@b.co", code: "12345" }, { email: "a@b.co", code: "abcdef" }, { email: "a@b.co", code: "1234567" }, { email: "a@b.co" }, { code: "123456" }]) {
    const deps = confirmDeps();
    assert.equal((await run(handleConfirm, deps, body)).status, 400, JSON.stringify(body));
    assert.equal(deps.cognito.calls.length, 0);
  }
  const hit = confirmDeps({ limitCodeVerify: limiter(HIT) });
  const r429 = await run(handleConfirm, hit, { email: "a@b.co", code: "123456" });
  assert.equal(r429.status, 429);
  assert.ok(r429.headers.get("retry-after"));
  assert.equal(hit.cognito.calls.length, 0);
  const down = confirmDeps({ limitCodeVerify: limiter(OUTAGE_CLOSED) });
  assert.equal((await run(handleConfirm, down, { email: "a@b.co", code: "123456" })).status, 503);
  assert.equal(down.cognito.calls.length, 0);
});

test("confirm: wrong or expired code is 400; an unknown or already-confirmed address looks like a wrong code", async () => {
  const cases = [["CODE_MISMATCH", "CODE_MISMATCH"], ["CODE_EXPIRED", "CODE_EXPIRED"], ["INVALID_CREDENTIALS", "CODE_MISMATCH"], ["INVALID_REQUEST", "CODE_MISMATCH"]];
  for (const [cognitoCode, code] of cases) {
    const deps = confirmDeps({ cognito: fakeCognito({ confirmSignUp: cognitoError(cognitoCode) }) });
    const res = await run(handleConfirm, deps, { email: "a@b.co", code: "123456" });
    assert.equal(res.status, 400, cognitoCode);
    assert.equal((await json(res)).code, code);
  }
});

// ─── resend-code and forgot-password: uniform ─────────────────────────────────

const forgotDeps = (over = {}) => ({ env: ENV, log: logger(), cognito: fakeCognito(), fetch: turnstileFetch(), clientIp: () => IP, limitEmailAction: limiter(), ...over });
const resendDeps = (over = {}) => ({ env: ENV, log: logger(), cognito: fakeCognito(), fetch: turnstileFetch(), clientIp: () => IP, limitResendIp: limiter(), limitResendEmail: limiter(), ...over });
// the limiter that carries the per-email budget of each handler
const emailLimiterName = (handler) => (handler === handleResendCode ? "limitResendEmail" : "limitEmailAction");

for (const [name, handler, method, deps] of [
  ["resend-code", handleResendCode, "resendConfirmationCode", resendDeps],
  ["forgot-password", handleForgotPassword, "forgotPassword", forgotDeps],
]) {
  test(`${name}: identical { ok: true } whether or not the account exists, and whatever Cognito says about it`, async () => {
    const reference = JSON.stringify(await json(await run(handler, deps(), { email: "known@example.com", turnstileToken: "t" })));
    assert.equal(reference, '{"ok":true}');
    const errors = ["INVALID_CREDENTIALS", "INVALID_REQUEST", "USER_NOT_CONFIRMED", "RATE_LIMITED", "DELIVERY_FAILED", "CODE_MISMATCH", "UNKNOWN"];
    for (const code of errors) {
      const d = deps({ cognito: fakeCognito({ [method]: cognitoError(code, "UserNotFoundException") }) });
      const res = await run(handler, d, { email: "ghost@example.com", turnstileToken: "t" });
      assert.equal(res.status, 200, code);
      assert.equal(JSON.stringify(await json(res)), reference, code);
      assert.equal(res.headers.getSetCookie().length, 0);
      assert.ok(!d.log.text().includes("ghost@example.com"));
    }
  });

  test(`${name}: email normalised, limited per email (429 on hit, 503 on outage), CSRF and validation enforced`, async () => {
    const d = deps();
    await run(handler, d, { email: " Ghost@EXAMPLE.com ", turnstileToken: "t" });
    assert.deepEqual(d.cognito.calls, [{ name: method, arg: { email: "ghost@example.com" } }]);
    const emailLimiter = emailLimiterName(handler);
    assert.deepEqual(d[emailLimiter].keys, ["ghost@example.com"]);

    const hit = deps({ [emailLimiter]: limiter(HIT) });
    const r = await run(handler, hit, { email: "a@b.co", turnstileToken: "t" });
    assert.equal(r.status, 429);
    assert.ok(r.headers.get("retry-after"));
    assert.equal(hit.cognito.calls.length, 0);
    assert.equal((await run(handler, deps({ [emailLimiter]: limiter(OUTAGE_CLOSED) }), { email: "a@b.co", turnstileToken: "t" })).status, 503);

    assert.equal((await run(handler, deps(), { email: "a@b.co", turnstileToken: "t" }, { headers: { origin: "https://evil.example" } })).status, 403);
    assert.equal((await run(handler, deps(), { email: "nope" })).status, 400);
    assert.equal((await run(handler, deps(), "{")).status, 400);
  });

  test(`${name}: a Cognito outage is reported (503), since it does not depend on the address`, async () => {
    const d = deps({ cognito: fakeCognito({ [method]: cognitoError("UNAVAILABLE") }) });
    assert.equal((await run(handler, d, { email: "a@b.co", turnstileToken: "t" })).status, 503);
  });
}

test("forgot-password: Turnstile is enforced and fails closed in production when unconfigured; resend-code checks a token only when sent", async () => {
  const bad = forgotDeps({ fetch: turnstileFetch({ success: false }) });
  const r = await run(handleForgotPassword, bad, { email: "a@b.co", turnstileToken: "t" });
  assert.equal(r.status, 403);
  assert.equal((await json(r)).code, "CAPTCHA_FAILED");
  assert.equal(bad.cognito.calls.length, 0);
  const unset = forgotDeps({ env: { ...PROD_ENV }, fetch: noFetch });
  assert.equal((await run(handleForgotPassword, unset, { email: "a@b.co" })).status, 403);
  assert.equal(unset.cognito.calls.length, 0);

  const noToken = resendDeps({ fetch: noFetch });
  assert.equal((await run(handleResendCode, noToken, { email: "a@b.co" })).status, 200, "resend without a token is allowed (limiter-bound)");
  const badToken = resendDeps({ fetch: turnstileFetch({ success: false }) });
  assert.equal((await run(handleResendCode, badToken, { email: "a@b.co", turnstileToken: "t" })).status, 403);
  assert.equal(badToken.cognito.calls.length, 0);
});

test("resend-code: has its OWN budgets (per IP and per email) and never touches the sign-up / forgot-password email budget", async () => {
  const d = resendDeps({ limitEmailAction: limiter() });
  assert.equal((await run(handleResendCode, d, { email: " Ghost@EXAMPLE.com ", turnstileToken: "t" })).status, 200);
  assert.deepEqual(d.limitResendEmail.keys, ["ghost@example.com"]);
  assert.deepEqual(d.limitResendIp.keys, [IP]);
  assert.deepEqual(d.limitEmailAction.keys, [], "the shared email-action limiter is not consulted");

  const ipHit = resendDeps({ limitResendIp: limiter(HIT) });
  const r = await run(handleResendCode, ipHit, { email: "a@b.co" });
  assert.equal(r.status, 429);
  assert.ok(r.headers.get("retry-after"));
  assert.equal(ipHit.cognito.calls.length, 0);
  assert.deepEqual(ipHit.limitResendEmail.keys, [], "an IP over its limit does not burn the email budget either");
  assert.equal((await run(handleResendCode, resendDeps({ limitResendIp: limiter(OUTAGE_CLOSED) }), { email: "a@b.co" })).status, 503, "closed on an outage");

  const noIp = resendDeps({ clientIp: () => null });
  assert.equal((await run(handleResendCode, noIp, { email: "a@b.co" })).status, 400, "no shared unknown-IP bucket");
  assert.equal(noIp.cognito.calls.length, 0);
});

test("forgot-password and sign-up keep the shared email-action budget; resend calls do not drain it", async () => {
  const d = forgotDeps();
  await run(handleForgotPassword, d, { email: "a@b.co", turnstileToken: "t" });
  assert.deepEqual(d.limitEmailAction.keys, ["a@b.co"]);
});

// ─── reset-password ───────────────────────────────────────────────────────────

const resetDeps = (over = {}) => ({ env: ENV, log: logger(), cognito: fakeCognito(), limitCodeVerify: limiter(), ...over });
const resetBody = (over = {}) => ({ email: "Ada@Example.com", code: "654321", newPassword: "New-Password-42", ...over });

test("reset-password: happy path, email lower-cased, limited per email", async () => {
  const deps = resetDeps();
  const res = await run(handleResetPassword, deps, resetBody());
  assert.deepEqual(await json(res), { ok: true });
  assert.deepEqual(deps.cognito.calls, [{ name: "confirmForgotPassword", arg: { email: "ada@example.com", code: "654321", newPassword: "New-Password-42" } }]);
  assert.deepEqual(deps.limitCodeVerify.keys, ["ada@example.com"]);
});

test("reset-password: unknown user is CODE_MISMATCH (never INVALID_CREDENTIALS); expired code, weak password and limits are distinct", async () => {
  const cases = [
    ["INVALID_CREDENTIALS", 400, "CODE_MISMATCH"], ["USER_NOT_CONFIRMED", 400, "CODE_MISMATCH"], ["INVALID_REQUEST", 400, "CODE_MISMATCH"],
    ["CODE_MISMATCH", 400, "CODE_MISMATCH"], ["CODE_EXPIRED", 400, "CODE_EXPIRED"], ["INVALID_PASSWORD", 400, "INVALID_PASSWORD"], ["UNAVAILABLE", 503, "UNAVAILABLE"],
  ];
  for (const [cognitoCode, status, code] of cases) {
    const deps = resetDeps({ cognito: fakeCognito({ confirmForgotPassword: cognitoError(cognitoCode) }) });
    const res = await run(handleResetPassword, deps, resetBody());
    assert.equal(res.status, status, cognitoCode);
    assert.equal((await json(res)).code, code, cognitoCode);
  }
  assert.equal((await run(handleResetPassword, resetDeps({ limitCodeVerify: limiter(HIT) }), resetBody())).status, 429);
  assert.equal((await run(handleResetPassword, resetDeps({ limitCodeVerify: limiter(OUTAGE_CLOSED) }), resetBody())).status, 503);
});

test("reset-password: CSRF and validation (short password, bad code) stop before Cognito", async () => {
  for (const [body, opts, status] of [
    [resetBody(), { headers: { "content-type": "text/plain" } }, 403],
    [resetBody({ newPassword: "short" }), undefined, 400],
    [resetBody({ code: "12" }), undefined, 400],
    [resetBody({ email: "x" }), undefined, 400],
  ]) {
    const deps = resetDeps();
    assert.equal((await run(handleResetPassword, deps, body, opts)).status, status);
    assert.equal(deps.cognito.calls.length, 0);
  }
});

test("reset-password: logs carry no email, code or password", async () => {
  const deps = resetDeps({ cognito: fakeCognito({ confirmForgotPassword: cognitoError("UNAVAILABLE", "InternalErrorException") }) });
  await run(handleResetPassword, deps, resetBody());
  assert.ok(deps.log.calls.length > 0);
  for (const secret of ["ada@example.com", "654321", "New-Password-42"]) assert.ok(!deps.log.text().includes(secret), secret);
});
