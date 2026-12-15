import { handleResetPassword } from "@/lib/auth/handlers/resetPassword";
import { resetPasswordDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = (request: Request) => handleResetPassword(request, resetPasswordDeps());
