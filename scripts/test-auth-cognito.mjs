// SECRET_HASH, the Cognito JSON API client, error mapping, OAuth helpers and the admin wrappers.
// fetch is a fake everywhere: no AWS, no network. Run: node --test scripts/test-auth-cognito.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { computeSecretHash } from "../src/lib/auth/secretHash.ts";
import { createCognitoClient } from "../src/lib/auth/cognitoClient.ts";
import { CognitoError, mapCognitoError } from "../src/lib/auth/cognitoError.ts";
import { buildAuthorizeUrl, exchangeCodeForTokens, isLinkRetryError } from "../src/lib/auth/oauth.ts";
import { adminDeleteUser, adminUserGlobalSignOut, adminGetUser } from "../src/lib/auth/admin.ts";
import { readCognitoConfig, AuthConfigError, issuerUrl } from "../src/lib/auth/config.ts";
import { PROD_ENV, CLIENT_ID, CLIENT_SECRET } from "./auth-test-helpers.mjs";

test("SECRET_HASH matches a vector computed independently with openssl", async () => {
  // printf 'ada@example.comtestclientid123' | openssl dgst -sha256 -hmac testclientsecret456 -binary | openssl base64
  assert.equal(await computeSecretHash("ada@example.com", "testclientid123", "testclientsecret456"), "XNKxZ4rRp20lavargb+KepkJNHStiiGUGuPeYkk6808=");
  // username and clientId are concatenated in that order
  assert.notEqual(await computeSecretHash("testclientid123", "ada@example.com", "testclientsecret456"), "XNKxZ4rRp20lavargb+KepkJNHStiiGUGuPeYkk6808=");
});

test("config is read lazily and reports only variable NAMES when missing", () => {
  assert.throws(() => readCognitoConfig({}), (e) => e instanceof AuthConfigError && e.missing.includes("COGNITO_CLIENT_SECRET") && !/secret456/.test(e.message));
  const cfg = readCognitoConfig({ ...PROD_ENV, COGNITO_DOMAIN: "https://auth.example.test/" });
  assert.equal(cfg.domain, "auth.example.test");
  assert.equal(issuerUrl("us-east-2", "us-east-2_X"), "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_X");
});

// ─── client request shape ─────────────────────────────────────────────────────
function fakeFetch(...replies) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: init?.body && init.headers["Content-Type"]?.includes("json") ? JSON.parse(init.body) : init?.body });
    const r = replies.length > 1 ? replies.shift() : replies[0];
    if (r instanceof Error) throw r;
    return new Response(r.text ?? JSON.stringify(r.json ?? {}), { status: r.status ?? 200 });
  };
  fn.calls = calls;
  return fn;
}
const client = (fetch, extra = {}) => createCognitoClient({ env: PROD_ENV, fetch, ...extra });
const expectedHash = (username) => computeSecretHash(username, CLIENT_ID, CLIENT_SECRET);
const authResult = { json: { AuthenticationResult: { IdToken: "id.tok.en", AccessToken: "acc.tok.en", RefreshToken: "refresh-tok", ExpiresIn: 3600 } } };

test("every call: POST to the regional endpoint with the JSON 1.1 headers and X-Amz-Target", async () => {
  const ops = {
    SignUp: (c) => c.signUp({ email: "a@b.co", password: "Passw0rdPassw0rd" }),
    ConfirmSignUp: (c) => c.confirmSignUp({ email: "a@b.co", code: "123456" }),
    ResendConfirmationCode: (c) => c.resendConfirmationCode({ email: "a@b.co" }),
    InitiateAuth: (c) => c.signInWithPassword({ email: "a@b.co", password: "Passw0rdPassw0rd" }),
    ForgotPassword: (c) => c.forgotPassword({ email: "a@b.co" }),
    ConfirmForgotPassword: (c) => c.confirmForgotPassword({ email: "a@b.co", code: "123456", newPassword: "Passw0rdPassw0rd" }),
    RevokeToken: (c) => c.revokeToken({ refreshToken: "refresh-tok" }),
  };
  for (const [op, run] of Object.entries(ops)) {
    const f = fakeFetch(op === "InitiateAuth" ? authResult : { json: {} });
    await run(client(f));
    const [{ url, init }] = f.calls;
    assert.equal(url, "https://cognito-idp.us-east-2.amazonaws.com/", op);
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/x-amz-json-1.1");
    assert.equal(init.headers["X-Amz-Target"], `AWSCognitoIdentityProviderService.${op}`);
  }
});

