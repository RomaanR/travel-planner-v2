// Profile field rules, shared by the forms (before sending) and the server (which decides). Pure: no
// framework code and no "@/" imports, so scripts/ tests can load it directly. Messages are fixed sentences
// and never echo what was typed.
import { isCountryCode } from "./countries.ts";

export const NAME_MAX = 50;
/** 3 to 20 ASCII characters: starts with a letter, then letters, digits or "_"; no "__" and no trailing "_". */
export const USERNAME_RE = /^[A-Za-z](?!.*__)[A-Za-z0-9_]{1,18}[A-Za-z0-9]$/;

// Built from strings: the tsconfig has no explicit target, and a /u literal needs ES2015+.
const NAME_RE = new RegExp("^\\p{L}[\\p{L}\\p{M} '’.\\-]*$", "u");
const PHONE_RE = /^\+[1-9]\d{6,14}$/;

export const FIELD_MESSAGES = {
  firstName: "Enter your first name: up to 50 letters, spaces, hyphens, apostrophes or full stops.",
  lastName: "Enter your last name: up to 50 letters, spaces, hyphens, apostrophes or full stops.",
  usernameFormat: "Use 3 to 20 letters, numbers or underscores, starting with a letter.",
  usernameTaken: "That username is taken. Please choose another.",
  usernameNotAllowed: "That username is not available. Please choose another.",
  phone: "Enter the number with its country code, for example +44 7700 900123.",
  country: "Choose a country from the list.",
  marketingOptIn: "Choose whether you would like our emails.",
  acceptTerms: "Please accept the Terms and Privacy Policy to continue.",
  newPasswordRule: "Use 10 to 128 characters, with upper case, lower case and a number.",
  newPasswordSame: "Choose a password that differs from your current one.",
} as const;

export type ProfileValues = {
  firstName: string;
  lastName: string;
  username: string;
  phone: string | null;
  country: string | null;
  marketingOptIn: boolean;
};

export type FieldName = keyof ProfileValues | "acceptTerms";
export type FieldErrors = Partial<Record<FieldName, string>>;

export const normalizeName = (value: string): string => value.normalize("NFC").replace(/\s+/g, " ").trim();

function validName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = normalizeName(value);
  return Array.from(name).length <= NAME_MAX && NAME_RE.test(name) ? name : null;
}

/** "" when left empty, null when it is not a usable number. Spaces, dashes and brackets are dropped. */
function validPhone(value: unknown): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;
  const phone = value.replace(/[\s\-()]/g, "");
  return phone === "" || PHONE_RE.test(phone) ? phone : null;
}

function validCountry(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return "";
  return typeof value === "string" && isCountryCode(value) ? value : null;
}

/**
 * Checks and normalises a profile. `create` additionally requires the terms to be accepted and lets the
 * marketing choice be left out (no); an update must say it, so a missing field can never change a consent.
 * The username is checked for format only: reserved and offensive names are the server's decision
 * (usernamePolicy.ts). `values` is complete only when `errors` is empty.
 */
export function validateProfile(
  input: Record<string, unknown>,
  { create }: { create: boolean },
): { values: ProfileValues; errors: FieldErrors } {
  const errors: FieldErrors = {};
  const firstName = validName(input.firstName);
  const lastName = validName(input.lastName);
  const username = typeof input.username === "string" ? input.username.trim() : "";
  const phone = validPhone(input.phone);
  const country = validCountry(input.country);
  const marketing = input.marketingOptIn ?? (create ? false : undefined);

  if (firstName === null) errors.firstName = FIELD_MESSAGES.firstName;
  if (lastName === null) errors.lastName = FIELD_MESSAGES.lastName;
  if (!USERNAME_RE.test(username)) errors.username = FIELD_MESSAGES.usernameFormat;
  if (phone === null) errors.phone = FIELD_MESSAGES.phone;
  if (country === null) errors.country = FIELD_MESSAGES.country;
  if (typeof marketing !== "boolean") errors.marketingOptIn = FIELD_MESSAGES.marketingOptIn;
  if (create && input.acceptTerms !== true) errors.acceptTerms = FIELD_MESSAGES.acceptTerms;

  return {
    errors,
    values: {
      firstName: firstName ?? "",
      lastName: lastName ?? "",
      username,
      phone: phone || null,
      country: country || null,
      marketingOptIn: marketing === true,
    },
  };
}

/** First and last name from an identity provider's full name; a part that would not validate is left empty. */
export function namePrefill(fullName: string | null | undefined): { firstName: string; lastName: string } {
  const [first = "", ...rest] = normalizeName(fullName ?? "").split(" ");
  return { firstName: validName(first) ?? "", lastName: validName(rest.join(" ")) ?? "" };
}
