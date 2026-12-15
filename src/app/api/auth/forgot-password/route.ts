import { handleForgotPassword } from "@/lib/auth/handlers/forgotPassword";
import { forgotPasswordDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = (request: Request) => handleForgotPassword(request, forgotPasswordDeps());
