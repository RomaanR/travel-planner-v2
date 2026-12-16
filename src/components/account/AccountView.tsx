import Link from "next/link";
import type { ReactNode } from "react";
import BackButton from "@/components/BackButton";
import { DeleteAccountAction, SessionActions } from "@/components/account/AccountActions";
import DetailsForm from "@/components/account/DetailsForm";
import PasswordForm from "@/components/account/PasswordForm";
import type { ProfileValues } from "@/lib/account/profileRules";
import {
  type BalanceStatus, balanceRows, initialFromEmail, journeyCountText, planLabel, providerLabel,
} from "@/components/account/accountModel";

/** The saved profile: null when there is none yet, unavailable when it could not be read. */
export type AccountDetails = { available: true; profile: ProfileValues | null } | { available: false };

export type AccountViewProps = {
  userId: string;
  email: string | null;
  provider: string | null;
  balances: BalanceStatus;
  journeyCount: number;
  details: AccountDetails;
  /** False for accounts made with Google: there is no password to change. */
  hasPassword: boolean;
};

const LINK =
  "micro-copy text-ink hover:text-burnt-orange transition-colors underline underline-offset-4 decoration-ink/20 " +
  "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ink";

/** One bordered row: kicker + title on the left, content on the right. Staggered fade-in-up (CSS, so it stays a server component). */
function Section({ index, kicker, title, tone = "ink", children }: {
  index: number;
  kicker: string;
  title: string;
  tone?: "ink" | "danger";
  children: ReactNode;
}) {
  const danger = tone === "danger";
  return (
    <section
      aria-labelledby={`account-${index}`}
      className={`grid grid-cols-1 md:grid-cols-[14rem_1fr] gap-4 md:gap-12 py-10 border-t motion-safe:animate-fade-in-up [animation-fill-mode:both] ${
        danger ? "border-burnt-orange/40" : "border-ink/10"
      }`}
      style={{ animationDelay: `${0.1 * index}s` }}
    >
      <div>
        <p className={`micro-copy mb-2 ${danger ? "text-burnt-orange" : "text-ink-light"}`}>{kicker}</p>
        <h2 id={`account-${index}`} className={`font-serif italic text-3xl leading-tight ${danger ? "text-burnt-orange" : "text-ink"}`}>
          {title}
        </h2>
      </div>
      <div>{children}</div>
    </section>
  );
}

export default function AccountView({ userId, email, provider, balances, journeyCount, details, hasPassword }: AccountViewProps) {
  const profile = details.available ? details.profile : null;
  let section = 0; // numbered as rendered: the password section is not always there

  return (
    <div className="max-w-4xl mx-auto px-6 md:px-8 pt-28 pb-20">
      <header className="mb-12 motion-safe:animate-fade-in-up [animation-fill-mode:both]">
        <BackButton href="/" label="HOME" />
        <p className="micro-copy text-ink-light mb-3">Account</p>
        <h1 className="font-serif italic text-5xl md:text-7xl text-ink leading-none">Your passport.</h1>
      </header>

      <Section index={++section} kicker="Identity" title="Signed in as">
        <div className="flex items-center gap-5">
          <div
            aria-hidden="true"
            className="w-14 h-14 flex-shrink-0 flex items-center justify-center bg-ink text-paper font-serif italic text-3xl rounded-none"
          >
            {initialFromEmail(email)}
          </div>
          <div className="min-w-0">
            {profile && (
              <>
                <p className="font-serif italic text-2xl text-ink leading-tight break-words">{profile.firstName} {profile.lastName}</p>
                <p className="font-sans text-sm text-ink-light mb-1 break-all">@{profile.username}</p>
              </>
            )}
            <p className="font-sans text-base text-ink break-all">{email ?? "Your account"}</p>
            <p className="micro-copy text-ink-light mt-1">{providerLabel(provider)}</p>
          </div>
        </div>
      </Section>

      <Section index={++section} kicker="Profile" title="Your details">
        {!details.available ? (
          <p className="font-sans text-sm text-ink-light leading-relaxed max-w-md">Details temporarily unavailable. Please try again shortly.</p>
        ) : profile ? (
          <DetailsForm profile={profile} />
        ) : (
          <>
            <p className="font-sans text-sm text-ink-light leading-relaxed mb-6 max-w-md">Add your name and a username to finish setting up your account.</p>
            <Link href="/welcome?returnTo=%2Faccount" className={LINK}>Complete your profile &rarr;</Link>
          </>
        )}
      </Section>

      <Section index={++section} kicker="Plan and trips" title={planLabel(balances.plan)}>
        <ul className="space-y-5 mb-4">
          {balanceRows(balances).map((row) => (
            <li key={row.label}>
              <p className="micro-copy text-ink-light mb-1">{row.label}</p>
              <p className="font-serif italic text-4xl text-ink leading-tight">{row.value}</p>
              <p className="font-sans text-sm text-ink-light leading-relaxed max-w-md">{row.note}</p>
            </li>
          ))}
        </ul>
        <p className="font-sans text-sm text-ink-light leading-relaxed mb-6 max-w-md">Trips of up to {balances.maxDays} days.</p>
        <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
          {balances.isPremium && <a href="/api/stripe/portal" className={LINK}>Manage billing &rarr;</a>}
          <Link href="/pricing" className={LINK}>See plans &rarr;</Link>
          <Link href="/dashboard" className={LINK}>Open dashboard &rarr;</Link>
        </div>
      </Section>

      <Section index={++section} kicker="Your journeys" title="Saved itineraries">
        <p className="font-serif italic text-4xl text-ink leading-tight mb-6">{journeyCountText(journeyCount)}</p>
        <Link href="/trips" className={LINK}>View my trips &rarr;</Link>
      </Section>

      {hasPassword && email && (
        <Section index={++section} kicker="Security" title="Password">
          <p className="font-sans text-sm text-ink-light leading-relaxed mb-6 max-w-md">Changing your password signs you out on your other devices.</p>
          <PasswordForm email={email} />
        </Section>
      )}

      <Section index={++section} kicker="Security and sessions" title="Sign out">
        <p className="font-sans text-sm text-ink-light leading-relaxed mb-6 max-w-md">
          Sign out of this browser, or end every session on every device if you used a shared or lost device.
        </p>
        <SessionActions />
      </Section>

      <Section index={++section} kicker="Danger zone" title="Delete account" tone="danger">
        <p className="font-sans text-sm text-ink-light leading-relaxed mb-6 max-w-md">
          This permanently deletes your account and your saved journeys. It cannot be undone. An active subscription is cancelled with it, and any unused Trip Pass trips are forfeited.
        </p>
        <DeleteAccountAction userId={userId} provider={provider} />
      </Section>
    </div>
  );
}
