"use client";

import { useEffect, useRef, useState } from "react";
import type { InputHTMLAttributes, ReactNode } from "react";
import { Check, ChevronDown } from "lucide-react";
import { COUNTRIES } from "@/lib/account/countries";
import { USERNAME_RE } from "@/lib/account/profileRules";
import type { FieldName } from "@/lib/account/profileRules";
import { afterPress, watchPresses } from "./afterPress";
import { draftErrors, usernameProblem } from "./profileForm";
import type { ProfileDraft } from "./profileForm";

export const INPUT_CLS =
  "w-full rounded-none bg-transparent border border-ink/20 px-4 py-3 min-h-[44px] font-sans text-base text-ink placeholder:text-ink-light/60 focus:outline-none focus:border-ink disabled:opacity-60 aria-[invalid=true]:border-burnt-orange";

/** Focus a field by its `${prefix}-${name}` id, after React has drawn (and re-enabled) the form. */
export function focusField(prefix: string, name: string): void {
  requestAnimationFrame(() => document.getElementById(`${prefix}-${name}`)?.focus());
}

const describedBy = (...ids: (string | false | undefined)[]) => ids.filter(Boolean).join(" ") || undefined;

function Label({ htmlFor, optional, children }: { htmlFor: string; optional?: boolean; children: ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="micro-copy text-ink-light block mb-2">
      {children}
      {optional && <span className="normal-case tracking-normal font-normal"> (optional)</span>}
    </label>
  );
}

function FieldError({ id, message }: { id: string; message?: string }) {
  if (!message) return null;
  return <p id={`${id}-error`} className="font-sans text-xs text-burnt-orange leading-relaxed mt-1.5">{message}</p>;
}

type TextFieldProps = InputHTMLAttributes<HTMLInputElement> & { id: string; label: string; optional?: boolean; error?: string };

export function TextField({ id, label, optional, error, className = "", "aria-describedby": hint, ...rest }: TextFieldProps) {
  return (
    <div className="mb-5">
      <Label htmlFor={id} optional={optional}>{label}</Label>
      <input
        id={id}
        {...rest}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(hint, error && `${id}-error`)}
        className={`${INPUT_CLS} ${className}`}
      />
      <FieldError id={id} message={error} />
    </div>
  );
}

function CheckboxField({ id, checked, disabled, error, required, onChange, children }: {
  id: string; checked: boolean; disabled?: boolean; error?: string; required?: boolean;
  onChange: (checked: boolean) => void; children: ReactNode;
}) {
  return (
    <div className="mb-3">
      <label htmlFor={id} className="flex items-center gap-3 min-h-[44px] cursor-pointer">
        <span className="relative flex-shrink-0 w-5 h-5">
          <input
            id={id}
            type="checkbox"
            checked={checked}
            disabled={disabled}
            required={required}
            onChange={(e) => onChange(e.target.checked)}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy(error && `${id}-error`)}
            className="peer appearance-none w-5 h-5 rounded-none border border-ink/40 checked:bg-ink checked:border-ink aria-[invalid=true]:border-burnt-orange focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink disabled:opacity-60"
          />
          <Check size={14} strokeWidth={2.5} aria-hidden="true" className="pointer-events-none absolute inset-0 m-auto text-paper opacity-0 peer-checked:opacity-100" />
        </span>
        <span className="font-sans text-sm text-ink-light leading-relaxed">{children}</span>
      </label>
      <FieldError id={id} message={error} />
    </div>
  );
}

// ── Form state ────────────────────────────────────────────────────────────────

type Errors = Partial<Record<string, string>>;

export function useProfileForm({ initial, create, ownUsername }: {
  initial: () => ProfileDraft;
  /** Creating a profile (terms required) or editing one. */
  create: boolean;
  /** The saved username, which needs no availability check. */
  ownUsername?: string;
}) {
  const [values, setValues] = useState(initial);
  const [errors, setErrors] = useState<Errors>({});
  const [usernameStatus, setUsernameStatus] = useState("");
  const latestUsername = useRef(values.username);

  useEffect(() => watchPresses(document), []);

  function set<K extends keyof ProfileDraft>(name: K, value: ProfileDraft[K]) {
    setValues((previous) => ({ ...previous, [name]: value }));
    setErrors((previous) => ({ ...previous, [name]: undefined }));
    if (name === "username") {
      latestUsername.current = value as string;
      setUsernameStatus("");
    }
  }

  function reset(next: ProfileDraft) {
    latestUsername.current = next.username;
    setValues(next);
    setErrors({});
    setUsernameStatus("");
  }

  /** The problem with a new, well-formed username, if the server reports one. */
  async function checkUsername(username: string): Promise<string | undefined> {
    const name = username.trim();
    if (!USERNAME_RE.test(name) || name.toLowerCase() === ownUsername?.toLowerCase()) return undefined;
    setUsernameStatus("Checking availability…");
    const problem = await usernameProblem(name);
    if (latestUsername.current !== username) return undefined; // typed on since
    afterPress(() => {
      if (latestUsername.current !== username) return;
      setUsernameStatus(problem === null ? "That username is available." : "");
      if (problem) setErrors((previous) => ({ ...previous, username: problem }));
    });
    return problem ?? undefined;
  }

  /** On leaving a field. An empty one waits for submit, so an error never shifts the link being clicked. */
  function blur(name: FieldName) {
    if (values[name as keyof ProfileDraft] === "") return;
    afterPress(() => {
      const error = draftErrors(values, create)[name];
      if (error) setErrors((previous) => ({ ...previous, [name]: error }));
      else if (name === "username") void checkUsername(values.username);
    });
  }

  /** On submit. An availability check that cannot be made does not block: the server decides. */
  async function validate(): Promise<Errors> {
    const found: Errors = draftErrors(values, create);
    if (!found.username) {
      const problem = await checkUsername(values.username);
      if (problem) found.username = problem;
    }
    setErrors(found);
    return found;
  }

  return { values, errors, usernameStatus, set, setErrors, reset, blur, validate };
}

