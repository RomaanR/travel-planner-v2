// Cloudflare Turnstile server-side verification (sign-up, forgot-password, resend-code).
// No aliased imports and fetch is injectable, so scripts/test-auth-routes-*.mjs can load it directly.
//
// TURNSTILE_SECRET_KEY unset, or still the Terraform placeholder:
//   strict mode (production, the default)  -> FAIL CLOSED: { ok: false, reason: "unconfigured" }
//   development / test                     -> skipped: { ok: true, skipped: true }
// A real secret always verifies, in every environment. Nothing from the token or the response is logged.
import { isProduction } from "./auth/config.ts";
import type { AuthEnv } from "./auth/config.ts";
import { authWarn } from "./auth/log.ts";
import type { AuthLogger } from "./auth/log.ts";

export const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
export const TURNSTILE_PLACEHOLDER = "PLACEHOLDER-set-me";
const TIMEOUT_MS = 4000;

export type TurnstileResult =
  | { ok: true; skipped?: boolean }
  /** failed: Cloudflare said no (or no token). unconfigured: no secret in strict mode. unavailable: Cloudflare unreachable. */
  | { ok: false; reason: "failed" | "unconfigured" | "unavailable" };

export type TurnstileFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type VerifyTurnstileInput = {
  token: string | undefined;
  /** Client IP; sent as remoteip when it is a plain address (an IPv6 /64 prefix is not). */
  ip: string | null;
  env?: AuthEnv;
  fetch?: TurnstileFetch;
  log?: AuthLogger;
};

export async function verifyTurnstile(input: VerifyTurnstileInput): Promise<TurnstileResult> {
  const env = input.env ?? process.env;
  const log = input.log ?? authWarn;
  const secret = env.TURNSTILE_SECRET_KEY?.trim();

  if (!secret || secret === TURNSTILE_PLACEHOLDER) {
    if (isProduction(env)) {
      log("turnstile_unconfigured", { cause: "TURNSTILE_SECRET_KEY" });
      return { ok: false, reason: "unconfigured" };
    }
    return { ok: true, skipped: true };
  }

  if (!input.token) return { ok: false, reason: "failed" };

  const body = new URLSearchParams({ secret, response: input.token });
  if (input.ip && !input.ip.includes("/")) body.set("remoteip", input.ip);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const doFetch = input.fetch ?? globalThis.fetch;
    const response = await doFetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      cache: "no-store",
      signal: controller.signal,
    });
    const json = (await response.json()) as { success?: unknown };
    if (!response.ok && response.status >= 500) {
      log("turnstile_unavailable", { cause: `http_${response.status}` });
      return { ok: false, reason: "unavailable" };
    }
    return json.success === true ? { ok: true } : { ok: false, reason: "failed" };
  } catch (err) {
    log("turnstile_unavailable", { cause: err instanceof Error ? err.name : "unknown" });
    return { ok: false, reason: "unavailable" };
  } finally {
    clearTimeout(timer);
  }
}
