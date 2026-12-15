import { handleSignIn } from "@/lib/auth/handlers/signIn";
import { signInDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = (request: Request) => handleSignIn(request, signInDeps());
