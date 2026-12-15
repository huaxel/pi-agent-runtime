import { createHash } from "node:crypto";

/**
 * JSON text whose object keys are sorted, so two equal values always produce
 * the same string regardless of property insertion order.
 *
 * Adapters fingerprint a launch profile — command, arguments, selected
 * environment, client identity — to decide whether a warm worker was started
 * the way this turn would start it. `JSON.stringify` is insertion-ordered, so
 * the same settings read from a file and built in code can hash differently,
 * and the mismatch looks like a configuration change: the worker is replaced
 * and its prompt cache is lost. Sorting removes that whole class of mismatch.
 *
 * A key whose value is `undefined` is omitted, matching `JSON.stringify`;
 * `undefined` at the top level becomes `null`. Ordering is by UTF-16 code
 * unit, not by locale: `localeCompare` varies with the ICU build and the
 * process locale, which would make the digest machine-dependent.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
}

/** SHA-256 hex digest of the canonical form of `value`. */
export function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/**
 * Fingerprint of one block of text, without keeping the text.
 *
 * A conversation sync record stores hashes of a system prompt rather than the
 * prompt itself, so the record can be compared after a restart without
 * persisting what Pi told the agent. The length prefix makes the common
 * mismatch — a prompt that grew or shrank — visible without hashing both
 * sides, and fixes the digest width so a truncated record is detectable.
 *
 * The output format is stable: records written by an earlier version of an
 * adapter are compared literally, so changing it invalidates them (a stale
 * record degrades to a full prompt, never to a wrong delta).
 */
export function textFingerprint(text: string): string {
  return `s${text.length}-${createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
}
