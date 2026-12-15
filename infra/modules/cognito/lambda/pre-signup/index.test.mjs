import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHandler, escapeFilterValue, normalizeUser } from "./index.mjs";

const POOL = "us-east-2_TestPool";
const EMAIL = "traveller@example.test";

const user = (over = {}) => ({ username: "native-uuid-1", status: "CONFIRMED", email: EMAIL, emailVerified: true, ...over });

// Fake Cognito: `users` is what ListUsers returns for every filter; every call is recorded.
function setup(users = []) {
  const calls = { list: [], link: [], del: [] };
  const logs = [];
  const cognito = {
    async listUsersByEmail(pool, email) {
      calls.list.push({ pool, email });
      return users;
    },
    async linkGoogleUser(pool, nativeUsername, googleSub) {
      calls.link.push({ pool, nativeUsername, googleSub });
    },
    async deleteUser(pool, username) {
      calls.del.push({ pool, username });
    },
  };
  const handler = createHandler({ cognito, log: (l) => logs.push(l) });
  return { handler, calls, logs };
}

const event = (triggerSource, { email = EMAIL, verified = "true", userName = "Google_1234567890" } = {}) => ({
  triggerSource,
  userPoolId: POOL,
  userName,
  request: { userAttributes: { email, email_verified: verified } },
  response: { autoConfirmUser: false, autoVerifyEmail: false },
});

describe("pre sign-up: external provider (Google)", () => {
  it("links Google to a confirmed native user and auto-confirms", async () => {
    const { handler, calls } = setup([user()]);
    const out = await handler(event("PreSignUp_ExternalProvider"));
    assert.deepEqual(calls.link, [{ pool: POOL, nativeUsername: "native-uuid-1", googleSub: "1234567890" }]);
    assert.equal(calls.del.length, 0);
    assert.equal(out.response.autoConfirmUser, true);
    assert.equal(out.response.autoVerifyEmail, true);
  });

  it("refuses a Google email that is not verified, before any lookup", async () => {
    for (const verified of ["false", null, ""]) {
      const { handler, calls } = setup([user()]);
      await assert.rejects(handler(event("PreSignUp_ExternalProvider", { verified })), /EMAIL_NOT_VERIFIED/);
      assert.equal(calls.list.length, 0);
      assert.equal(calls.link.length, 0);
    }
  });

  it("deletes an unconfirmed squatter, then continues as a new user", async () => {
    const { handler, calls } = setup([user({ username: "squatter", status: "UNCONFIRMED", emailVerified: false })]);
    const out = await handler(event("PreSignUp_ExternalProvider"));
    assert.deepEqual(calls.del, [{ pool: POOL, username: "squatter" }]);
    assert.equal(calls.link.length, 0);
    assert.equal(out.response.autoConfirmUser, true);
  });

  it("auto-confirms a brand new Google user without linking or deleting", async () => {
    const { handler, calls } = setup([]);
    const out = await handler(event("PreSignUp_ExternalProvider"));
    assert.equal(calls.link.length, 0);
    assert.equal(calls.del.length, 0);
    assert.equal(out.response.autoConfirmUser, true);
    assert.equal(out.response.autoVerifyEmail, true);
  });

  it("matches the email case-insensitively", async () => {
    const { handler, calls } = setup([user({ email: "Traveller@Example.TEST" })]);
    await handler(event("PreSignUp_ExternalProvider", { email: "TRAVELLER@example.test" }));
    assert.equal(calls.link.length, 1);
  });

  it("ignores users whose email only looks similar (no prefix or partial match)", async () => {
    const { handler, calls } = setup([user({ email: "traveller@example.test.evil" })]);
    await handler(event("PreSignUp_ExternalProvider"));
    assert.equal(calls.link.length, 0);
  });

  it("looks up the address as sent and in lower case", async () => {
    const { handler, calls } = setup([]);
    await handler(event("PreSignUp_ExternalProvider", { email: "Traveller@Example.test" }));
    assert.deepEqual(calls.list.map((c) => c.email), ["Traveller@Example.test", "traveller@example.test"]);
  });

  it("refuses unexpected states instead of allowing them", async () => {
    const states = [
      [user({ emailVerified: false })], // confirmed but email never verified
      [user({ status: "FORCE_CHANGE_PASSWORD" })],
      [user({ status: "RESET_REQUIRED" })],
      [user({ username: "a" }), user({ username: "b" })], // two confirmed matches
      [user({ username: "a" }), user({ username: "b", status: "UNCONFIRMED", emailVerified: false })],
    ];
    for (const users of states) {
      const { handler, calls } = setup(users);
      await assert.rejects(handler(event("PreSignUp_ExternalProvider")), /UNEXPECTED_ACCOUNT_STATE/);
      assert.equal(calls.link.length + calls.del.length, 0);
    }
  });

  it("accepts the lower-cased user name a case-insensitive pool hands over and links with the Google sub", async () => {
    const { handler, calls } = setup([user({ username: "native-sub-1", status: "CONFIRMED" })]);
    const res = await handler(event("PreSignUp_ExternalProvider", { userName: "google_1234567890" }));
    assert.equal(res.response.autoConfirmUser, true);
    assert.equal(calls.link.length, 1);
    assert.equal(calls.link[0].googleSub, "1234567890");
  });

  it("refuses a user name that is not a Google one", async () => {
    for (const userName of ["Facebook_1", "Google_", null]) {
      const { handler } = setup([]);
      await assert.rejects(handler(event("PreSignUp_ExternalProvider", { userName })), /UNKNOWN_PROVIDER/);
    }
  });
});

