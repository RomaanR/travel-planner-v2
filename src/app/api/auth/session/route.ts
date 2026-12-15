import { handleSession } from "@/lib/auth/handlers/session";
import { sessionDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = (request: Request) => handleSession(request, sessionDeps());
