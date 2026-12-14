import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";

// Claude on Amazon Bedrock. Credentials come from the default AWS chain (the ECS task role in
// production, the developer's profile locally) — there is no API key.
export const llm = new AnthropicBedrock({ awsRegion: process.env.AWS_REGION ?? "us-east-2" });

// Cross-region inference profile for Claude Sonnet 4.6.
export const MODEL_ID = process.env.BEDROCK_MODEL_ID ?? "us.anthropic.claude-sonnet-4-6";

/** True when Bedrock (or the SDK) reports throttling — HTTP 429 / ThrottlingException. */
export function isThrottled(err: unknown): boolean {
  const e = err as { status?: number; name?: string; message?: string } | null;
  return e?.status === 429 || e?.name === "ThrottlingException" || /ThrottlingException|Too many requests/i.test(e?.message ?? "");
}
