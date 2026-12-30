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
 * I/O is (see capture-policy.ts's boundedText) plus the credential names
 * those patterns miss, and capped well short of a UI string.
 */
import { boundedText, REDACTED } from "./capture-policy.ts";

/** Bytes of UTF-8, marker included. */
const PUBLIC_ERROR_CAP = 200;

/** CR, LF, U+2028, U+2029; a CRLF starts with CR. */
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/;

/** What a message with no text at all is shown and stored as. */
const PUBLIC_ERROR_FALLBACK = "unknown error";

// Not after `page`, in any case, so a paging token (`nextPageToken`) stays as
// CREDENTIAL_KEY leaves it.
const NOT_PAGE = String.raw`(?<![Pp]age|PAGE)`;

// A credential name whose last word nothing sets off. boundedText's text
// patterns need `_`, `-` or `.` before it (`api_key`, `x-api-key`), and its
// key walk needs the whole line to be one JSON document. Here the word may
// follow any letter or digit, in lower case, in capitals or capitalised
// (`accesstoken`, `APItoken`, `dbPASSWORD`, `apiToken`, `ClientSecret`).
// `Key` may too (`apiKey`, `APIKey`), and `KEY` after a lowercase letter
// (`apiKEY`). A glued `key` or `KEY` counts only after a word that makes it a
// credential (`apikey`, `Secretkey`, `APIkey`, `APIKEY`), so `monkey` and
// `HOTKEY` stay.
const GLUED_CREDENTIAL_NAME = [
  String.raw`[A-Za-z0-9]${NOT_PAGE}(?:[Tt]oken|TOKEN|[Ss]ecret|SECRET|[Pp]ass[Ww](?:or)?d|PASSW(?:OR)?D|[Cc]redentials?|CREDENTIALS?)`,
  String.raw`[A-Za-z0-9]${NOT_PAGE}Key`,
  String.raw`[a-z0-9]${NOT_PAGE}KEY`,
  String.raw`(?:[Aa]pi|API|[Aa]ccess|ACCESS|[Pp]rivate|PRIVATE|[Ss]ecret|SECRET|[Ss]igning|SIGNING|[Ee]ncryption|ENCRYPTION)(?:key|KEY)`,
].join("|");

// The value after `name:` or `name=`, with the scheme word in front of it if
// there is one (`Bearer …`, `Token …`). A quoted value runs to its closing
// quote, or to the end of the text when a cap cut it off. A bare one ends at
// a space, a quote, a JSON delimiter or an `&` that starts the next query
// parameter, and takes an earlier marker (`sk-[REDACTED]`) with it.
const VALUE = String.raw`(?:[A-Za-z][\w-]*\s+)?(?:"(?:[^"\\]|\\.)*(?:"|\\?$)|'(?:[^'\\]|\\.)*(?:'|\\?$)|(?:[^\s"',{}[\]&]|\[REDACTED\]|&(?![\w.-]+=))+)`;

// JSON (`"apiToken": "…"`), YAML (`apiToken: …`), an assignment
// (`apiToken='…'`) or a query parameter (`?apiToken=…`).
const GLUED_CREDENTIAL = new RegExp(
  String.raw`\b(\w*(?:${GLUED_CREDENTIAL_NAME}))(["']?)(\s*[:=]\s*)(${VALUE})`,
  "g",
);

// An `Authorization` header's value, also after a `_` (`HTTP_AUTHORIZATION=`)
// and as the first string of a header array (`"authorization": ["…"]`). The
// patterns know only a Bearer or a Basic one, and leave
// `Authorization: <key>` and `Token <key>` as they are.
const AUTHORIZATION = new RegExp(
  String.raw`(?<![A-Za-z0-9])(authorization)(["']?)(\s*[:=]\s*(?:\[(?=\s*["'])\s*)?)(${VALUE})`,
  "gi",
);

// Nothing left to blank: the marker, quoted or not, behind the Bearer or
// Basic scheme boundedText keeps. Its end may be the cap's `…`, which is how a
// second pass over this function's own result sees a value blanked at the cap,
// so applying it again (as the worker does) changes nothing.
const ALREADY_REDACTED = /^(["']?)(?:(?:bearer|basic)\s+)?\[REDACTED\](?:\1|…)$/i;

function blankValue(
  match: string,
  name: string,
  quote: string,
  sep: string,
  value: string,
): string {
  if (ALREADY_REDACTED.test(value)) return match;
  // Keep the value's quotes, or a JSON name's, so a JSON line stays JSON.
  const q = value[0] === '"' || value[0] === "'" ? value[0] : quote === '"' ? '"' : "";
  return `${name}${quote}${sep}${q}${REDACTED}${q}`;
}

function redactNamedCredentials(text: string): string {
  return text.replace(GLUED_CREDENTIAL, blankValue).replace(AUTHORIZATION, blankValue);
}

// From the first character that is not whitespace to the next line
// terminator, so the rest of the message is never read. `\s` and `trim()`
// count the same characters, so this is the first line `trim()` leaves text on.
function firstLineWithText(raw: string): string {
  const start = raw.search(/\S/);
  if (start < 0) return "";
  const rest = raw.slice(start);
  const end = rest.search(LINE_TERMINATOR);
  return (end < 0 ? rest : rest.slice(0, end)).trimEnd();
}

export function publicErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  // The first line with something on it: a message that opens with a newline
  // ("\nRetry failed: ...") still has its text, and one with nothing but
  // whitespace falls back to PUBLIC_ERROR_FALLBACK, so every surface that
  // shows or stores the result (live reply, saved row, returned result) gets
  // the same non-empty text.
  // Every line terminator counts (CRLF, a lone CR, U+2028, U+2029), and the
  // line kept is trimmed.
  const firstLine = firstLineWithText(raw);
  // JSON-aware (a provider's JSON error body gets the key walk) and cut on a
  // code-point boundary, so an emoji at the cap does not become a lone
  // surrogate.
  const shown = boundedText(firstLine, PUBLIC_ERROR_CAP);
  // Then the credential names boundedText misses, in what its cap kept. Its
  // own patterns (a bearer token, a PEM block) and its key walk have seen the
  // whole line by then, and a value the cap cut through is blanked whole.
  // Capped again, since the marker can be longer than the value it replaces.
  return boundedText(redactNamedCredentials(shown), PUBLIC_ERROR_CAP) || PUBLIC_ERROR_FALLBACK;
}