test("SignUp / ConfirmSignUp / Resend / Forgot / ConfirmForgot send ClientId, SecretHash over the email, and the right fields", async () => {
  const hash = await expectedHash("a@b.co");
  const f = fakeFetch({ json: { UserConfirmed: false } });
  const c = client(f);
  assert.deepEqual(await c.signUp({ email: " a@b.co ", password: "Pw-1234567890" }), { userConfirmed: false });
  await c.confirmSignUp({ email: "a@b.co", code: " 654321 " });
  await c.resendConfirmationCode({ email: "a@b.co" });
  await c.forgotPassword({ email: "a@b.co" });
  await c.confirmForgotPassword({ email: "a@b.co", code: "111222", newPassword: "New-Pw-1234567" });
  const [su, cs, rc, fp, cf] = f.calls.map((x) => x.body);
  assert.deepEqual(su, { ClientId: CLIENT_ID, SecretHash: hash, Username: "a@b.co", Password: "Pw-1234567890", UserAttributes: [{ Name: "email", Value: "a@b.co" }] });
  assert.deepEqual(cs, { ClientId: CLIENT_ID, SecretHash: hash, Username: "a@b.co", ConfirmationCode: "654321" });
  assert.deepEqual(rc, { ClientId: CLIENT_ID, SecretHash: hash, Username: "a@b.co" });
  assert.deepEqual(fp, { ClientId: CLIENT_ID, SecretHash: hash, Username: "a@b.co" });
  assert.deepEqual(cf, { ClientId: CLIENT_ID, SecretHash: hash, Username: "a@b.co", ConfirmationCode: "111222", Password: "New-Pw-1234567" });
});

test("password sign-in: USER_PASSWORD_AUTH with SECRET_HASH, returns the three tokens", async () => {
  const f = fakeFetch(authResult);
  const out = await client(f).signInWithPassword({ email: "a@b.co", password: "Pw-1234567890" });
  assert.deepEqual(out, { idToken: "id.tok.en", accessToken: "acc.tok.en", refreshToken: "refresh-tok", expiresIn: 3600 });
  assert.deepEqual(f.calls[0].body, {
    AuthFlow: "USER_PASSWORD_AUTH",
    ClientId: CLIENT_ID,
    AuthParameters: { USERNAME: "a@b.co", PASSWORD: "Pw-1234567890", SECRET_HASH: await expectedHash("a@b.co") },
  });
});

test("refresh: REFRESH_TOKEN_AUTH, SECRET_HASH over the cognito:username, no new refresh token expected", async () => {
  const f = fakeFetch({ json: { AuthenticationResult: { IdToken: "new.id.tok", AccessToken: "new.acc.tok", ExpiresIn: 3600 } } });
  const out = await client(f).refreshTokens({ username: "11111111-aaaa", refreshToken: "refresh-tok" });
  assert.deepEqual(out, { idToken: "new.id.tok", accessToken: "new.acc.tok", expiresIn: 3600 });
  assert.deepEqual(f.calls[0].body, {
    AuthFlow: "REFRESH_TOKEN_AUTH",
    ClientId: CLIENT_ID,
    AuthParameters: { REFRESH_TOKEN: "refresh-tok", SECRET_HASH: await expectedHash("11111111-aaaa") },
  });
});

test("RevokeToken authenticates with ClientSecret, not SECRET_HASH", async () => {
  const f = fakeFetch({ json: {} });
  await client(f).revokeToken({ refreshToken: "refresh-tok" });
  assert.deepEqual(f.calls[0].body, { Token: "refresh-tok", ClientId: CLIENT_ID, ClientSecret: CLIENT_SECRET });
});

