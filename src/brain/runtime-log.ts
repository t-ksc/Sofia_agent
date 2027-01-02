import { redactSecrets } from "../security/guard.js";

/** Structured process logs so Railway captures job and tool failures. */
export function logSofia(event: string, fields: Record<string, unknown> = {}): void {
  const safe = redactSecrets(fields) as Record<string, unknown>;
  // Always write to stderr so worker stdout remains machine-readable JSON.
  console.error("[Sofia] " + event + " " + JSON.stringify(safe));
}
