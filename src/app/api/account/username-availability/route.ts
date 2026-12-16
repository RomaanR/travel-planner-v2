import { authWarn } from "@/lib/auth/log";
import { handleUsernameAvailability } from "@/lib/account/profileHandlers";
import { prisma } from "@/lib/db";
import { getClientIp, limitUsernameCheck } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = (request: Request) =>
  handleUsernameAvailability(request, {
    env: process.env,
    log: authWarn,
    clientIp: (headers) => getClientIp(headers, "/api/account") ?? (process.env.NODE_ENV === "development" ? "127.0.0.1" : null),
    limitUsernameCheck: (ip) => limitUsernameCheck(ip),
    profiles: prisma.accountProfile,
  });
