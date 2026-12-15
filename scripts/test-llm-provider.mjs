// LLM provider switch (src/lib/llm.ts): Bedrock by default, the direct Anthropic API with LLM_PROVIDER=anthropic.
// No AWS or Anthropic call is made; a local server answers the way the direct API does for 429 / 529.
// Run: node --test scripts/test-llm-provider.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { createClient, isThrottled, llm, resolveModelId, resolveProvider } from "../src/lib/llm.ts";

const BEDROCK_ENV = { AWS_REGION: "us-east-2" };

test("provider defaults to bedrock when LLM_PROVIDER is unset or blank", () => {
  assert.equal(resolveProvider({}), "bedrock");
  assert.equal(resolveProvider({ LLM_PROVIDER: "  " }), "bedrock");
  assert.ok(createClient(BEDROCK_ENV) instanceof AnthropicBedrock);
});

test("LLM_PROVIDER=anthropic with a key builds the direct client, not Bedrock", () => {
  const client = createClient({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "sk-ant-test" });
  assert.ok(client instanceof Anthropic);
  assert.ok(!(client instanceof AnthropicBedrock));
});

test("LLM_PROVIDER=anthropic without a key fails with a clear error", () => {
  assert.throws(() => createClient({ LLM_PROVIDER: "anthropic" }), /ANTHROPIC_API_KEY is not set/);
  assert.throws(() => createClient({ LLM_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "  " }), /ANTHROPIC_API_KEY is not set/);
});

test("an unknown provider is rejected when the client is created", () => {
  assert.throws(() => createClient({ LLM_PROVIDER: "openai" }), /LLM_PROVIDER must be/);
});

test("the shared llm client is lazy: importing never throws, first use reports the missing key", () => {
  const saved = { p: process.env.LLM_PROVIDER, k: process.env.ANTHROPIC_API_KEY };
  process.env.LLM_PROVIDER = "anthropic";
  delete process.env.ANTHROPIC_API_KEY;
  try {
    assert.throws(() => llm.messages.stream({ model: "m", max_tokens: 1, messages: [] }), /ANTHROPIC_API_KEY is not set/);
  } finally {
    if (saved.p === undefined) delete process.env.LLM_PROVIDER; else process.env.LLM_PROVIDER = saved.p;
    if (saved.k !== undefined) process.env.ANTHROPIC_API_KEY = saved.k;
  }
});

test("model id: Bedrock profile by default, API alias for anthropic, each overridable", () => {
  assert.equal(resolveModelId({}), "us.anthropic.claude-sonnet-4-6");
  assert.equal(resolveModelId({ BEDROCK_MODEL_ID: "us.custom" }), "us.custom");
  assert.equal(resolveModelId({ LLM_PROVIDER: "anthropic" }), "claude-sonnet-4-6");
  assert.equal(resolveModelId({ LLM_PROVIDER: "anthropic", ANTHROPIC_MODEL_ID: "claude-x" }), "claude-x");
  // the other provider's override does not leak across
  assert.equal(resolveModelId({ LLM_PROVIDER: "anthropic", BEDROCK_MODEL_ID: "us.custom" }), "claude-sonnet-4-6");
  assert.equal(resolveModelId({ ANTHROPIC_MODEL_ID: "claude-x" }), "us.anthropic.claude-sonnet-4-6");
});

let reply = { status: 429, type: "rate_limit_error" };
const server = http.createServer((req, res) => {
  req.resume();
  res.writeHead(reply.status, { "content-type": "application/json", "request-id": "test" });
  res.end(JSON.stringify({ type: "error", error: { type: reply.type, message: "x" } }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => server.close());
const call = () => new Anthropic({ apiKey: "k", maxRetries: 0, baseURL: `http://127.0.0.1:${server.address().port}` })
  .messages.stream({ model: "claude-sonnet-4-6", max_tokens: 10, messages: [{ role: "user", content: "x" }] }).finalMessage();

test("direct API 429 and 529 overloaded_error count as throttling", async () => {
  for (const r of [{ status: 429, type: "rate_limit_error" }, { status: 529, type: "overloaded_error" }]) {
    reply = r;
    const err = await call().catch((e) => e);
    assert.equal(err.status, r.status);
    assert.equal(isThrottled(err), true, String(r.status));
  }
});

test("other direct API failures are not mistaken for throttling", async () => {
  for (const r of [{ status: 401, type: "authentication_error" }, { status: 400, type: "invalid_request_error" }, { status: 500, type: "api_error" }]) {
    reply = r;
    const err = await call().catch((e) => e);
    assert.equal(isThrottled(err), false, String(r.status));
  }
});

test("isThrottled matches overloaded errors without a status, and Bedrock ThrottlingException", () => {
  assert.equal(isThrottled({ error: { error: { type: "overloaded_error" } } }), true);
  assert.equal(isThrottled(new Error('{"type":"overloaded_error"}')), true);
  assert.equal(isThrottled(Object.assign(new Error("x"), { name: "ThrottlingException" })), true);
  assert.equal(isThrottled(new Error("plain")), false);
  assert.equal(isThrottled(undefined), false);
});