export type ProfileForm = ReturnType<typeof useProfileForm>;

// ── Fields ────────────────────────────────────────────────────────────────────

type FieldsProps = { form: ProfileForm; prefix: string; disabled?: boolean };

export function NameFields({ form, prefix, disabled, autoFocusFirst }: FieldsProps & { autoFocusFirst?: boolean }) {
  const { values, errors, set, blur } = form;
  const name = (field: "firstName" | "lastName" | "username", autoComplete: string) => ({
    id: `${prefix}-${field}`,
    name: field,
    autoComplete,
    required: true,
    disabled,
    value: values[field],
    error: errors[field],
    onChange: (e: { target: { value: string } }) => set(field, e.target.value),
    onBlur: () => blur(field),
  });
  const statusId = `${prefix}-username-status`;
  return (
    <>
      <div className="grid grid-cols-2 gap-3 items-start">
        <TextField label="First name" data-autofocus={autoFocusFirst || undefined} {...name("firstName", "given-name")} />
        <TextField label="Last name" {...name("lastName", "family-name")} />
      </div>
      <TextField label="Username" autoCapitalize="none" spellCheck={false} maxLength={20} aria-describedby={statusId} {...name("username", "nickname")} />
      <p id={statusId} aria-live="polite" className="font-sans text-xs text-emerald-accent -mt-3 mb-4 empty:m-0">{form.usernameStatus}</p>
    </>
  );
}

export function ContactFields({ form, prefix, disabled }: FieldsProps) {
  const { values, errors, set, blur } = form;
  const countryId = `${prefix}-country`;
  return (
    <>
      <TextField
        id={`${prefix}-phone`} label="Mobile number" optional type="tel" name="phone" autoComplete="tel" inputMode="tel"
        placeholder="+44 7700 900123" disabled={disabled} value={values.phone} error={errors.phone}
        onChange={(e) => set("phone", e.target.value)} onBlur={() => blur("phone")}
      />
      <div className="mb-5">
        <Label htmlFor={countryId} optional>Country</Label>
        <div className="relative">
          <select
            id={countryId} name="country" autoComplete="country" disabled={disabled} value={values.country}
            onChange={(e) => set("country", e.target.value)}
            aria-invalid={errors.country ? true : undefined}
            aria-describedby={describedBy(errors.country && `${countryId}-error`)}
            className={`${INPUT_CLS} appearance-none pr-10`}
          >
            <option value="">Select a country</option>
            {COUNTRIES.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
          </select>
          <ChevronDown size={14} aria-hidden="true" className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-ink-light" />
        </div>
        <FieldError id={countryId} message={errors.country} />
      </div>
    </>
  );
}

export function MarketingField({ form, prefix, disabled }: FieldsProps) {
  // Changing this wording means a new MARKETING_CONSENT_VERSION (src/lib/legal.ts).
  return (
    <CheckboxField id={`${prefix}-marketingOptIn`} checked={form.values.marketingOptIn} disabled={disabled} error={form.errors.marketingOptIn} onChange={(v) => form.set("marketingOptIn", v)}>
      Email me travel ideas and offers from TravalBee. I can withdraw this at any time on my account page.
    </CheckboxField>
  );
}

export function TermsField({ form, prefix, disabled }: FieldsProps) {
  const link = "underline underline-offset-2 hover:text-burnt-orange";
  return (
    <CheckboxField id={`${prefix}-acceptTerms`} required checked={form.values.acceptTerms} disabled={disabled} error={form.errors.acceptTerms} onChange={(v) => form.set("acceptTerms", v)}>
      I accept the <a href="/terms" target="_blank" rel="noopener noreferrer" className={link}>Terms</a> and{" "}
      <a href="/privacy" target="_blank" rel="noopener noreferrer" className={link}>Privacy Policy</a>.
    </CheckboxField>
  );
}
