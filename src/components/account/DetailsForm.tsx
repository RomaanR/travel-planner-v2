"use client";

import { useState } from "react";
import type { FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { authFetch } from "@/components/auth/authFlow";
import type { ProfileValues } from "@/lib/account/profileRules";
import { ContactFields, MarketingField, NameFields, focusField, useProfileForm } from "./ProfileFields";
import { PROFILE_FIELD_ORDER, draftFromProfile, firstInvalid, serverFieldErrors } from "./profileForm";

/** "Your details" on /account: edit and save. The email address is shown above and cannot be changed here. */
export default function DetailsForm({ profile }: { profile: ProfileValues }) {
  const router = useRouter();
  const [savedUsername, setSavedUsername] = useState(profile.username);
  const form = useProfileForm({ initial: () => draftFromProfile(profile), create: false, ownUsername: savedUsername });
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    let invalid = firstInvalid(await form.validate(), PROFILE_FIELD_ORDER);
    if (!invalid) {
      const res = await authFetch("/api/account/profile", form.values, undefined, "PUT");
      if (res.ok) {
        const next = res.profile as ProfileValues;
        setSavedUsername(next.username);
        form.reset(draftFromProfile(next));
        toast.success("Details Saved");
        router.refresh(); // the name above comes from the server
      } else {
        const fields = serverFieldErrors(res);
        form.setErrors(fields);
        invalid = firstInvalid(fields, PROFILE_FIELD_ORDER);
        if (!invalid) toast.error("Save Failed", { description: res.message });
      }
    }
    setBusy(false);
    if (invalid) focusField("details", invalid);
  }

  return (
    <form onSubmit={onSubmit} noValidate className="max-w-md">
      <NameFields form={form} prefix="details" disabled={busy} />
      <ContactFields form={form} prefix="details" disabled={busy} />
      <MarketingField form={form} prefix="details" disabled={busy} />
      <button type="submit" disabled={busy} className="mt-3 inline-flex items-center justify-center gap-2 micro-copy bg-ink text-paper px-6 py-3 min-h-[44px] hover:bg-burnt-orange transition-colors duration-300 disabled:opacity-50 disabled:cursor-not-allowed">
        {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
        Save details
      </button>
    </form>
  );
}
