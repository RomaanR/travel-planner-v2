import { getCurrentUser } from "@/lib/auth";
import { adminUserGlobalSignOut } from "@/lib/auth/admin";
import { createCognitoClient } from "@/lib/auth/cognitoClient";
import { authWarn } from "@/lib/auth/log";
import { markRevoked } from "@/lib/auth/revocation";
import { verifyIdToken } from "@/lib/auth/verify";
import { handleChangePassword } from "@/lib/account/passwordHandler";
import { limitPasswordChange, limitSignInEmail } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export const POST = (request: Request) =>
  handleChangePassword(request, {
    env: process.env,
    log: authWarn,
    getUser: () => getCurrentUser({ checkRevoked: true }),
    limitPasswordChange: (userId) => limitPasswordChange(userId),
    limitSignInEmail: (email) => limitSignInEmail(email),
    cognito: createCognitoClient(),
    verifyIdToken: (token) => verifyIdToken(token),
    adminUserGlobalSignOut: (username) => adminUserGlobalSignOut(username),
    markRevoked,
  });