test("ChangePassword: the access token and both passwords, no SECRET_HASH or client id", async () => {
  const f = fakeFetch({ json: {} });
  await client(f).changePassword({ accessToken: "acc.tok.en", previousPassword: "Old-Pw-1234567", proposedPassword: "New-Pw-1234567" });
  const [{ init, body }] = f.calls;
  assert.equal(init.headers["X-Amz-Target"], "AWSCognitoIdentityProviderService.ChangePassword");
  assert.deepEqual(body, { AccessToken: "acc.tok.en", PreviousPassword: "Old-Pw-1234567", ProposedPassword: "New-Pw-1234567" });
  const refused = client(fakeFetch({ status: 400, json: { __type: "NotAuthorizedException" } }));
  await assert.rejects(refused.changePassword({ accessToken: "a", previousPassword: "b", proposedPassword: "c" }), (e) => e.code === "INVALID_CREDENTIALS");
});

test("a challenge or an empty result is an error, not tokens", async () => {
  await assert.rejects(client(fakeFetch({ json: { ChallengeName: "NEW_PASSWORD_REQUIRED" } })).signInWithPassword({ email: "a@b.co", password: "x" }), (e) => e instanceof CognitoError && e.code === "UNKNOWN");
});

// ─── errors ───────────────────────────────────────────────────────────────────
const MAP = {
  NotAuthorizedException: "INVALID_CREDENTIALS",
  UserNotFoundException: "INVALID_CREDENTIALS",
  UserNotConfirmedException: "USER_NOT_CONFIRMED",
  UsernameExistsException: "USER_EXISTS",
  InvalidPasswordException: "INVALID_PASSWORD",
  CodeMismatchException: "CODE_MISMATCH",
  ExpiredCodeException: "CODE_EXPIRED",
  TooManyRequestsException: "RATE_LIMITED",
  LimitExceededException: "RATE_LIMITED",
  CodeDeliveryFailureException: "DELIVERY_FAILED",
  InternalErrorException: "UNAVAILABLE",
  SomethingNewException: "UNKNOWN",
};

test("Cognito __type values map to typed codes; sign-in cannot reveal whether an account exists", () => {
  for (const [type, code] of Object.entries(MAP)) {
    assert.equal(mapCognitoError(400, { __type: type, message: "x" }).code, code, type);
  }
  assert.equal(mapCognitoError(400, { __type: "com.amazon.coral.service#NotAuthorizedException" }).code, "INVALID_CREDENTIALS");
  assert.equal(mapCognitoError(500, {}).code, "UNAVAILABLE");
  assert.equal(mapCognitoError(502, null).code, "UNAVAILABLE");
  assert.equal(mapCognitoError(400, "garbage").code, "UNKNOWN");
  assert.equal(mapCognitoError(400, { __type: "UserNotFoundException" }).message, mapCognitoError(400, { __type: "NotAuthorizedException" }).message);
  assert.equal(mapCognitoError(400, { __type: "NotAuthorizedException" }).message, "Incorrect email or password.");
  assert.equal(mapCognitoError(400, { __type: "UserLambdaValidationException", message: "PreSignUp failed with error ACCOUNT_USES_GOOGLE." }).code, "ACCOUNT_USES_GOOGLE");
  assert.equal(mapCognitoError(400, { __type: "UserLambdaValidationException", message: "something else" }).code, "UNKNOWN");
});

test("errors never carry the secrets of the request or Cognito's own message", async () => {
  const secretish = "Hunter2-Secret-Password 123456 refresh-tok-SECRET";
  const hostile = { __type: "InvalidPasswordException", message: `Password ${secretish} did not conform`, Message: secretish };
  const err = mapCognitoError(400, hostile);
  assert.ok(!JSON.stringify({ m: err.message, c: err.code, t: err.cognitoType, s: err.stack?.split("\n")[0] }).includes("Hunter2"));
  assert.ok(!/\bAI\b/.test(err.message), "brand rule");
  // through the client, with a request holding a password
  const f = fakeFetch({ status: 400, json: hostile });
  const e = await client(f).signUp({ email: "a@b.co", password: "Hunter2-Secret-Password" }).catch((x) => x);
  assert.ok(e instanceof CognitoError);
  assert.ok(!JSON.stringify(e, Object.getOwnPropertyNames(e)).includes("Hunter2"));
  assert.ok(!JSON.stringify(e, Object.getOwnPropertyNames(e)).includes("SECRET"));
});

