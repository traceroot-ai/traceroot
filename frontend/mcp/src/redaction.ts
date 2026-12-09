/**
 * Credential redaction for tool results.
 *
 * Trace content is whatever an application recorded: span attributes and
 * metadata routinely carry request headers, client configuration and provider
 * URLs, and with them API keys. A model reading a trace has no use for a
 * credential, and once a key is in its context it can end up anywhere, so every
 * result is passed through the shared capture policy's rule
 * (`@traceroot/core/capture-policy`) before it is returned, whatever `fields`
 * asked for. Each object that lost a value gets `_redactedKeys` listing the
 * keys, so the model knows something was there and why it cannot see it.
 */
import { REDACTED, redactValue, type RedactionTally } from "@traceroot/core/capture-policy";

export { REDACTED };

/** Where an object lists the keys whose values were redacted. */
export const REDACTED_KEYS_FIELD = "_redactedKeys";

/** Redact `value`, counting into `tally`. Returns a new value, or `value` when nothing changed. */
export function redactCredentials(
  value: unknown,
  tally: RedactionTally = { redactions: 0 },
): unknown {
  return redactValue(value, { tally, redactedKeysField: REDACTED_KEYS_FIELD });
}
