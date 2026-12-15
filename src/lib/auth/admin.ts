// Cognito admin operations (AWS SDK, signed with the ECS task role). NODE RUNTIME ONLY: never
// import this from middleware or any Edge code. The SDK is imported lazily so loading this file is cheap.
// IAM needed (scoped to the pool ARN): cognito-idp:AdminDeleteUser, AdminUserGlobalSignOut, AdminGetUser.
//
// `username` is the user pool username: for a native (email) user the `sub` works; for a federated
// Google user it must be the `Google_...` value, i.e. the `cognito:username` claim of their ID token
// (SessionUser.cognitoUsername).
import type { AuthEnv } from "./config.ts";

type Sdk = typeof import("@aws-sdk/client-cognito-identity-provider");
export type AdminSend = (command: unknown) => Promise<unknown>;

export type AdminOptions = {
  env?: AuthEnv;
  /** Test seam: replaces the real client's send(). */
  send?: AdminSend;
};

async function prepare(opts: AdminOptions): Promise<{ sdk: Sdk; userPoolId: string; send: AdminSend }> {
  const sdk = await import("@aws-sdk/client-cognito-identity-provider");
  const { region, userPoolId } = readCognitoAdminConfig(opts.env);
  const send = opts.send ?? ((command: unknown) => new sdk.CognitoIdentityProviderClient({ region }).send(command as never));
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
  const out = (await send(new sdk.AdminGetUserCommand({ UserPoolId: userPoolId, Username: username }))) as {
    Username?: string;
    Enabled?: boolean;
    UserStatus?: string;
    UserAttributes?: { Name?: string; Value?: string }[];
  };
  const attr = (name: string) => out.UserAttributes?.find((a) => a.Name === name)?.Value ?? null;
  return { username: out.Username ?? username, sub: attr("sub"), email: attr("email"), enabled: out.Enabled !== false, status: out.UserStatus ?? null };
}