test("network failure, timeout and non-JSON replies become UNAVAILABLE", async () => {
  const net = await client(fakeFetch(new TypeError("fetch failed"))).forgotPassword({ email: "a@b.co" }).catch((x) => x);
  assert.equal(net.code, "UNAVAILABLE");
  const html = await client(fakeFetch({ status: 502, text: "<html>bad gateway</html>" })).forgotPassword({ email: "a@b.co" }).catch((x) => x);
  assert.equal(html.code, "UNAVAILABLE");
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  const timed = await client(hang, { timeoutMs: 20 }).forgotPassword({ email: "a@b.co" }).catch((x) => x);
  assert.equal(timed.code, "UNAVAILABLE");
});

test("missing configuration is read at call time and throws AuthConfigError, not at import", async () => {
  const c = createCognitoClient({ env: {}, fetch: fakeFetch({ json: {} }) });
  await assert.rejects(c.forgotPassword({ email: "a@b.co" }), AuthConfigError);
});

// ─── OAuth ────────────────────────────────────────────────────────────────────
test("authorize URL: Cognito domain, Google, code flow, scopes, state and S256 challenge", () => {
  const url = new URL(buildAuthorizeUrl({ redirectUri: "https://travalbee.com/api/auth/callback", state: "st4te", codeChallenge: "ch4llenge" }, { env: PROD_ENV }));
  assert.equal(url.origin + url.pathname, "https://auth.example.test/oauth2/authorize");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    client_id: CLIENT_ID,
    response_type: "code",
    scope: "openid email profile",
    redirect_uri: "https://travalbee.com/api/auth/callback",
    identity_provider: "Google",
    state: "st4te",
    code_challenge: "ch4llenge",
    code_challenge_method: "S256",
  });
});

