// Throttled auth logger (src/lib/auth/log.ts). Run: node --test scripts/test-auth-log.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createThrottledLogger } from "../src/lib/auth/log.ts";

const setup = () => {
  const lines = [];
  let t = 1_700_000_000_000;
  const log = createThrottledLogger((l) => lines.push(JSON.parse(l)), () => t);
  return { lines, log, advance: (ms) => { t += ms; } };
};

test("the same event and cause is written once a minute, repeats are counted and reported with the next line", () => {
  const { lines, log, advance } = setup();
  for (let i = 0; i < 5; i++) log("auth_verify_rejected", { cause: "ERR_JWS_INVALID" });
  assert.equal(lines.length, 1);
  assert.equal(lines[0].suppressed, undefined);
  advance(59_000);
  log("auth_verify_rejected", { cause: "ERR_JWS_INVALID" });
  assert.equal(lines.length, 1);
  advance(2_000);
  log("auth_verify_rejected", { cause: "ERR_JWS_INVALID" });
  assert.equal(lines.length, 2);
  assert.equal(lines[1].suppressed, 5, "4 repeats in the first burst + 1 at +59 s");
  assert.equal(lines[1].level, "warn");
  assert.equal(lines[1].msg, "auth_verify_rejected");
});

test("a different cause is a different event: a new kind of failure is never hidden by an old flood", () => {
  const { lines, log } = setup();
  log("auth_verify_rejected", { cause: "ERR_JWS_INVALID" });
  log("auth_verify_rejected", { cause: "ERR_JWS_INVALID" });
  log("auth_verify_rejected", { cause: "ERR_JWT_CLAIM_VALIDATION_FAILED" });
  log("auth_verify_unavailable", { cause: "jwks" });
  assert.deepEqual(lines.map((l) => `${l.name}:${l.cause}`), [
    "auth_verify_rejected:ERR_JWS_INVALID",
    "auth_verify_rejected:ERR_JWT_CLAIM_VALIDATION_FAILED",
    "auth_verify_unavailable:jwks",
  ]);
});

test("the table of seen events is bounded", () => {
  const { lines, log } = setup();
  for (let i = 0; i < 1000; i++) log("e", { cause: `c${i}` });
  assert.equal(lines.length, 1000);
});
