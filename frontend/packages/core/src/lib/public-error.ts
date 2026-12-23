/**
 * Sanitises an error for a surface a customer can reach — an SSE `error`
 * frame, a persisted RCA `result`, the RCA route's JSON response — none of
 * which may carry a raw provider/database error verbatim: connection
 * strings, stack frames, and other internal detail can appear in
 * `Error.message`. Callers still log the original with `console.error` at
 * the point they catch it; this is only what gets shown.
 *
 * First line only (a multi-line message is usually a stack trace or a
 * provider dump past the first line), redacted the same way persisted tool
 * I/O is (see capture-policy.ts's boundedText), and capped well short of
 * a UI string.
 */
import { boundedText } from "./capture-policy.ts";

/** Bytes of UTF-8, marker included. */
const PUBLIC_ERROR_CAP = 200;

const LINE_TERMINATORS = /\r\n|[\n\r\u2028\u2029]/;

/** What a message with no text at all is shown and stored as. */
const PUBLIC_ERROR_FALLBACK = "unknown error";

export function publicErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // The first line with something on it: a message that opens with a newline
  // ("\nRetry failed: ...") still has its text, and one with nothing but
  // whitespace falls back to PUBLIC_ERROR_FALLBACK, so every surface that
  // shows or stores the result (live reply, saved row, returned result) gets
  // the same non-empty text.
  // Every line terminator counts (CRLF, a lone CR, U+2028, U+2029), and the
  // line kept is trimmed.
  const firstLine = (raw.split(LINE_TERMINATORS).find((line) => line.trim() !== "") ?? "").trim();
  // JSON-aware (a provider's JSON error body gets the key walk) and cut on a
  // code-point boundary, so an emoji at the cap does not become a lone
  // surrogate.
  return boundedText(firstLine, PUBLIC_ERROR_CAP) || PUBLIC_ERROR_FALLBACK;
}