describe("pre sign-up: native sign-up", () => {
  it("refuses with ACCOUNT_USES_GOOGLE when a Google-first account has that email", async () => {
    const { handler } = setup([user({ username: "Google_99", status: "EXTERNAL_PROVIDER" })]);
    await assert.rejects(handler(event("PreSignUp_SignUp")), /ACCOUNT_USES_GOOGLE/);
  });

  it("allows the sign-up otherwise and leaves the event unchanged", async () => {
    for (const users of [[], [user({ status: "UNCONFIRMED", emailVerified: false })]]) {
      const { handler, calls } = setup(users);
      const e = event("PreSignUp_SignUp");
      const out = await handler(e);
      assert.equal(out, e);
      assert.equal(out.response.autoConfirmUser, false);
      assert.equal(calls.link.length + calls.del.length, 0);
    }
  });

  it("detects the Google account case-insensitively", async () => {
    const { handler } = setup([user({ username: "Google_99", status: "EXTERNAL_PROVIDER", email: "TRAVELLER@EXAMPLE.TEST" })]);
    await assert.rejects(handler(event("PreSignUp_SignUp")), /ACCOUNT_USES_GOOGLE/);
  });

  it("rejects a sign-up without an email", async () => {
    const { handler } = setup([]);
    await assert.rejects(handler(event("PreSignUp_SignUp", { email: "" })), /MISSING_EMAIL/);
  });
});

describe("pre sign-up: other sources and logging", () => {
  it("passes admin-created and unknown trigger sources through without any lookup", async () => {
    for (const source of ["PreSignUp_AdminCreateUser", "PostConfirmation_ConfirmSignUp", undefined]) {
      const { handler, calls } = setup([user({ status: "EXTERNAL_PROVIDER" })]);
      const e = event(source);
      assert.equal(await handler(e), e);
      assert.equal(calls.list.length, 0);
    }
  });

  it("never logs the email address or the Google id", async () => {
    const { handler, logs } = setup([user()]);
    await handler(event("PreSignUp_ExternalProvider"));
    await assert.rejects(handler(event("PreSignUp_ExternalProvider", { verified: "false" })));
    assert.ok(logs.length >= 2);
    const text = JSON.stringify(logs);
    assert.ok(!text.includes("example.test") && !text.includes("1234567890") && !text.includes("native-uuid"));
  });
});

describe("helpers", () => {
  it("escapes backslashes and quotes in the filter value", () => {
    assert.equal(escapeFilterValue('a"b'), 'a\\"b');
    assert.equal(escapeFilterValue("a\\b"), "a\\\\b");
    assert.equal(escapeFilterValue('x" OR email ^= "'), 'x\\" OR email ^= \\"');
    assert.equal(escapeFilterValue("plain@example.test"), "plain@example.test");
  });

  it("normalizes a ListUsers item", () => {
    assert.deepEqual(
      normalizeUser({ Username: "u1", UserStatus: "CONFIRMED", Attributes: [{ Name: "email", Value: "a@b.c" }, { Name: "email_verified", Value: "true" }] }),
      { username: "u1", status: "CONFIRMED", email: "a@b.c", emailVerified: true },
    );
    assert.equal(normalizeUser({ Username: "u2", UserStatus: "UNCONFIRMED" }).emailVerified, false);
  });
});
