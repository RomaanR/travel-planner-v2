import { handleGoogleStart } from "@/lib/auth/handlers/googleStart";
import { googleStartDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const GET = (request: Request) => handleGoogleStart(request, googleStartDeps());
