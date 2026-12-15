// Readiness gate for production auth settings (src/lib/auth/readiness.ts) and the brand rule for
// user-facing copy. Run: node --test scripts/test-auth-readiness-copy.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { authConfigProblems } from "../src/lib/auth/config.ts";
import { authNotReady } from "../src/lib/auth/readiness.ts";
import { PROD_ENV, DEV_ENV } from "./auth-test-helpers.mjs";

const FULL = { ...PROD_ENV, EMAIL_HASH_PEPPER: "a-real-pepper" };

test("production with every auth setting present is ready", async () => {
  assert.deepEqual(authConfigProblems(FULL), []);
  const logs = [];
  assert.equal(authNotReady(FULL, (...a) => logs.push(a)), null);
  assert.deepEqual(logs, []);
});

test("production: each missing setting (or a placeholder / blank pepper) makes it not ready, naming only the setting", async () => {
  for (const name of ["EMAIL_HASH_PEPPER", "COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID", "COGNITO_CLIENT_SECRET", "COGNITO_DOMAIN", "AUTH_ALLOWED_HOSTS", "COGNITO_REGION"]) {
    const env = { ...FULL, [name]: undefined };
    assert.deepEqual(authConfigProblems(env), [name], name);
    const logs = [];
    const res = authNotReady(env, (n, f) => logs.push({ n, f }));
    assert.equal(res.status, 503, name);
    assert.deepEqual(await res.json(), { ok: false, reason: "auth_config" });
    assert.deepEqual(logs, [{ n: "auth_config_missing", f: { cause: "ready", missing: [name] } }]);
    assert.ok(!JSON.stringify(logs).includes("testclientsecret456"), "no values in the log");
  }
  for (const pepper of ["", "   ", "PLACEHOLDER-set-me"]) {
    assert.deepEqual(authConfigProblems({ ...FULL, EMAIL_HASH_PEPPER: pepper }), ["EMAIL_HASH_PEPPER"], JSON.stringify(pepper));
  }
  assert.deepEqual(authConfigProblems({ NODE_ENV: "production" }).length, 7);
});

test("development and test never gate readiness", () => {
  assert.deepEqual(authConfigProblems({ ...DEV_ENV, COGNITO_CLIENT_ID: undefined }), []);
  assert.deepEqual(authConfigProblems({ NODE_ENV: "test" }), []);
  assert.equal(authNotReady({ NODE_ENV: "development" }, () => {}), null);
});

test("/api/ready is gated by it, /api/health is not (the ALB and the container health check use /api/health)", () => {
  const ready = fs.readFileSync(new URL("../src/app/api/ready/route.ts", import.meta.url), "utf8");
  const health = fs.readFileSync(new URL("../src/app/api/health/route.ts", import.meta.url), "utf8");
  assert.match(ready, /authNotReady\(process\.env/);
  assert.doesNotMatch(health, /auth/i);
  const alb = fs.readFileSync(new URL("../infra/modules/alb/main.tf", import.meta.url), "utf8");
  assert.match(alb, /path\s*=\s*"\/api\/health"/, "the ALB target group checks /api/health");
  const ecs = fs.readFileSync(new URL("../infra/modules/ecs-service/main.tf", import.meta.url), "utf8");
  assert.match(ecs, /\/api\/health/);
  assert.doesNotMatch(ecs, /\/api\/ready/);
});

test("brand rule: no \"AI\" in the pricing and FAQ copy shown to visitors", () => {
  for (const file of ["../src/app/pricing/page.tsx", "../src/content/faqs.ts"]) {
    const text = fs.readFileSync(new URL(file, import.meta.url), "utf8");
    assert.doesNotMatch(text, /\bAI\b/, file);
  }
});
