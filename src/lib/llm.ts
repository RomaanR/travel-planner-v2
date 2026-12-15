import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";

// Claude, through one of two providers chosen by LLM_PROVIDER:
//   "bedrock" (default) — Amazon Bedrock. Credentials come from the default AWS chain (the ECS task
//                         role in production, the developer's profile locally); there is no API key.
//   "anthropic"         — the direct Anthropic API with ANTHROPIC_API_KEY. Used while Bedrock is
//                         unavailable; flip LLM_PROVIDER back, no code change needed.
// Both SDKs share the same Messages API, so the route is provider-agnostic.

type Env = Record<string, string | undefined>;
// The only call the app makes; Bedrock's client lacks the direct API's other Messages methods.
type LlmClient = { messages: Pick<Anthropic["messages"], "stream"> };

export function resolveProvider(env: Env = process.env): "bedrock" | "anthropic" {
  const provider = env.LLM_PROVIDER?.trim().toLowerCase() || "bedrock";
  if (provider !== "bedrock" && provider !== "anthropic") {
    throw new Error(`LLM_PROVIDER must be "bedrock" or "anthropic" (got "${env.LLM_PROVIDER}")`);
  }
  return provider;
}

/** The model id actually sent (and written to CostLog): the Bedrock inference profile or the API alias. */
export function resolveModelId(env: Env = process.env): string {
  // Does not validate LLM_PROVIDER (createClient does) so importing this module never throws.
  return env.LLM_PROVIDER?.trim().toLowerCase() === "anthropic"
    ? env.ANTHROPIC_MODEL_ID?.trim() || "claude-sonnet-4-6"
    // Cross-region inference profile for Claude Sonnet 4.6.
    : env.BEDROCK_MODEL_ID ?? "us.anthropic.claude-sonnet-4-6";
}

export function createClient(env: Env = process.env): LlmClient {
  if (resolveProvider(env) === "bedrock") {
    return new AnthropicBedrock({ awsRegion: env.AWS_REGION ?? "us-east-2" });
  }
  const apiKey = env.ANTHROPIC_API_KEY?.trim();
  if (!apiKey) throw new Error('LLM_PROVIDER is "anthropic" but ANTHROPIC_API_KEY is not set');
  return new Anthropic({ apiKey });
}

let client: LlmClient | undefined;

// Created on first use, not at import, so `next build` works without a key or AWS credentials and a
// missing key fails the generation (which the route reports and refunds) instead of crashing startup.
export const llm = {
  messages: {
    stream: (...args: Parameters<Anthropic["messages"]["stream"]>) =>
      (client ??= createClient()).messages.stream(...args),
  },
};

export const MODEL_ID = resolveModelId();

/** True when the provider reports throttling or overload: HTTP 429 / ThrottlingException (Bedrock), 429 / 529 overloaded_error (Anthropic). */
export function isThrottled(err: unknown): boolean {
  const e = err as { status?: number; name?: string; message?: string; error?: { error?: { type?: string } } } | null;
  return (
    e?.status === 429 ||
    e?.status === 529 ||
    e?.name === "ThrottlingException" ||
    e?.error?.error?.type === "overloaded_error" ||
    /ThrottlingException|Too many requests|overloaded_error/i.test(e?.message ?? "")
  );
}
