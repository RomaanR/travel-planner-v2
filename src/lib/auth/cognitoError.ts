// Maps Cognito `__type` values to a small typed error. The message is a fixed, user-safe sentence:
// it never echoes Cognito's own message, the request body, or anything that could hold a password,
// code or token, and it never says whether an account exists. Brand rule: no "AI" in any copy.

export type CognitoErrorCode =
  | "INVALID_CREDENTIALS"
  | "USER_NOT_CONFIRMED"
  | "USER_EXISTS"
  | "INVALID_PASSWORD"
  | "CODE_MISMATCH"
  | "CODE_EXPIRED"
  | "RATE_LIMITED"
  | "ACCOUNT_USES_GOOGLE"
  | "DELIVERY_FAILED"
  | "INVALID_REQUEST"
  | "UNAVAILABLE"
  | "OAUTH_FAILED"
  | "OAUTH_LINK_RETRY"
  | "UNKNOWN";

const MESSAGES: Record<CognitoErrorCode, string> = {
  INVALID_CREDENTIALS: "Incorrect email or password.",
  USER_NOT_CONFIRMED: "Please verify your email to continue.",
  USER_EXISTS: "An account with this email already exists.",
  INVALID_PASSWORD: "Use at least 10 characters, with upper case, lower case and a number.",
  CODE_MISMATCH: "That code is not correct.",
  CODE_EXPIRED: "That code has expired. Request a new one.",
  RATE_LIMITED: "Too many attempts. Please try again later.",
  ACCOUNT_USES_GOOGLE: "This email uses Google sign-in.",
  DELIVERY_FAILED: "We could not send the email. Please try again later.",
  INVALID_REQUEST: "That request could not be completed.",
  UNAVAILABLE: "Sign-in is temporarily unavailable. Please try again shortly.",
  OAUTH_FAILED: "Google sign-in could not be completed. Please try again.",
  OAUTH_LINK_RETRY: "Google sign-in could not be completed. Please try again.",
  UNKNOWN: "Something went wrong. Please try again.",
};

// UserNotFound and NotAuthorized are deliberately the same code: with PreventUserExistenceErrors
// Cognito merges them, and so must we.
const BY_TYPE: Record<string, CognitoErrorCode> = {
  NotAuthorizedException: "INVALID_CREDENTIALS",
  UserNotFoundException: "INVALID_CREDENTIALS",
  PasswordResetRequiredException: "INVALID_CREDENTIALS",
  UserNotConfirmedException: "USER_NOT_CONFIRMED",
  UsernameExistsException: "USER_EXISTS",
  InvalidPasswordException: "INVALID_PASSWORD",
  CodeMismatchException: "CODE_MISMATCH",
  ExpiredCodeException: "CODE_EXPIRED",
  TooManyRequestsException: "RATE_LIMITED",
  LimitExceededException: "RATE_LIMITED",
  TooManyFailedAttemptsException: "RATE_LIMITED",
  CodeDeliveryFailureException: "DELIVERY_FAILED",
  InvalidParameterException: "INVALID_REQUEST",
  InvalidLambdaResponseException: "UNAVAILABLE",
  UnexpectedLambdaException: "UNAVAILABLE",
  InternalErrorException: "UNAVAILABLE",
  ServiceUnavailableException: "UNAVAILABLE",
};

export class CognitoError extends Error {
  code: CognitoErrorCode;
  /** Cognito's exception name (not its message), for logs. Safe to log. */
  cognitoType?: string;
  httpStatus?: number;
  constructor(code: CognitoErrorCode, init: { cognitoType?: string; httpStatus?: number } = {}) {
    super(MESSAGES[code]);
    this.name = "CognitoError";
    this.code = code;
    this.cognitoType = init.cognitoType;
    this.httpStatus = init.httpStatus;
  }
}

/** Builds the error for a failed Cognito JSON API response. `body` is the parsed JSON, if any. */
export function mapCognitoError(httpStatus: number, body: unknown): CognitoError {
  const record = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  const rawType = typeof record.__type === "string" ? record.__type : typeof record.code === "string" ? record.code : "";
  const cognitoType = rawType.split("#").pop()?.slice(0, 80) || undefined;
  // The pre sign-up Lambda reports "this email already belongs to a Google profile" through the
  // exception message; that is the only message text we look at, and it is not copied anywhere.
  const message = typeof record.message === "string" ? record.message : typeof record.Message === "string" ? record.Message : "";
  if (cognitoType === "UserLambdaValidationException" && message.includes("ACCOUNT_USES_GOOGLE")) {
    return new CognitoError("ACCOUNT_USES_GOOGLE", { cognitoType, httpStatus });
  }
  const code = (cognitoType && BY_TYPE[cognitoType]) || (httpStatus >= 500 ? "UNAVAILABLE" : "UNKNOWN");
  return new CognitoError(code, { cognitoType, httpStatus });
}