test("token exchange: form POST to /oauth2/token with Basic auth and the PKCE verifier", async () => {
  const f = fakeFetch({ json: { id_token: "i.d.t", access_token: "a.c.t", refresh_token: "r-t", expires_in: 3600 } });
  const out = await exchangeCodeForTokens({ code: "the-code", codeVerifier: "the-verifier", redirectUri: "https://travalbee.com/api/auth/callback" }, { env: PROD_ENV, fetch: f });
  assert.deepEqual(out, { idToken: "i.d.t", accessToken: "a.c.t", refreshToken: "r-t", expiresIn: 3600 });
  const [{ url, init }] = f.calls;
  assert.equal(url, "https://auth.example.test/oauth2/token");
  assert.equal(init.method, "POST");
  assert.equal(init.headers["Content-Type"], "application/x-www-form-urlencoded");
  assert.equal(init.headers.Authorization, `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(init.body)), {
    grant_type: "authorization_code", client_id: CLIENT_ID, code: "the-code", redirect_uri: "https://travalbee.com/api/auth/callback", code_verifier: "the-verifier",
  });
});

test("token exchange failure: OAUTH_FAILED (4xx), UNAVAILABLE (5xx / network), nothing leaked", async () => {
  const opts = (f) => ({ env: PROD_ENV, fetch: f });
  const p = { code: "the-code", codeVerifier: "the-verifier", redirectUri: "https://x/cb" };
  const bad = await exchangeCodeForTokens(p, opts(fakeFetch({ status: 400, json: { error: "invalid_grant", error_description: "the-code is bad" } }))).catch((e) => e);
  assert.equal(bad.code, "OAUTH_FAILED");
  assert.ok(!JSON.stringify(bad, Object.getOwnPropertyNames(bad)).includes("the-code"));
  assert.equal((await exchangeCodeForTokens(p, opts(fakeFetch({ status: 503, text: "no" }))).catch((e) => e)).code, "UNAVAILABLE");
  assert.equal((await exchangeCodeForTokens(p, opts(fakeFetch(new TypeError("x")))).catch((e) => e)).code, "UNAVAILABLE");
  assert.equal((await exchangeCodeForTokens(p, opts(fakeFetch({ json: { id_token: "only" } }))).catch((e) => e)).code, "OAUTH_FAILED");
});

test("isLinkRetryError recognises the post-link 'Already found an entry' quirk", () => {
  assert.equal(isLinkRetryError("Already found an entry for username Google_1234"), true);
  assert.equal(isLinkRetryError("already found an entry for username google_9"), true);
  assert.equal(isLinkRetryError("access_denied"), false);
  assert.equal(isLinkRetryError(null), false);
});

// ─── admin (Node only; fake send, SDK commands are only constructed) ─────────
test("admin wrappers build the right commands for the right pool", async () => {
  const sent = [];
  const send = async (command) => {
    sent.push({ name: command.constructor.name, input: command.input });
    return { Username: "Google_1", Enabled: true, UserStatus: "EXTERNAL_PROVIDER", UserAttributes: [{ Name: "sub", Value: "s-1" }, { Name: "email", Value: "a@b.co" }] };
  };
  await adminDeleteUser("u-1", { env: PROD_ENV, send });
  await adminUserGlobalSignOut("u-2", { env: PROD_ENV, send });
  const user = await adminGetUser("u-3", { env: PROD_ENV, send });
  assert.deepEqual(sent, [
    { name: "AdminDeleteUserCommand", input: { UserPoolId: "us-east-2_TESTPOOL", Username: "u-1" } },
    { name: "AdminUserGlobalSignOutCommand", input: { UserPoolId: "us-east-2_TESTPOOL", Username: "u-2" } },
    { name: "AdminGetUserCommand", input: { UserPoolId: "us-east-2_TESTPOOL", Username: "u-3" } },
  ]);
  assert.deepEqual(user, { username: "Google_1", sub: "s-1", email: "a@b.co", enabled: true, status: "EXTERNAL_PROVIDER" });
  await assert.rejects(adminDeleteUser("u", { env: {}, send }), /not configured/);
});

// ─── review fixes ─────────────────────────────────────────────────────────────
test("refreshTokens returns a rotated refresh token when Cognito sends one, and omits the field otherwise", async () => {
  const rotated = fakeFetch({ json: { AuthenticationResult: { IdToken: "i", AccessToken: "a", RefreshToken: "rt-NEW", ExpiresIn: 60 } } });
  assert.deepEqual(await client(rotated).refreshTokens({ username: "u", refreshToken: "rt" }), { idToken: "i", accessToken: "a", expiresIn: 60, refreshToken: "rt-NEW" });
  const plain = fakeFetch({ json: { AuthenticationResult: { IdToken: "i", AccessToken: "a" } } });
  assert.ok(!("refreshToken" in (await client(plain).refreshTokens({ username: "u", refreshToken: "rt" }))));
});

// A response whose headers arrive but whose body never does, until the request is aborted.
const stalledBody = (url, init) => Promise.resolve(new Response(new ReadableStream({
  start(controller) { init.signal.addEventListener("abort", () => controller.error(new Error("aborted"))); },
})));

test("the timeout also covers the response body: a stalled body is UNAVAILABLE, not a hang", async () => {
  const started = Date.now();
  const err = await client(stalledBody, { timeoutMs: 30 }).forgotPassword({ email: "a@b.co" }).catch((e) => e);
  assert.ok(err instanceof CognitoError && err.code === "UNAVAILABLE");
  assert.ok(Date.now() - started < 2000);
  const oauth = await exchangeCodeForTokens({ code: "c", codeVerifier: "v", redirectUri: "https://x/cb" }, { env: PROD_ENV, fetch: stalledBody, timeoutMs: 30 }).catch((e) => e);
  assert.ok(oauth instanceof CognitoError && oauth.code === "UNAVAILABLE");
});

test("authorize URL: reauth adds prompt=login and max_age=0, nothing else changes", () => {
  const base = { redirectUri: "https://travalbee.com/api/auth/callback", state: "st4te", codeChallenge: "ch4llenge" };
  const plain = new URL(buildAuthorizeUrl(base, { env: PROD_ENV }));
  const reauth = new URL(buildAuthorizeUrl({ ...base, reauth: true }, { env: PROD_ENV }));
  assert.equal(plain.searchParams.get("prompt"), null);
  assert.equal(plain.searchParams.get("max_age"), null);
  assert.equal(reauth.searchParams.get("prompt"), "login");
  assert.equal(reauth.searchParams.get("max_age"), "0");
  reauth.searchParams.delete("prompt");
  reauth.searchParams.delete("max_age");
  assert.equal(reauth.toString(), plain.toString());
});
