/**
 * Canonical representation for dataset test-case `input` / `expected` values.
 *
 * The public dataset API transports these as NATIVE JSON values — objects, arrays,
 * numbers, booleans, null, and genuine strings (including strings that happen to
 * look like JSON, e.g. `"123"` or `"true"`). The database column stays text for now,
 * so a value is stored JSON-ENCODED: encoding a genuine string quotes it (`"123"`),
 * which is what makes it distinguishable on read from the number `123`.
 *
 * See docs/offline-eval-trace-classification-plan.md (Contract 2). Coordinated with
 * the SDK: `pull_dataset` should treat the returned values as already-native and stop
 * re-decoding strings, otherwise a genuine JSON-looking string would be double-decoded.
 */

/** Deterministic JSON with recursively sorted object keys — so two structurally equal
 *  values compare equal regardless of key order (JSONB round-trips don't preserve it).
 *
 *  For IN-PROCESS EQUALITY — cross-dataset run comparison (`canonicalInputKey`). Its output
 *  itself is never stored or sent anywhere, so any total key order does, and it must never
 *  throw: a legacy value carrying a lone UTF-16 surrogate has to still compare rather than
 *  break the page rendering it (`JSON.stringify` escapes such a string instead of failing).
 *  One exception: the comparison page names a case aligned by input in its URL by a hash
 *  of that key (`features/evaluations/compare/case-token.ts`), so changing this output
 *  changes those hashes and a saved link stops finding its case. Such a link fails safe:
 *  it opens the comparison with no case open.
 *
 *  It is deliberately NOT the canonicalizer for content-addressed case ids, which lives
 *  separately in `canonical.ts`. `stableCaseId` hashes that one's output, so it has to stay
 *  byte-identical to the TS/Python SDK canonicalizers, and it is stricter in two ways: it
 *  sorts object keys by Unicode code POINT (Python `sorted()` order) where this one sorts by
 *  UTF-16 code UNIT, and it REJECTS a lone surrogate. The two therefore produce different
 *  strings for exactly those inputs — which is harmless while each stays on its own side,
 *  and is why an id must never be derived from this one. */
export function canonicalJson(v: unknown): string {
  // A loop over an explicit stack, not recursion: stored values are capped in length but
  // not in depth, so one can nest deeper than the call stack allows. A string on the stack
  // is text to write as is; a `{ value }` is a value still to serialize.
  const out: string[] = [];
  const stack: (string | { value: unknown })[] = [{ value: v }];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (typeof next === "string") {
      out.push(next);
      continue;
    }
    const x = next.value;
    if (x === null || typeof x !== "object") {
      out.push(JSON.stringify(x) ?? "null");
      continue;
    }
    const isArray = Array.isArray(x);
    const o = x as Record<string, unknown>;
    // Each member's prefix (separator, then the key for an object) and value.
    const members: [string, unknown][] = isArray
      ? Array.from(x, (item, i): [string, unknown] => [i > 0 ? "," : "", item])
      : Object.keys(o)
          .sort()
          .map((k, i): [string, unknown] => [`${i > 0 ? "," : ""}${JSON.stringify(k)}:`, o[k]]);
    out.push(isArray ? "[" : "{");
    // Pushed last-first, so they come off the stack in order.
    stack.push(isArray ? "]" : "}");
    for (let i = members.length - 1; i >= 0; i--) {
      stack.push({ value: members[i][1] }, members[i][0]);
    }
  }
  return out.join("");
}

/**
 * A dataset-independent alignment key for a stored `input` value: decode the stored
 * text back to its native value, then canonicalize it. Two datasets holding the same
 * input — regardless of object key order or encoding — produce the same key, even
 * though their `testCaseId`s (which are dataset-scoped) differ. This is what lets a
 * run comparison line up cases across datasets by shared input.
 *
 * Unlike a dataset test case (whose `input` is encoded through `encodeJsonValue`), a
 * run RESULT's `input` has no enforced encoding contract: the same logical value can
 * arrive JSON-encoded or as legacy plain text. Decoding both forms of a value converges
 * them (a legacy plain-text `hello` and JSON `"hello"` both decode to the string
 * `hello`), so a scalar is keyed by its JSON representation — which keeps the TYPE, so a
 * string, number, and boolean that merely share the same text stay distinct (`123` →
 * `s:123`, `"123"` → `s:"123"`, `true` → `s:true`, `"true"` → `s:"true"`). Objects/arrays
 * keep their structural, key-order-independent canonical form. The `s:` / `o:` prefixes
 * keep a genuine string that merely looks like JSON (e.g. `"{\"a\":1}"`) from colliding
 * with the object it resembles.
 *
 * A bare number with more digits than a double holds keys as its text: the SDKs send a string
 * as is, so it is likely an id or an order number, and two of them can round to one double. A
 * number inside an object or array keys as its double, which is how the SDKs store and hash it
 * in a dataset. They store a bare integer that long as its double too, so one run's copy of it
 * with every digit doesn't line up with another's rounded one: nothing tells it from a string,
 * and a case left unmatched shows, where two different ids compared as one wouldn't.
 */
export function canonicalInputKey(input: string): string {
  const decoded = decodeJsonValue(input);
  if (typeof decoded === "number" && losesDigits(input.trim())) {
    return `s:${JSON.stringify(input.trim())}`;
  }
  if (decoded === null || typeof decoded !== "object") return `s:${JSON.stringify(decoded)}`;
  return `o:${canonicalJson(decoded)}`;
}

/** Whether reading `token`, a JSON number, as a double changes its value: an id past 2^53, a
 *  decimal with more digits than a double holds, or a number out of its range. */
export function losesDigits(token: string): boolean {
  const n = Number(token);
  return !Number.isFinite(n) || decimalOf(token) !== decimalOf(String(n));
}

