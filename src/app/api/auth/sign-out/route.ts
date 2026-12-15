import { handleSignOut } from "@/lib/auth/handlers/signOut";
import { signOutDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = (request: Request) => handleSignOut(request, signOutDeps());
