// CSRF and redirect hygiene for the /api/auth/* and /api/account/* routes.
//
// The container runs with HOSTNAME=0.0.0.0, so req.url and nextUrl.origin are not the public
// origin and are never used here. Hosts come from the Host and Origin request headers, checked
// against the AUTH_ALLOWED_HOSTS allowlist (see config.ts).
import { allowedHosts, isProduction } from "./config.ts";
import type { AuthEnv } from "./config.ts";

export type CsrfFailure = { ok: false; status: 403 | 415; code: "BAD_CONTENT_TYPE" | "BAD_ORIGIN" };

/** Thrown by assertSameOriginJson. Map it to `status` (415 or 403) with a generic body. */
export class CsrfError extends Error {
  status: 403 | 415;
  code: CsrfFailure["code"];
  constructor(failure: CsrfFailure) {
    super(failure.code);
    this.name = "CsrfError";
    this.status = failure.status;
    this.code = failure.code;
  }
}

/** Lower-cased host[:port] of an Origin header value, or null when it is missing, "null" or malformed. */
function originHost(origin: string | null, env: AuthEnv): string | null {
  if (!origin) return null;
  try {
    const url = new URL(origin);
    // Plain http is only acceptable for local development.
    if (url.protocol !== "https:" && !(url.protocol === "http:" && !isProduction(env))) return null;
    return url.host.toLowerCase();
  } catch {
    return null;
  }
}

/** The request's own host (Host header) when it is on the allowlist, for building redirect URIs. Null otherwise. */
export function allowedRequestHost(headers: Headers, env: AuthEnv = process.env): string | null {
  const host = headers.get("host")?.trim().toLowerCase();
  return host && allowedHosts(env).includes(host) ? host : null;
}

/** `https://<host>` (http for localhost outside production), or null when the host is not allowed. */
export function allowedRequestOrigin(headers: Headers, env: AuthEnv = process.env): string | null {
  const host = allowedRequestHost(headers, env);
  if (!host) return null;
  const local = host.startsWith("localhost") || host.startsWith("127.0.0.1");
  return `${local && !isProduction(env) ? "http" : "https"}://${host}`;
}

export function checkSameOriginJson(request: Request, env: AuthEnv = process.env): { ok: true } | CsrfFailure {
  const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return { ok: false, status: 415, code: "BAD_CONTENT_TYPE" };
  const host = originHost(request.headers.get("origin"), env);
  if (!host || !allowedHosts(env).includes(host)) return { ok: false, status: 403, code: "BAD_ORIGIN" };
  return { ok: true };
}

/**
 * Requires `Content-Type: application/json` and an `Origin` header whose host is on the allowlist.
 * A missing Origin is rejected. Throws CsrfError.
 */
export function assertSameOriginJson(request: Request, env: AuthEnv = process.env): void {
  const result = checkSameOriginJson(request, env);
  if (!result.ok) throw new CsrfError(result);
}

const MAX_RETURN_TO_LENGTH = 2048;

/**
 * Only same-origin relative paths survive: a single leading "/", no "//" or "/\" (protocol-relative
 * URLs), no absolute or javascript: URLs, no control characters (CR/LF/tab are stripped by browsers
 * and enable header and scheme smuggling). Anything else becomes "/".
 */
export function sanitizeReturnTo(path: string | null | undefined): string {
  if (typeof path !== "string" || path.length === 0 || path.length > MAX_RETURN_TO_LENGTH) return "/";
  if (path[0] !== "/" || path[1] === "/" || path[1] === "\\") return "/";
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F\\]/.test(path)) return "/";
  try {
    // Resolving against a dummy origin must not change the origin.
    const url = new URL(path, "http://relative.invalid");
    if (url.origin !== "http://relative.invalid") return "/";
    // Dot segments can collapse into a leading "//" (e.g. "/..//host"), which reads as another host.
    if (url.pathname.startsWith("//")) return "/";
  } catch {
    return "/";
  }
  return path;
}
