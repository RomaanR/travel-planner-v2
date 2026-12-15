import { handleConfirm } from "@/lib/auth/handlers/confirm";
import { confirmDeps } from "@/lib/auth/handlers/deps";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const POST = (request: Request) => handleConfirm(request, confirmDeps());
