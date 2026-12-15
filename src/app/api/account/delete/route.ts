import { getCurrentUser } from "@/lib/auth";
import { adminDeleteUser } from "@/lib/auth/admin";
import { authWarn } from "@/lib/auth/log";
import { createCognitoClient } from "@/lib/auth/cognitoClient";
import { markRevoked } from "@/lib/auth/revocation";
import { deleteUserData } from "@/lib/accountDeletion";
import { handleDeleteAccount } from "@/lib/account/deleteAccountHandler";
import { limitSignInEmail } from "@/lib/ratelimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return handleDeleteAccount(req, {
    getUser: () => getCurrentUser({ checkRevoked: true }),
    limitSignInEmail: (email) => limitSignInEmail(email),
    signInWithPassword: (p) => createCognitoClient().signInWithPassword(p),
    deleteUserData,
    adminDeleteUser: (username) => adminDeleteUser(username),
    markRevoked,
    log: authWarn,
  });
}
