// Error shapes from the Bedrock client (no AWS call): a local server answers like Bedrock does when it
// throttles or rejects, and we check what the SDK throws and that isThrottled() recognises it.
// Run: node --test scripts/test-bedrock-errors.mjs
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { isThrottled } from "../src/lib/llm.ts";

let reply = { status: 429, errorType: "ThrottlingException", message: "Too many requests, please wait before trying again." };
const server = http.createServer((req, res) => {
  req.resume();
  res.writeHead(reply.status, { "content-type": "application/json", "x-amzn-errortype": reply.errorType, "x-amzn-requestid": "test" });
  res.end(JSON.stringify({ message: reply.message }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => server.close());

const client = () => new AnthropicBedrock({
  awsRegion: "us-east-2", awsAccessKey: "AKIATESTTESTTESTTEST", awsSecretKey: "test", maxRetries: 0,
  baseURL: `http://127.0.0.1:${server.address().port}`,
});
const call = () => client().messages.stream({ model: "us.anthropic.claude-sonnet-4-6", max_tokens: 10, messages: [{ role: "user", content: "x" }] }).finalMessage();

test("Bedrock 429 ThrottlingException surfaces as status 429 and isThrottled() is true", async () => {
  reply = { status: 429, errorType: "ThrottlingException", message: "Too many requests, please wait before trying again." };
  const err = await call().catch((e) => e);
  assert.equal(err.status, 429);
  assert.equal(isThrottled(err), true);
});

test("other Bedrock failures are not mistaken for throttling", async () => {
  for (const r of [
    { status: 403, errorType: "AccessDeniedException", message: "no access" },
    { status: 400, errorType: "ValidationException", message: "bad request" },
    { status: 500, errorType: "InternalServerException", message: "boom" },
  ]) {
    reply = r;
    const err = await call().catch((e) => e);
    assert.equal(err.status, r.status);
    assert.equal(isThrottled(err), false, r.errorType);
  }
});

test("isThrottled also matches by name and message when no status is present", () => {
  assert.equal(isThrottled(Object.assign(new Error("x"), { name: "ThrottlingException" })), true);
  assert.equal(isThrottled(new Error("ThrottlingException: Too many requests")), true);
  assert.equal(isThrottled(new Error("plain")), false);
  assert.equal(isThrottled(null), false);
});
