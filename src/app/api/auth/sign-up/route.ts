import { handleSignUp } from "@/lib/auth/handlers/signUp";
import { signUpDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = (request: Request) => handleSignUp(request, signUpDeps());
