// The process-wide email lookup for the admin Users page (it owns the 5-minute cache). Server only.
import "server-only";
import { logEvent } from "@/lib/log";
import { createEmailLookup } from "./userEmails.ts";

export const lookupUserEmails = createEmailLookup({
  // Event names and counts only: never an email or an id.
  log: (name, fields) => logEvent(name, fields, "warn"),
});
