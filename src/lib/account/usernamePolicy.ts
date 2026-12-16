// Which usernames may be taken. Server only, so the word lists are not shipped to browsers. Names are
// compared on a "skeleton" (lower case, no underscores, look-alike digits read as letters), so "Adm1n" and
// "s_u_p_p_o_r_t" are caught. Edit the lists here; existing usernames are not re-checked.
import { USERNAME_RE } from "./profileRules.ts";

const LOOKALIKES: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t" };

const skeleton = (value: string, one = "i"): string =>
  value.toLowerCase().replace(/_/g, "").replace(/[013457]/g, (digit) => (digit === "1" ? one : LOOKALIKES[digit]));

const RESERVED = new Set(
  "admin root system support help security billing official moderator staff account api null undefined me team info contact"
    .split(" ")
    .map((word) => skeleton(word)),
);

/** Refused anywhere in the name: our own names and the few terms that are offensive inside any word. */
const BLOCKED_ANYWHERE = ["travalbee", "opsisx", "admin", "fuck", "nigger", "nigga", "faggot"];

/** Refused only as the whole name, so ordinary names that merely contain them stay usable. */
const BLOCKED_EXACT = new Set(
  "anal asshole bastard bitch chink cock cunt dick hitler kike nazi paki penis porn pussy rape rapist retard sex shit slut spic twat vagina wanker whore"
    .split(" ")
    .map((word) => skeleton(word)),
);

export function checkUsername(username: string): "format" | "not_allowed" | null {
  if (!USERNAME_RE.test(username)) return "format";
  // "1" passes for both "i" and "l".
  const refused = [skeleton(username), skeleton(username, "l")].some(
    (name) => RESERVED.has(name) || BLOCKED_EXACT.has(name) || BLOCKED_ANYWHERE.some((term) => name.includes(term)),
  );
  return refused ? "not_allowed" : null;
}

/** The value the database holds unique: usernames differ by more than letter case. */
export const usernameKey = (username: string): string => username.toLowerCase();
