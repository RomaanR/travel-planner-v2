// Email normalisation and keyed hashes (Web Crypto, Edge-safe), plus the disposable-domain check.
// Raw emails never go into Redis keys or the CostLog: only tombstoneKey() output does.
import { usablePepper } from "./config.ts";
import { hmacSha256 } from "./secretHash.ts";

/**
 * Canonical form of an address for fraud and limit keys (never for sending mail): trimmed,
 * lower-cased, "+tag" removed, and for gmail.com and googlemail.com (treated as one) dots removed.
 */
export function normalizeEmail(email: string): string {
  const trimmed = email.trim().toLowerCase();
  const at = trimmed.lastIndexOf("@");
  if (at < 1) return trimmed;
  let local = trimmed.slice(0, at);
  let domain = trimmed.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (domain === "gmail.com") local = local.replace(/\./g, "");
  return `${local}@${domain}`;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Thrown when there is no usable EMAIL_HASH_PEPPER. Callers treat it as "cannot key this email". */
export class PepperMissingError extends Error {
  constructor() {
    super("EMAIL_HASH_PEPPER is not set");
    this.name = "PepperMissingError";
  }
}

/** "tomb:" + hex(HMAC-SHA256(pepper, normalizedEmail)). Stable, not reversible without the pepper. */
export async function tombstoneKey(email: string, pepper: string): Promise<string> {
  if (!pepper) throw new PepperMissingError();
  return "tomb:" + toHex(await hmacSha256(pepper, normalizeEmail(email)));
}

/** tombstoneKey with the pepper read from EMAIL_HASH_PEPPER at call time. */
export async function tombstoneKeyFromEnv(email: string, env: Record<string, string | undefined> = process.env): Promise<string> {
  return tombstoneKey(email, usablePepper(env.EMAIL_HASH_PEPPER));
}

// ─── Disposable domains ───────────────────────────────────────────────────────

export type DisposableLoader = () => Promise<readonly string[]>;

const defaultLoader: DisposableLoader = async () => {
  // Lazy: the list is large and only the sign-up route needs it. Node needs the JSON import attribute.
  const mod = await import("disposable-email-domains", { with: { type: "json" } });
  return mod.default as string[];
};

let cachedList: Set<string> | null = null;

/** Test seam: forget the loaded list. */
export function resetDisposableCache(): void {
  cachedList = null;
}

/**
 * True when the address's domain (or a parent domain) is on the disposable-email-domains list.
 * If the list cannot be loaded it answers false (sign-up is not blocked by a packaging problem).
 */
export async function isDisposableEmail(email: string, loader: DisposableLoader = defaultLoader): Promise<boolean> {
  const at = email.trim().lastIndexOf("@");
  if (at < 1) return false;
  if (!cachedList) {
    try {
      cachedList = new Set((await loader()).map((d) => d.toLowerCase()));
    } catch {
      return false;
    }
  }
  const labels = email.trim().slice(at + 1).toLowerCase().split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    if (cachedList.has(labels.slice(i).join("."))) return true;
  }
  return false;
}
