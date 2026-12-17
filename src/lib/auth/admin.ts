// Cognito admin operations (AWS SDK, signed with the ECS task role). NODE RUNTIME ONLY: never
// import this from middleware or any Edge code. The SDK is imported lazily so loading this file is cheap.
// IAM needed (scoped to the pool ARN): cognito-idp:AdminDeleteUser, AdminUserGlobalSignOut, AdminGetUser, ListUsers.
//
// `username` is the user pool username: for a native (email) user the `sub` works; for a federated
// Google user it must be the `Google_...` value, i.e. the `cognito:username` claim of their ID token
// (SessionUser.cognitoUsername).
import type { AuthEnv } from "./config.ts";

type Sdk = typeof import("@aws-sdk/client-cognito-identity-provider");
export type SendOptions = { abortSignal?: AbortSignal };
export type AdminSend = (command: unknown, options?: SendOptions) => Promise<unknown>;

export type AdminOptions = {
  env?: AuthEnv;
  /** Test seam: replaces the real client's send(). */
  send?: AdminSend;
  /** Cancels the Cognito call(s) of one admin operation. */
  signal?: AbortSignal;
};

/**
 * One shared client for a batch of calls, built on first use with a single attempt (no hidden retries: callers
 * bound the time). A failed load is forgotten, so the next call tries again instead of failing for the life of
 * the process. `loadSdk` is a test seam.
 */
export function createAdminSend(env: AuthEnv = process.env, loadSdk: () => Promise<Sdk> = () => import("@aws-sdk/client-cognito-identity-provider")): AdminSend {
  const { region } = readCognitoAdminConfig(env);
  let client: Promise<InstanceType<Sdk["CognitoIdentityProviderClient"]>> | undefined;
  const getClient = () =>
    (client ??= loadSdk()
      .then((sdk) => new sdk.CognitoIdentityProviderClient({ region, maxAttempts: 1 }))
      .catch((e) => {
        client = undefined;
        throw e;
      }));
  return async (command, options) => (await getClient()).send(command as never, options);
}

async function prepare(opts: AdminOptions): Promise<{ sdk: Sdk; userPoolId: string; send: AdminSend }> {
  const sdk = await import("@aws-sdk/client-cognito-identity-provider");
  const { region, userPoolId } = readCognitoAdminConfig(opts.env);
  const send = opts.send ?? ((command: unknown, options?: SendOptions) => new sdk.CognitoIdentityProviderClient({ region }).send(command as never, options));
  return { sdk, userPoolId, send };
}

// The admin calls need only the region and the pool, not the app client secret.
function readCognitoAdminConfig(env: AuthEnv = process.env): { region: string; userPoolId: string } {
  const region = env.COGNITO_REGION?.trim();
  const userPoolId = env.COGNITO_USER_POOL_ID?.trim();
  if (!region || !userPoolId) throw new Error("Cognito is not configured: COGNITO_REGION and COGNITO_USER_POOL_ID are required");
  return { region, userPoolId };
}

export async function adminDeleteUser(username: string, opts: AdminOptions = {}): Promise<void> {
  const { sdk, userPoolId, send } = await prepare(opts);
  await send(new sdk.AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username }));
}

/** Invalidates every refresh token of the user ("sign out everywhere"). Issued ID tokens live on until expiry; see revocation.ts. */
export async function adminUserGlobalSignOut(username: string, opts: AdminOptions = {}): Promise<void> {
  const { sdk, userPoolId, send } = await prepare(opts);
  await send(new sdk.AdminUserGlobalSignOutCommand({ UserPoolId: userPoolId, Username: username }));
}

export type AdminUser = { username: string; sub: string | null; email: string | null; enabled: boolean; status: string | null };

export async function adminGetUser(username: string, opts: AdminOptions = {}): Promise<AdminUser> {
  const { sdk, userPoolId, send } = await prepare(opts);
  const out = (await send(new sdk.AdminGetUserCommand({ UserPoolId: userPoolId, Username: username }), { abortSignal: opts.signal })) as {
    Username?: string;
    Enabled?: boolean;
    UserStatus?: string;
    UserAttributes?: { Name?: string; Value?: string }[];
  };
  const attr = (name: string) => out.UserAttributes?.find((a) => a.Name === name)?.Value ?? null;
  return { username: out.Username ?? username, sub: attr("sub"), email: attr("email"), enabled: out.Enabled !== false, status: out.UserStatus ?? null };
}

// A Cognito `sub` is a lower-case UUID.
const SUB_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Finds a user by `sub` with ListUsers. AdminGetUser cannot resolve the `sub` of a federated (Google) user, whose
 * pool username is `Google_...`. Returns null when nobody has that sub. Needs cognito-idp:ListUsers on the pool.
 */
export async function adminFindUserBySub(sub: string, opts: AdminOptions = {}): Promise<{ email: string | null } | null> {
  // The filter is built from a string, so the value is validated right here, not trusted from the caller.
  if (!SUB_PATTERN.test(sub)) throw new Error("adminFindUserBySub: not a sub");
  const { sdk, userPoolId, send } = await prepare(opts);
  const out = (await send(new sdk.ListUsersCommand({ UserPoolId: userPoolId, Filter: `sub = "${sub}"`, Limit: 1 }), { abortSignal: opts.signal })) as {
    Users?: { Attributes?: { Name?: string; Value?: string }[] }[];
  };
  const user = out.Users?.[0];
  if (!user) return null;
  return { email: user.Attributes?.find((a) => a.Name === "email")?.Value ?? null };
}
