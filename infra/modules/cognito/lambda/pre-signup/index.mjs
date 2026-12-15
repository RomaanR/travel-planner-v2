// Cognito Pre sign-up trigger. Keeps one person on one account (credits and trips are keyed by the Cognito sub):
//
//  PreSignUp_ExternalProvider  first Google sign-in (userName "Google_<google sub>")
//    - Google must say the email is verified, else the sign-in is refused.
//    - A CONFIRMED native user with that email exists: link the Google identity to it, so the tokens carry the
//      native sub and credits and trips stay attached.
//    - Only an UNCONFIRMED native user exists: delete it (pre-hijack defence: someone registered the victim's
//      address without owning it and must not capture the victim's Google login), then continue as a new user.
//    - Anything else unexpected (confirmed but unverified, FORCE_CHANGE_PASSWORD, several matches, ...): refuse.
//  PreSignUp_SignUp            native sign-up: refused with ACCOUNT_USES_GOOGLE when a Google-first account holds
//                              that email (the first-created account is primary; no merging of two profiles).
//  PreSignUp_AdminCreateUser   and any other source: unchanged.
//
// Logs the trigger source and the outcome only: never an email address, token or user name.

const GOOGLE_PREFIX = "Google_";
const NATIVE_PROVIDER = "Cognito";
const EXTERNAL = "EXTERNAL_PROVIDER";

const logLine = (fields) => console.log(JSON.stringify({ name: "cognito_presignup", ...fields }));

// Cognito filter values are double-quoted; a backslash or quote inside must be escaped.
export const escapeFilterValue = (value) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

const attr = (list, name) => list?.find((a) => a.Name === name)?.Value;

// ListUsers item -> { username, status, email, emailVerified }
export function normalizeUser(u) {
  return {
    username: u.Username,
    status: u.UserStatus,
    email: attr(u.Attributes, "email") ?? "",
    emailVerified: attr(u.Attributes, "email_verified") === "true",
  };
}

// Thin wrapper over the AWS SDK so the handler can be tested without AWS. The SDK ships with the Node runtime
// and is imported on first use only.
export function createSdkCognito() {
  let loaded;
  const load = () => (loaded ??= import("@aws-sdk/client-cognito-identity-provider").then((sdk) => ({ sdk, client: new sdk.CognitoIdentityProviderClient({}) })));
  return {
    async listUsersByEmail(userPoolId, email) {
      const { sdk, client } = await load();
      const out = await client.send(
        new sdk.ListUsersCommand({ UserPoolId: userPoolId, Filter: `email = "${escapeFilterValue(email)}"`, Limit: 10 }),
      );
      return (out.Users ?? []).map(normalizeUser);
    },
    async linkGoogleUser(userPoolId, nativeUsername, googleSub) {
      const { sdk, client } = await load();
      await client.send(
        new sdk.AdminLinkProviderForUserCommand({
          UserPoolId: userPoolId,
          DestinationUser: { ProviderName: NATIVE_PROVIDER, ProviderAttributeValue: nativeUsername },
          SourceUser: { ProviderName: "Google", ProviderAttributeName: "Cognito_Subject", ProviderAttributeValue: googleSub },
        }),
      );
    },
    async deleteUser(userPoolId, username) {
      const { sdk, client } = await load();
      await client.send(new sdk.AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: username }));
    },
  };
}

export function createHandler({ cognito = createSdkCognito(), log = logLine } = {}) {
  // Users with this email, compared case-insensitively. The filter is exact-match, so ask for the address as sent
  // and in lower case, then keep only real matches.
  async function findByEmail(userPoolId, email) {
    const lower = email.toLowerCase();
    const asked = email === lower ? [email] : [email, lower];
    const found = new Map();
    for (const value of asked) {
      for (const u of await cognito.listUsersByEmail(userPoolId, value)) {
        if (u.email.toLowerCase() === lower) found.set(u.username, u);
      }
    }
    return [...found.values()];
  }

  const emailOf = (event) => {
    const email = event.request?.userAttributes?.email;
    if (typeof email !== "string" || email === "") throw new Error("MISSING_EMAIL");
    return email;
  };

  async function externalProvider(event) {
    const attrs = event.request?.userAttributes;
    const email = emailOf(event);
    if (attrs.email_verified !== "true") {
      log({ trigger: event.triggerSource, outcome: "refused_unverified_email" });
      throw new Error("EMAIL_NOT_VERIFIED");
    }
    const userName = event.userName ?? "";
    // The pool is case-insensitive, so Cognito may hand the federated user name over lower-cased ("google_<sub>").
    if (!userName.toLowerCase().startsWith(GOOGLE_PREFIX.toLowerCase()) || userName.length === GOOGLE_PREFIX.length) {
      log({ trigger: event.triggerSource, outcome: "refused_unknown_provider" });
      throw new Error("UNKNOWN_PROVIDER");
    }
    const googleSub = userName.slice(GOOGLE_PREFIX.length);

    const natives = (await findByEmail(event.userPoolId, email)).filter((u) => u.status !== EXTERNAL);
    const confirmed = natives.filter((u) => u.status === "CONFIRMED" && u.emailVerified);
    const unconfirmed = natives.filter((u) => u.status === "UNCONFIRMED");
    if (confirmed.length + unconfirmed.length !== natives.length || confirmed.length > 1 || (confirmed.length === 1 && unconfirmed.length > 0)) {
      log({ trigger: event.triggerSource, outcome: "refused_unexpected_state" });
      throw new Error("UNEXPECTED_ACCOUNT_STATE");
    }

    if (confirmed.length === 1) {
      await cognito.linkGoogleUser(event.userPoolId, confirmed[0].username, googleSub);
      log({ trigger: event.triggerSource, outcome: "linked" });
    } else {
      for (const u of unconfirmed) await cognito.deleteUser(event.userPoolId, u.username);
      log({ trigger: event.triggerSource, outcome: unconfirmed.length ? "deleted_unconfirmed_new_user" : "new_user" });
    }
    event.response.autoConfirmUser = true;
    event.response.autoVerifyEmail = true;
    return event;
  }

  async function nativeSignUp(event) {
    const email = emailOf(event);
    const users = await findByEmail(event.userPoolId, email);
    if (users.some((u) => u.status === EXTERNAL)) {
      log({ trigger: event.triggerSource, outcome: "refused_account_uses_google" });
      throw new Error("ACCOUNT_USES_GOOGLE");
    }
    log({ trigger: event.triggerSource, outcome: "allowed" });
    return event;
  }

  return async function handler(event) {
    switch (event?.triggerSource) {
      case "PreSignUp_ExternalProvider":
        return externalProvider(event);
      case "PreSignUp_SignUp":
        return nativeSignUp(event);
      default:
        log({ trigger: String(event?.triggerSource).slice(0, 40), outcome: "passthrough" });
        return event;
    }
  };
}

export const handler = createHandler();
