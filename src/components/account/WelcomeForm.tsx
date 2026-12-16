"use client";

import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { authFetch } from "@/components/auth/authFlow";
import { useSignOut } from "@/lib/auth-client";
import { ContactFields, MarketingField, NameFields, TermsField, focusField, useProfileForm } from "./ProfileFields";
import { PROFILE_FIELD_ORDER, emptyDraft, firstInvalid, serverFieldErrors } from "./profileForm";
import { markProfileComplete } from "./gateRules";
import { clearSignupDraft, peekSignupDraft } from "./signupDraft";

const LINK = "micro-copy text-ink-light hover:text-burnt-orange transition-colors underline underline-offset-4 min-h-[44px] inline-flex items-center";

type Props = {
  userId: string;
  email: string;
  returnTo: string;
  prefill: { firstName: string; lastName: string };
};

export default function WelcomeForm({ userId, email, returnTo, prefill }: Props) {
  const router = useRouter();
  const signOut = useSignOut();
  const form = useProfileForm({ initial: () => emptyDraft(prefill), create: true });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { reset } = form;

  // Details typed at sign-up that could not be saved then. After mount: the server cannot know them.
  useEffect(() => {
    const draft = peekSignupDraft(email);
    if (draft) reset(draft.values);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per account: reset is a new function every render
  }, [email]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    let invalid = firstInvalid(await form.validate(), PROFILE_FIELD_ORDER);
    if (!invalid) {
      const res = await authFetch("/api/account/profile", form.values);
      if (res.ok) {
        markProfileComplete(userId); // before navigating, or the gate could send the user back
        clearSignupDraft();
        toast.success("Profile Complete");
        router.replace(returnTo);
        router.refresh();
        return;
      }
      const fields = serverFieldErrors(res);
      form.setErrors(fields);
      invalid = firstInvalid(fields, PROFILE_FIELD_ORDER);
      if (!invalid) setError(res.message);
    }
    setBusy(false);
    if (invalid) focusField("welcome", invalid);
  }

  async function onSignOut() {
    clearSignupDraft();
    if (await signOut()) router.replace("/");
  }

  return (
    <motion.div
      initial={{ opacity: 0, y: 24 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.6, ease: "easeOut" }}
      className="max-w-md mx-auto px-6 pt-28 pb-20"
    >
      <p className="micro-copy text-ink-light mb-3">Welcome</p>
      <h1 className="font-serif italic text-5xl md:text-6xl text-ink leading-none mb-4">Complete your profile.</h1>
      <p className="font-sans text-sm text-ink-light leading-relaxed mb-8">A few details, asked once. You can change them later on your account page.</p>

      <form onSubmit={onSubmit} noValidate>
        <NameFields form={form} prefix="welcome" disabled={busy} />
        <ContactFields form={form} prefix="welcome" disabled={busy} />
        <MarketingField form={form} prefix="welcome" disabled={busy} />
        <TermsField form={form} prefix="welcome" disabled={busy} />

        {error && (
          <p role="alert" className="font-sans text-sm text-burnt-orange border border-burnt-orange/30 px-4 py-3 my-4">{error}</p>
        )}

        <button type="submit" disabled={busy} className="w-full mt-3 micro-copy bg-ink text-paper px-6 py-4 hover:bg-burnt-orange transition-colors duration-300 flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed">
          {busy && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
          {busy ? "Saving…" : "Save and Continue"}
        </button>
      </form>

      <div className="flex flex-wrap items-center justify-between gap-3 mt-8 pt-4 border-t border-ink/10">
        <button type="button" onClick={onSignOut} disabled={busy} className={LINK}>Sign out</button>
        <Link href="/account" className={LINK}>Delete my account</Link>
      </div>
    </motion.div>
  );
}
