import { handleResendCode } from "@/lib/auth/handlers/resendCode";
import { resendCodeDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = (request: Request) => handleResendCode(request, resendCodeDeps());