/** A JSON number as its significant digits and power of ten, so `1.50`, `1.5` and `15e-1`
 *  read the same. */
function decimalOf(token: string): string {
  const [, sign, int, frac = "", exp = "0"] =
    /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token) ?? [];
  const digits = `${int}${frac}`;
  let start = 0;
  let end = digits.length;
  while (start < end && digits[start] === "0") start++;
  while (end > start && digits[end - 1] === "0") end--;
  if (start === end) return "0";
  return `${sign}${digits.slice(start, end)}e${Number(exp) - frac.length + digits.length - end}`;
}

/** Encode a native JSON value for text storage so its type round-trips on read. */
export function encodeJsonValue(value: unknown): string {
  // JSON.stringify(undefined) is `undefined`; callers guard undefined separately,
  // but treat it as null defensively so we never store the literal string.
  return JSON.stringify(value ?? null);
}

/**
 * Decode a stored value back to its native JSON form. A legacy row written as plain
 * (non-JSON-encoded) text — or any value that isn't valid JSON — is returned as the
 * raw string, so pre-existing datasets keep working.
 */
export function decodeJsonValue(text: string | null | undefined): unknown {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Encode text submitted by the UI editor, preserving the kind of the value it edits.
 *
 * The UI edits values as text through `displayJsonValue`, which is lossy: a genuine
 * string renders as-is and a structured value renders as pretty JSON, so the text
 * alone cannot say which it was. Both write paths must nonetheless produce the one
 * on-disk encoding (JSON-encoded), or a value silently changes type inside an
 * immutable snapshot a run scores against. The previous stored value is the missing
 * bit of type information:
 *
 * - the value was a string (or the row is legacy plain text) → the edit is a string,
 *   so the genuine string "123" survives an edit instead of becoming the number 123;
 * - the value was structured/scalar → the UI showed JSON, so parse the text back and
 *   keep its kind, falling back to a string if the user typed something that is not
 *   JSON any more.
 */
export function encodeEditedText(previous: string | null | undefined, text: string): string {
  if (previous === null || previous === undefined) return encodeJsonValue(text);
  if (typeof decodeJsonValue(previous) === "string") return encodeJsonValue(text);
  try {
    return encodeJsonValue(JSON.parse(text));
  } catch {
    return encodeJsonValue(text);
  }
}

/**
 * A human-readable string for a decoded value, for the session/UI surface (which
 * edits values as text): a genuine string shows as-is; structured values show as
 * pretty JSON. Never shows a bare string quoted.
 */
export function displayJsonValue(text: string | null | undefined): string {
  const decoded = decodeJsonValue(text);
  if (decoded === null || decoded === undefined) return "";
  return typeof decoded === "string" ? decoded : JSON.stringify(decoded, null, 2);
}

/** Text that may hold a number a double can't (`losesDigits`): 16 digits or more, or a
 *  three-digit exponent. */
const LONG_NUMBER = /\d[\d.]{15}|\d[eE][+-]?\d{3}/;
/** A string or a number in JSON text. */
const JSON_TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|-?\d[\d.eE+-]*/g;

/** A decoded value, and how the strings that hold its kept numbers' digits start. */
interface Decoded {
  value: unknown;
  mark?: string;
}

/** Decodes like `decodeJsonValue`, except that inside an object or array a number a double
 *  can't hold is kept as its digits, in a string `writeJson` takes the quotes off again: two
 *  ids that differ only past 2^53 would otherwise decode to one number. That string starts
 *  with one more `#` than the value has in a row anywhere, so no string of its own is read as
 *  a number. */
export function decodeKeepingDigits(text: string): Decoded {
  const value = decodeJsonValue(text);
  if (value === null || typeof value !== "object" || !LONG_NUMBER.test(text)) return { value };
  try {
    // On the value written out, where a `#` stored as an escape is a `#` too.
    const runs = JSON.stringify(value).match(/#+/g) ?? [];
    const mark = "#".repeat(runs.reduce((longest, run) => Math.max(longest, run.length), 0) + 1);
    const kept = text.replace(JSON_TOKEN, (token) =>
      !token.startsWith('"') && losesDigits(token) ? `"${mark}${token}"` : token,
    );
    return { value: JSON.parse(kept), mark };
  } catch {
    // Megabytes of escapes in one string overflow the pattern's stack; the value still shows,
    // its long numbers rounded.
    return { value };
  }
}

/** `value` as JSON, each number `decodeKeepingDigits` kept as digits written as that number. */
export function writeJson(value: unknown, mark: string | undefined, indent?: number): string {
  const json = JSON.stringify(value, null, indent);
  return mark ? json.replace(new RegExp(`"${mark}(-?\\d[\\d.eE+-]*)"`, "g"), "$1") : json;
}

/** A JSON number a double can't hold, as the digits it was written with. */
export class LongNumber {
  constructor(readonly text: string) {}
}

/** Decodes like `decodeJsonValue`, for a view that renders the value itself: each number a
 *  double can't hold comes back as a `LongNumber`, so an id past 2^53 shows as stored. */
export function parseKeepingDigits(text: string): unknown {
  const { value, mark } = decodeKeepingDigits(text);
  if (typeof value === "number") {
    return losesDigits(text.trim()) ? new LongNumber(text.trim()) : value;
  }
  if (!mark) return value;
  try {
    return JSON.parse(JSON.stringify(value), (_key, v: unknown) =>
      typeof v === "string" && v.startsWith(mark) ? new LongNumber(v.slice(mark.length)) : v,
    );
  } catch {
    // Reviving recurses, so a value nested deeper than the call stack allows shows its long
    // numbers rounded.
    return decodeJsonValue(text);
  }
}
