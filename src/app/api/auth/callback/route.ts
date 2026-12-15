import { handleCallback } from "@/lib/auth/handlers/callback";
import { callbackDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = (request: Request) => handleCallback(request, callbackDeps());
