// The real dependencies for the /api/auth/* handlers, built per request (nothing is read at import
// time). This is the only file in handlers/ that uses the "@/" alias or touches Prisma and Redis, which
// is why the tests never load it. Node runtime only.
import { adminUserGlobalSignOut } from "@/lib/auth/admin";
import { createCognitoClient } from "@/lib/auth/cognitoClient";
import { isDisposableEmail } from "@/lib/auth/emailKey";
import { exchangeCodeForTokens } from "@/lib/auth/oauth";
import { markRevoked } from "@/lib/auth/revocation";
import { authWarn } from "@/lib/auth/log";
import { verifyIdToken } from "@/lib/auth/verify";
import { prisma } from "@/lib/db";
import { getClientIp, limitCodeVerify, limitEmailAction, limitResendEmail, limitResendIp, limitSignInEmail, limitSignInIp, limitSignUpIp } from "@/lib/ratelimit";
import { ensureProfile } from "./profile";

const clientIp = (headers: Headers): string | null =>
  getClientIp(headers, "/api/auth") ?? (process.env.NODE_ENV === "development" ? "127.0.0.1" : null);

const base = () => ({ env: process.env, log: authWarn });
const fetchFn = (input: string, init?: RequestInit) => fetch(input, init);
const verify = (token: string) => verifyIdToken(token);
const profile = (sub: string) => ensureProfile(prisma, sub);

export const signUpDeps = () => ({
  ...base(), cognito: createCognitoClient(), fetch: fetchFn, clientIp,
  limitSignUpIp, limitEmailAction, isDisposable: (email: string) => isDisposableEmail(email),
});
export const confirmDeps = () => ({ ...base(), cognito: createCognitoClient(), limitCodeVerify });
export const resendCodeDeps = () => ({ ...base(), cognito: createCognitoClient(), fetch: fetchFn, clientIp, limitResendIp, limitResendEmail });
export const forgotPasswordDeps = () => ({ ...base(), cognito: createCognitoClient(), fetch: fetchFn, clientIp, limitEmailAction });
export const resetPasswordDeps = confirmDeps;
export const signInDeps = () => ({
  ...base(), cognito: createCognitoClient(), clientIp,
  limitSignInIp, limitSignInEmail, limitResendEmail, verifyIdToken: verify, ensureProfile: profile,
});
export const signOutDeps = () => ({
  ...base(), cognito: createCognitoClient(), verifyIdToken: verify,
  adminUserGlobalSignOut: (username: string) => adminUserGlobalSignOut(username), markRevoked,
});
export const sessionDeps = () => ({ ...base(), verifyIdToken: verify });
export const googleStartDeps = base;
export const callbackDeps = () => ({
  ...base(), verifyIdToken: verify, ensureProfile: profile,
  exchangeCode: (p: { code: string; codeVerifier: string; redirectUri: string }) => exchangeCodeForTokens(p),
});
