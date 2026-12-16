import { getCurrentUser } from "@/lib/auth";
import { authWarn } from "@/lib/auth/log";
import { handleCreateProfile, handleGetProfile, handleUpdateProfile, type ProfileDeps } from "@/lib/account/profileHandlers";
import { prisma } from "@/lib/db";
import { limitProfileWrite } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const deps = (): ProfileDeps => ({
  env: process.env,
  log: authWarn,
  getUser: () => getCurrentUser({ checkRevoked: true }),
  profiles: prisma.accountProfile,
  limitProfileWrite: (userId) => limitProfileWrite(userId),
});

export const GET = () => handleGetProfile(deps());
export const POST = (request: Request) => handleCreateProfile(request, deps());
export const PUT = (request: Request) => handleUpdateProfile(request, deps());
