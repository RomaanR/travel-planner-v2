// Tiny Bedrock check through the app's own client (src/lib/llm.ts): node scripts/bedrock-smoke.mjs
// Needs AWS credentials (default chain) and bedrock:InvokeModel* on the inference profile.
import { llm, MODEL_ID } from "../src/lib/llm.ts";

const stream = await llm.messages.stream({
  model: MODEL_ID,
  max_tokens: 10,
  messages: [{ role: "user", content: "Say OK" }],
});

let text = "";
const eventTypes = new Set();
for await (const chunk of stream) {
  eventTypes.add(chunk.type);
  if (chunk.type === "content_block_delta" && chunk.delta.type === "text_delta") text += chunk.delta.text;
}
const final = await stream.finalMessage();
console.log(JSON.stringify({ model: MODEL_ID, text, stop_reason: final.stop_reason, usage: final.usage, eventTypes: [...eventTypes] }));
