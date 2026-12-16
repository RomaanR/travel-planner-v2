"use client";

import { useState } from "react";
import type { FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { authFetch, checkPassword } from "@/components/auth/authFlow";
import { FIELD_MESSAGES } from "@/lib/account/profileRules";
import { useAuth } from "@/lib/auth-client";
import { TextField, focusField } from "./ProfileFields";
import { firstInvalid, passwordNotice, serverFieldErrors } from "./profileForm";

const ORDER = ["currentPassword", "newPassword", "confirmPassword"] as const;
const EMPTY = { currentPassword: "", newPassword: "", confirmPassword: "" };

export default function PasswordForm({ email }: { email: string }) {
  const router = useRouter();
  const { refresh } = useAuth();
  const [values, setValues] = useState(EMPTY);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const field = (name: (typeof ORDER)[number]) => ({
    id: `password-${name}`,
    name,
    type: "password",
    required: true,
    disabled: busy,
    value: values[name],
    error: errors[name],
    onChange: (e: { target: { value: string } }) => {
      setValues((previous) => ({ ...previous, [name]: e.target.value }));
      setErrors((previous) => ({ ...previous, [name]: undefined }));
      setError(null);
    },
  });

  function check(): Partial<Record<string, string>> {
    const { currentPassword, newPassword, confirmPassword } = values;
    const found: Partial<Record<string, string>> = {};
    if (!currentPassword) found.currentPassword = "Enter your current password.";
    if (!checkPassword(newPassword).valid || newPassword.length > 128) found.newPassword = FIELD_MESSAGES.newPasswordRule;
    else if (newPassword === currentPassword) found.newPassword = FIELD_MESSAGES.newPasswordSame;
    if (confirmPassword !== newPassword) found.confirmPassword = "The passwords do not match.";
    return found;
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    const found = check();
    setErrors(found);
    const invalid = firstInvalid(found, ORDER);
    if (invalid) return focusField("password", invalid);

    setBusy(true);
    setError(null);
    const res = await authFetch("/api/account/password", { currentPassword: values.currentPassword, newPassword: values.newPassword });
    setBusy(false);
    if (res.ok) {
      setValues(EMPTY);
      const notice = passwordNotice(res);
      // A warning carries instructions, so it stays long enough to be read.
      toast[notice.warning ? "warning" : "success"](notice.title, { description: notice.description, duration: notice.warning ? 20_000 : undefined });
      if (res.signedOut === true) {
        await refresh();
        router.refresh();
      }
      return;
    }
    const fields = res.code === "INVALID_CREDENTIALS" ? { currentPassword: "Incorrect password." }
      : res.code === "INVALID_PASSWORD" ? { newPassword: FIELD_MESSAGES.newPasswordRule }
      : serverFieldErrors(res);
    setErrors(fields);
    const first = firstInvalid(fields, ORDER);
    if (first) focusField("password", first);
    else setError(res.message);
  }

  return (
    <form onSubmit={onSubmit} noValidate className="max-w-md">
      {/* Lets password managers file the new password under the right account. */}
      <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
      <TextField label="Current password" autoComplete="current-password" {...field("currentPassword")} />
      <TextField label="New password" autoComplete="new-password" aria-describedby="password-rule" {...field("newPassword")} />
      <p id="password-rule" className="font-sans text-xs text-ink-light -mt-3 mb-5">10 characters or more, with upper case, lower case and a number.</p>
      <TextField label="Confirm new password" autoComplete="new-password" {...field("confirmPassword")} />
      {error && (
        <p role="alert" className="font-sans text-sm text-burnt-orange border border-burnt-orange/30 px-4 py-3 mb-5">{error}</p>
      )}
      <button type="submit" disabled={busy} className="inline-flex items-center justify-center gap-2 micro-copy bg-ink text-paper px-6 py-3 min-h-[44px] hover:bg-burnt-orange transition-colors duration-300 disabled:opacity-50 disabled:cursor-not-allowed">
        {busy && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
        Change password
      </button>
    </form>
  );
}
