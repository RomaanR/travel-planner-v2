import { logEvent } from "@/lib/log";
import { createSectionRunner } from "./model.ts";

/** Sections loading at once, and so the most pooled database connections one admin page takes. */
const CONCURRENCY = 3;

export function adminSections() {
  return createSectionRunner(CONCURRENCY, (section, error) => {
    // Name and code only: database error messages can quote row values.
    const { name, code } = (error ?? {}) as { name?: string; code?: string };
    logEvent("admin_section_failed", { section, errorName: name ?? "unknown", code }, "error");
  });
}
