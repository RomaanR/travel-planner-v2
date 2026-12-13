import { describeError, installJsonConsole } from "../preload/jsonConsole.cjs";

export { describeError, installJsonConsole };

// One-line JSON logs on stdout/stderr — the container's log driver ships them to CloudWatch Logs.
// Never pass request bodies, tokens, emails or other personal data in `context`.

type Level = "info" | "warn" | "error";
type Fields = Record<string, unknown>;

const LINE_SEPARATORS = new RegExp("[" + String.fromCharCode(0x2028, 0x2029) + "]", "g");

function write(level: Level, fields: Fields): void {
  const entry = { ...fields, level, ts: new Date().toISOString() };
  let line: string;
  try {
    // JSON.stringify leaves U+2028 / U+2029 raw, and the console patch treats them as line breaks.
    line = JSON.stringify(entry).replace(LINE_SEPARATORS, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  } catch {
    line = JSON.stringify({ level, msg: "log entry was not serialisable", ts: entry.ts });
  }
  (level === "error" ? console.error : console.log)(line);
}

/** Logs an error with its stack as a single JSON line. */
export function reportError(err: unknown, context: Fields = {}): void {
  write("error", { ...context, ...describeError(err) });
}

/** Logs a named event (analytics, billing alerts, failed side effects) as a single JSON line. */
export function logEvent(name: string, fields: Fields = {}, level: Level = "info"): void {
  write(level, { ...fields, msg: name, name });
}
