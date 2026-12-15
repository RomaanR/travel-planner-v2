// View-model helpers for the /account page and the navbar avatar. Kept free of "@/" imports and
// framework code so scripts/ tests can load it directly.

// Built from a string: the tsconfig has no explicit target, and a /u literal needs ES2015+.
const LETTER_OR_DIGIT = new RegExp("[\\p{L}\\p{N}]", "u");

/** Letter or digit shown in the square avatar: first letter/number of the address before the "@", "?" when there is none. */
export function initialFromEmail(email: string | null | undefined): string {
  const match = (email ?? "").split("@")[0].match(LETTER_OR_DIGIT);
  return match ? match[0].toUpperCase() : "?";
}

export function providerLabel(provider: string | null | undefined): string {
  if (provider === "google") return "Signed in with Google";
  if (provider === "password") return "Email and password";
  return "Signed in";
}

export function planLabel(isPremium: boolean): string {
  return isPremium ? "Premium" : "Free";
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** "3 of 5 generations remaining". Bonus credits can lift the balance above the allowance; then the "of" is dropped. */
export function creditsSummary(remaining: number, perPeriod: number): string {
  const left = Math.max(0, Math.floor(remaining));
  if (left === 0) return "No generations remaining";
  const noun = plural(left, "generation", "generations");
  return left <= perPeriod ? `${left} of ${perPeriod} ${noun} remaining` : `${left} ${noun} remaining`;
}

/** The allowance rule, in words. Free is a rolling window; premium resets with each paid billing period. */
export function planRuleText(isPremium: boolean, perPeriod: number, maxDays: number): string {
  const days = `Trips of up to ${maxDays} ${plural(maxDays, "day", "days")}.`;
  return isPremium
    ? `${perPeriod} generations with each paid billing period. ${days}`
    : `${perPeriod} free generations in any rolling 30 days. ${days}`;
}

export function journeyCountText(count: number): string {
  if (count <= 0) return "No saved journeys yet";
  return `${count} saved ${plural(count, "journey", "journeys")}`;
}
