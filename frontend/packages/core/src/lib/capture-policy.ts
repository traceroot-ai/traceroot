/**
 * One policy for what tool I/O may be persisted — used by the agent's StreamPersister
 * (ai_messages.tool_step rows) and by the SDK's captureToolIo hook (spans). Both apply
 * the same redact/allowlist/truncate rules; whether they also stop capturing together
 * depends on their being handed the same `state` — each caller passing its own gives
 * each a full run budget. Order matters: redact, then allowlist, then truncate, then
 * budget — truncating first could split a token and defeat a pattern.
 */
export interface CaptureBudget {
  perStepBytes: number;
  perRunBytes: number;
}
export const DEFAULT_CAPTURE_BUDGET: CaptureBudget = { perStepBytes: 8_192, perRunBytes: 262_144 };

/** Tools whose output is data the customer already owns inside traceroot. */
const OUTPUT_ALLOWLIST: ReadonlySet<string> = new Set([
  "download_traces",
  "download_session",
  "submit_result",
]);

// A credential name is the bare word or ends with `_word`, so `monkey=` and
// `token_count=` stay readable while `api_key=` and `DB_PASSWORD=` do not.
// Known false positives, accepted for the sake of a short pattern: `sort_key=`,
// `primary_key=` and a URL's `?key=` are redacted too (the row is shown to the
// user and, since the session rebuild restores tool steps, read back by the
// model as a bounded summary — a redacted key in either place is the safe
// side).
const SECRET_NAME =
  "([A-Za-z0-9]+(?:_[A-Za-z0-9]+)*_)?(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)";
// A value is a double- or single-quoted string, or a run of non-space characters.
// `.env` files and shell exports are usually quoted, and a JSON-stringified
// result always is; an earlier version stopped at the opening quote and let
// `PASSWORD="…"` through.
// An already-redacted value comes first, so it is matched whole and left alone
// rather than redacted again (which would drop its quotes and break the JSON
// the key walk just re-encoded).
const SECRET_VALUE = `(?:\\[REDACTED\\]|"[^"]*"|'[^']*'|[^\\s"',}]+)`;

/** The marker every redaction — text-pattern or key-aware — replaces a secret with. */
export const REDACTED = "[REDACTED]";

const isRedacted = (value: string) => value.replace(/^(["'])(.*)\1$/, "$2") === REDACTED;

// Query parameters that carry a credential in a URL (`?api_key=…`, a signed
// URL's `&X-Amz-Signature=…`, an OAuth callback's `?code=…`).
const SECRET_QUERY_PARAM =
  "api[_-]?key|key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth|auth[_-]?token|password|secret|client[_-]?secret|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|code";

type Replacer = Parameters<string["replace"]>[1];

// Left boundary for a prefixed token: what `\b` gives, plus right after an
// escape that ends a word in serialized text — a JSON escape (`\n`, `\t`,
// `\u003e`) or a percent escape (`%20`, `%22`). `\b` alone sees `\nsk-…` as
// one word and lets the key through.
const LB = String.raw`(?<=^|[^A-Za-z0-9_]|\\[nrtbf]|\\u[0-9A-Fa-f]{4}|%[0-9A-Fa-f]{2})`;
const token = (source: string, flags = "g") => new RegExp(LB + source, flags);
const keepPrefix: Replacer = (_m, prefix) => `${prefix}${REDACTED}`;

// Consume a complete Compose username expression before treating a colon as the password separator.
const COMPOSE_USER_EXPRESSION = String.raw`\$\{[^\s{}/"'\\]*\}`;

const WRAPPED_PORTS = new Map([
  ["'", /^[0-9]{1,5}'[,:;)\]}>]/],
  ["(", /^[0-9]{1,5}\)\[/],
  ["[", /^[0-9]{1,5}\]@/],
  ["<", /^[0-9]{1,5}\|/],
]);

const PATTERNS: Array<[RegExp, Replacer]> = [
  // A PEM private key, header to footer (or to the end of the text if the
  // footer is missing — the block is never worth keeping partially). First, so
  // a name-based rule (`API_KEY=-----BEGIN …`) cannot take its header and
  // leave the body behind.
  [
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
    () => `-----BEGIN PRIVATE KEY-----${REDACTED}-----END PRIVATE KEY-----`,
  ],
  // Keep this in sync with _url_password_spans in the ingest worker. Flat
  // character classes bound the match to one URL without a password length cap.
  [
    new RegExp(
      String.raw`((?:${LB}(https?|wss?|ftps?|grpcs?|smtps?))?:(?:\\?/){2}((?!\[[0-9a-f]*:)(?:${COMPOSE_USER_EXPRESSION}|(?!${COMPOSE_USER_EXPRESSION})[^\s/?#:"'\\])*):)([^\s/"\\]+@)`,
      "gi",
    ),
    (
      match,
      head: string,
      scheme: string | undefined,
      username: string,
      tail: string,
      offset: number,
      text: string,
    ) => {
      const port = scheme
        ? /^[0-9]{1,5}(?:[?#]|'[,:]')/
        : /^[0-9]{1,5}(?:[?#][A-Za-z0-9_%~.-]+=|'[,:]')/;
      let schemeStart = offset + (scheme?.length ?? 0);
      while (schemeStart > 0 && /[A-Za-z0-9+.-]/.test(text[schemeStart - 1])) schemeStart--;
      const opener = text[schemeStart - 1];
      const wrappedPort =
        opener === "<" && !/^https?$/i.test(scheme ?? "") ? undefined : WRAPPED_PORTS.get(opener);
      if (username && (port.test(tail) || wrappedPort?.test(tail))) return match;
      // Prefer the last @ in a DSN. HTTP URLs with a complete authority may
      // have email in their query or fragment. Both can precede a quoted field.
      const firstAt = tail.indexOf("@");
      const afterAt = tail.slice(firstAt + 1);
      const closingQuote = opener === "'" ? afterAt.search(/'[,:;)\]}>]/) : -1;
      const host = closingQuote < 0 ? afterAt : afterAt.slice(0, closingQuote);
      const boundary = host.search(
        /^(?:https?|wss?|ftps?)$/i.test(scheme ?? "") ? /'[,:]'|[?#]/ : /'[,:]'/,
      );
      const lastAt = tail.lastIndexOf("@", firstAt + (boundary < 0 ? host.length : boundary));
      return lastAt === 0 ? match : head + REDACTED + tail.slice(lastAt);
    },
  ],
  [token(String.raw`(gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}`), keepPrefix],
  // OpenAI-style `sk-…` and Stripe `sk_live_…` / `sk_test_…`, and Stripe's
  // restricted `rk_live_…` / `rk_test_…`.
  [token(String.raw`(sk[-_](?:live_|test_)?|rk_(?:live|test)_)[A-Za-z0-9_-]{16,}`), keepPrefix],
  // AWS access key ids: long-term `AKIA…` and temporary (STS) `ASIA…`.
  [token(String.raw`(AKIA|ASIA)[0-9A-Z]{12,}`), keepPrefix],
  // Slack tokens, including the `xoxe-` refresh token.
  [token(String.raw`(xox[abeposr]-)[A-Za-z0-9-]{10,}`), keepPrefix],
  // Model-provider keys: `gsk_…`, `xai-…`, `hf_…`, `pplx-…`, `r8_…`. Minimum
  // lengths keep identifiers such as `hf_hub_download` and `xai-sdk` readable.
  [token(String.raw`(gsk_)[A-Za-z0-9]{20,}`), keepPrefix],
  [token(String.raw`(xai-)[A-Za-z0-9_]{20,}`), keepPrefix],
  [token(String.raw`(hf_)[A-Za-z0-9]{30,}`), keepPrefix],
  [token(String.raw`(pplx-)[A-Za-z0-9]{32,}`), keepPrefix],
  [token(String.raw`(r8_)[A-Za-z0-9]{32,}`), keepPrefix],
  // Case-insensitive: an `authorization: bearer …` header is as much a
  // credential as `Bearer …`, and tools echo headers in whatever case they got.
  // The separator may be URL-encoded (`bearer%20…`, form `bearer+…`), and a
  // JSON-serialised token may carry `\/` escapes, which must not end it early;
  // nor may a URL-encoded `+`, `/`, `=` or `~` (`%2B`, `%2F`, `%3D`, `%7E`).
  // A token stops where another `bearer <token>` starts, so a run that glues
  // two together (`…stbearer FAKE…`) leaves neither second token behind.
  [
    /(bearer(?:\s+|%20|\+))(?:(?!bearer(?:\s|%20|\+))(?:[A-Za-z0-9._~+=-]|\\?\/|%(?:2[BF]|3D|7E))){8,}/gi,
    keepPrefix,
  ],
  // `Authorization: Basic <base64>`, only after the header name: "Basic" alone
  // is an ordinary word. Also as the first item of an OpenTelemetry header array
  // (`"http.request.header.authorization": ["Basic …"]`). The whitespace after
  // `[` is matched only with the `[`, so a whitespace run has one way to match
  // (two adjacent repeats would try every split of it).
  [
    /(authorization["']?\s*[:=]\s*(?:\[\s*)?["']?basic\s+)[A-Za-z0-9+/]{4,}={0,2}/gi,
    (_m, prefix) => `${prefix}${REDACTED}`,
  ],
  // A TraceRoot API key (`tr-<uuid>`) and a Google API key (`AIza…`), bare.
  [
    token(String.raw`tr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b`, "gi"),
    () => `tr-${REDACTED}`,
  ],
  [token(String.raw`AIza[0-9A-Za-z_-]{35}`), () => REDACTED],
  // A JWT outside a bearer header. The part after the header is optional, so a
  // run that is not a JWT is matched once and kept, not retried at each `-eyJ`
  // inside it (`-` ends a word but continues a segment, and each retry would
  // read to the end of the run).
  [
    token(String.raw`eyJ[A-Za-z0-9_-]{8,}(\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})?`),
    (match, rest) => (rest ? REDACTED : match),
  ],
  [
    new RegExp(`([?&](?:${SECRET_QUERY_PARAM})=)([^&#\\s"'<>]+)`, "gi"),
    (match, head, value) => (isRedacted(value) ? match : `${head}${REDACTED}`),
  ],
  // Assignment form: `API_KEY=…`, `token=…`, `export DB_PASSWORD='…'`.
  [
    new RegExp(`\\b${SECRET_NAME}\\s*=\\s*(${SECRET_VALUE})`, "gi"),
    (match, prefix, word, value) =>
      isRedacted(value) ? match : `${prefix ?? ""}${word}=${REDACTED}`,
  ],
  // Colon form: JSON `"password":"…"`, a Python dict `'password': '…'`, YAML
  // `api_key: …`, a header `x-api-key: …`.
  // Results are JSON-stringified before redaction, so this is the shape most
  // allowlisted output (span attributes) arrives in.
  [
    new RegExp(`\\b${SECRET_NAME}(["']?)(\\s*:\\s*)(${SECRET_VALUE})`, "gi"),
    (match, prefix, word, quote, sep, value) =>
      isRedacted(value) ? match : `${prefix ?? ""}${word}${quote}${sep}${REDACTED}`,
  ],
];

// Credential-shaped object KEYS, checked independently of the text patterns
// above: `capArgs` walks object entries and, when a key matches, redacts the
// WHOLE value regardless of type — a key like `password` is damning on its
// own, unlike free text where a value shape is needed too. Matches only at
// the end of the key (trailing punctuation aside, so a SQL column named
// `metadata['api_key']` counts), case-insensitively: folding case is what
// makes `dbPassword`, `DB_PASSWORD` and `db-password` all match without a
// separate branch per separator style. Deliberately narrower than SECRET_NAME
// above — no bare `key` — because a false positive here silently blanks an
// entire args field (e.g. a tool's ordinary `sort_key` or `session_id`
// argument), not just a substring of logged text. Token counts never match:
// they end in `tokens` or `count`, and neither do paging tokens (`next_page_token`,
// `pageToken`), which a caller must read back to fetch the next page.
export const CREDENTIAL_KEY =
  /(?:password|passwd|passphrase|pwd|secret|(?<!page[_.-]?)token|(?:api|private|access|secret|signing|encryption)[_.-]?key|authorization|auth|cookies?|session|credentials?|bearer|signature)[^a-z0-9]*$/i;

/** Counts the values a redaction pass replaced. */
export interface RedactionTally {
  redactions: number;
}

export interface CustomPrefixRule {
  prefix: string;
  minLength: number;
}

export const MIN_CUSTOM_PREFIX_LENGTH = 3;
export const MAX_CUSTOM_PREFIX_LENGTH = 64;
export const MAX_CUSTOM_PREFIX_RULES = 32;
export const MIN_CUSTOM_SECRET_LENGTH = 8;
export const MAX_CUSTOM_SECRET_LENGTH = 256;

const DISALLOWED_PREFIX_CHARS = /[\s"'\\]/;
const B64_RUN_CHARS = new Set(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/_-".split(""),
);
const HEX_CHARS = new Set("0123456789abcdefABCDEF".split(""));
const LONG_B64_RUN_MIN = 1024;
const LONG_B64_RUN = /(?<![A-Za-z0-9+/_-])(?:[A-Za-z0-9+/_-]|\\\/){1024,}=*/g;
const DATA_URI_B64 = /;base64,([A-Za-z0-9+/]*(?:\\\/[A-Za-z0-9+/]*)*={0,2})(?![A-Za-z0-9+/=_.~-])/g;

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function allHex(text: string, begin: number, end: number): boolean {
  for (let i = begin; i < end; i++) {
    if (!HEX_CHARS.has(text[i])) return false;
  }
  return true;
}

/**
 * Mirrors Python's `_left_boundary_ok` / `_left_boundary_or_slash_ok`: matches at
 * start-of-text, after a non-base64 char, after a JSON/percent escape, or after a
 * raw `/` when the prefix contains `-` or `_` (URL path segment).
 */
function customLeftBoundaryOk(text: string, start: number, allowSlash: boolean): boolean {
  if (start === 0) return true;
  const prev = text[start - 1];
  if (allowSlash && prev === "/") return true;
  if (!B64_RUN_CHARS.has(prev)) return true;
  if (start >= 2 && text[start - 2] === "\\" && "nrtbf/".includes(prev)) return true;
  if (start >= 6 && text.slice(start - 6, start - 4) === "\\u" && allHex(text, start - 4, start)) {
    return true;
  }
  return start >= 3 && text[start - 3] === "%" && allHex(text, start - 2, start);
}

/** Collect [start, end) ranges of long base64 runs and valid `;base64,` data URI bodies. */
function base64Regions(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  if (text.length >= LONG_B64_RUN_MIN) {
    LONG_B64_RUN.lastIndex = 0;
    for (let m = LONG_B64_RUN.exec(text); m !== null; m = LONG_B64_RUN.exec(text)) {
      ranges.push([m.index, m.index + m[0].length]);
    }
  }
  if (text.includes(";base64,")) {
    DATA_URI_B64.lastIndex = 0;
    for (let m = DATA_URI_B64.exec(text); m !== null; m = DATA_URI_B64.exec(text)) {
      const body = m[1];
      if (body.length >= 4 && body.replace(/\\\//g, "/").length % 4 === 0) {
        const bodyStart = m.index + ";base64,".length;
        ranges.push([bodyStart, bodyStart + body.length]);
      }
    }
  }
  return ranges;
}

function insideRanges(ranges: Array<[number, number]>, pos: number): boolean {
  for (const [start, end] of ranges) {
    if (pos >= start && pos < end) return true;
  }
  return false;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Validate project-configured literal prefix rules. Fails closed by throwing on
 * invalid or over-limit rule sets rather than silently skipping entries.
 */
export function validateCustomPrefixRules(
  rules: readonly CustomPrefixRule[] | undefined,
): CustomPrefixRule[] {
  if (rules === undefined) return [];
  if (!Array.isArray(rules)) {
    throw new TypeError("customPrefixes must be an array of rules");
  }
  if (rules.length > MAX_CUSTOM_PREFIX_RULES) {
    throw new RangeError(`At most ${MAX_CUSTOM_PREFIX_RULES} custom prefix rules are allowed`);
  }
  const validated: CustomPrefixRule[] = [];
  const seen = new Set<string>();
  for (const rule of rules) {
    if (!rule || typeof rule !== "object") {
      throw new TypeError("Each custom prefix rule must be an object");
    }
    const { prefix, minLength } = rule;
    if (
      typeof prefix !== "string" ||
      prefix.length < MIN_CUSTOM_PREFIX_LENGTH ||
      prefix.length > MAX_CUSTOM_PREFIX_LENGTH
    ) {
      throw new RangeError(
        `Prefix length must be between ${MIN_CUSTOM_PREFIX_LENGTH} and ${MAX_CUSTOM_PREFIX_LENGTH}`,
      );
    }
    if (!isAscii(prefix) || DISALLOWED_PREFIX_CHARS.test(prefix)) {
      throw new RangeError("Prefix must be ASCII with no whitespace, quotes, or backslashes");
    }
    if (
      !Number.isInteger(minLength) ||
      minLength < MIN_CUSTOM_SECRET_LENGTH ||
      minLength > MAX_CUSTOM_SECRET_LENGTH
    ) {
      throw new RangeError(
        `minLength must be an integer between ${MIN_CUSTOM_SECRET_LENGTH} and ${MAX_CUSTOM_SECRET_LENGTH}`,
      );
    }
    if (seen.has(prefix)) continue;
    seen.add(prefix);
    validated.push({ prefix, minLength });
  }
  return validated;
}

function compileCustomPrefixPattern(
  { prefix, minLength }: CustomPrefixRule,
  protectedRanges: Array<[number, number]>,
): [RegExp, Replacer] {
  const bodyMin = Math.max(minLength - prefix.length, 1);
  const allowSlash = prefix.includes("-") || prefix.includes("_");
  const re = new RegExp(
    `(${escapeRegExp(prefix)})[A-Za-z0-9._~+=-]{${bodyMin},}(?![A-Za-z0-9_-])`,
    "g",
  );
  const replace: Replacer = (match, head: string, offset: number, source: string) => {
    if (!customLeftBoundaryOk(source, offset, allowSlash)) return match;
    if (insideRanges(protectedRanges, offset)) return match;
    return `${head}${REDACTED}`;
  };
  return [re, replace];
}

export interface RedactOptions {
  /** Incremented once per value replaced. */
  tally?: RedactionTally;
  /** When set, an object that lost a value lists the affected keys under this field. */
  redactedKeysField?: string;
  /** Optional project-configured literal credential prefixes (no regex). */
  customPrefixes?: readonly CustomPrefixRule[];
}

export function redactSecrets(
  text: string,
  tally?: RedactionTally,
  customPrefixes?: readonly CustomPrefixRule[],
): string {
  const validatedCustom = customPrefixes?.length ? validateCustomPrefixRules(customPrefixes) : [];
  let out = text;
  for (const [re, replace] of PATTERNS) {
    out = out.replace(re, (match, ...args) => {
      const replaced = replace(match, ...args);
      if (tally && replaced !== match) tally.redactions++;
      return replaced;
    });
  }
  if (validatedCustom.length) {
    let protectedRanges = base64Regions(out);
    for (const rule of validatedCustom) {
      let changed = false;
      const [re, replace] = compileCustomPrefixPattern(rule, protectedRanges);
      out = out.replace(re, (match, ...args) => {
        const replaced = replace(match, ...args);
        if (replaced !== match) {
          changed = true;
          if (tally) tally.redactions++;
        }
        return replaced;
      });
      if (changed) protectedRanges = base64Regions(out);
    }
  }
  return out;
}

function toText(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
}

/**
 * Text redaction that also sees through JSON. A string leaf (or a string tool
 * result) is often a JSON document in disguise: a tool that returns
 * `JSON.stringify({ apiToken })` hands over a credential under a camelCase key
 * the text patterns never match, since their assignment and colon forms need
 * an `_`-separated name. Parse it, redact it by key like any structured value,
 * and re-serialise only when that changed something, so a document with
 * nothing to hide keeps its original whitespace. Anything that is not a JSON
 * object or array goes through the text patterns as before.
 */
function redactText(text: string, options: RedactOptions = {}): string {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return redactSecrets(text, options.tally, options.customPrefixes);
    }
    if (parsed !== null && typeof parsed === "object") {
      const redacted = safeRedactStructured(parsed, options);
      if (redacted === REDACTED) return REDACTED;
      return redactSecrets(
        redacted === parsed ? text : JSON.stringify(redacted),
        options.tally,
        options.customPrefixes,
      );
    }
  }
  return redactSecrets(text, options.tally, options.customPrefixes);
}

/** Deeper than any tool result worth keeping; far shallower than any runtime's stack. */
const MAX_REDACT_DEPTH = 256;

/**
 * `redactStructured` for a value of unknown depth. The walk is recursive and
 * `JSON.parse` accepts nesting far deeper than the call stack allows, so a
 * pathological result would fail here before the byte budget ever cut it,
 * and the whole tool step would fail to persist. Withholding the value is
 * the safe failure: a document too deep to inspect for credentials is not
 * one to keep.
 */
function safeRedactStructured(value: unknown, options: RedactOptions = {}): unknown {
  const counted = options.tally?.redactions ?? 0;
  try {
    return redactStructured(value, options);
  } catch {
    if (options.tally) options.tally.redactions = counted + 1;
    return REDACTED;
  }
}

/** A credential key's value, replaced unless there is nothing in it to hide. */
function blank(value: unknown, options: RedactOptions): unknown {
  if (value === undefined || value === null || value === "" || value === REDACTED) return value;
  if (options.tally) options.tally.redactions++;
  return REDACTED;
}

/**
 * A table whose rows are positional (`columns` + `rows`, as a SQL result
 * comes back): a cell has no key of its own, so it is judged by its column's
 * name. Returns a copy with those cells blanked, or the table unchanged.
 */
function redactTableCells(
  table: Record<string, unknown>,
  options: RedactOptions,
): Record<string, unknown> {
  const { columns, rows } = table;
  if (!Array.isArray(columns) || !Array.isArray(rows)) return table;
  const secret = columns.flatMap((column: unknown, index) => {
    const name = typeof column === "string" ? column : (column as { name?: unknown })?.name;
    return typeof name === "string" && CREDENTIAL_KEY.test(name) ? [index] : [];
  });
  if (secret.length === 0) return table;
  let changed = false;
  const redactedRows = rows.map((row: unknown) => {
    if (!Array.isArray(row)) return row;
    const cells = [...row];
    for (const index of secret) {
      cells[index] = blank(cells[index], options);
      changed ||= cells[index] !== row[index];
    }
    return cells;
  });
  return changed ? { ...table, rows: redactedRows } : table;
}

/**
 * Key-aware redaction for a structured value (a tool result that is an object
 * or array): a credential-shaped KEY blanks its whole value whatever the type
 * (an empty or null value is left as it is), and every string leaf goes through the text patterns. The text patterns alone
 * cannot see a `dbPassword` field once its value is serialised away from its
 * key, and their assignment/colon forms deliberately require an `_`-separated
 * name, so camelCase keys need this walk. Same rule `capArgs` applies to args.
 * Shapes that name a credential somewhere other than its own key count too: a
 * `{key, value}` attribute-list entry is judged by `key`, and a positional
 * table cell by its column. Returns the same value when nothing changed.
 */
export function redactStructured(value: unknown, options: RedactOptions = {}, depth = 0): unknown {
  // Bounded, not just guarded: the stack size that turns a deep document into
  // a RangeError differs between runtimes, so the cut-off is a fixed depth
  // and the failure is the same everywhere. `safeRedactStructured` turns it
  // into a withheld value.
  if (depth > MAX_REDACT_DEPTH) {
    throw new RangeError(`structured value nested deeper than ${MAX_REDACT_DEPTH}`);
  }
  if (typeof value === "string") return redactText(value, options);
  if (Array.isArray(value)) {
    const items = value.map((v) => redactStructured(v, options, depth + 1));
    return items.some((item, i) => item !== value[i]) ? items : value;
  }
  if (value === null || typeof value !== "object") return value;
  const object = value as Record<string, unknown>;
  const source = redactTableCells(object, options);
  const pairKey =
    typeof source.key === "string" && "value" in source && CREDENTIAL_KEY.test(source.key)
      ? source.key
      : undefined;
  const out: Record<string, unknown> = {};
  const redactedKeys: string[] = [];
  let changed = source !== object;
  for (const [k, v] of Object.entries(source)) {
    const named = CREDENTIAL_KEY.test(k) ? k : k === "value" ? pairKey : undefined;
    const next = named !== undefined ? blank(v, options) : redactStructured(v, options, depth + 1);
    if (next !== v) {
      changed = true;
      if (named !== undefined || typeof v === "string") redactedKeys.push(named ?? k);
    }
    out[k] = next;
  }
  if (!changed) return object;
  const field = options.redactedKeysField;
  if (field && redactedKeys.length > 0 && !(field in object)) out[field] = redactedKeys;
  return out;
}

/** The marker appended to a truncated capture; it is charged to the budget too. */
const TRUNCATION_MARKER = "…";
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, "utf8");

/**
 * Cut `text` so the RESULT — marker included — fits in `bytes`. Reserving the
 * marker is what keeps a budget an actual ceiling: appending it after cutting
 * to the limit puts every truncated capture a few bytes over.
 */
function truncateTo(text: string, bytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= bytes) return { text, truncated: false };
  // Too little room for the marker itself: keep nothing rather than emit a
  // marker that would put the result over the allowance it is bounded by.
  if (bytes < TRUNCATION_MARKER_BYTES) return { text: "", truncated: true };
  let room = bytes - TRUNCATION_MARKER_BYTES;
  // Back off to a codepoint boundary. Cutting inside a multibyte sequence makes
  // the decoder emit a 3-byte U+FFFD for the fragment, which put the result —
  // and what was charged to the budget — over `bytes`.
  while (room > 0 && (buf[room] & 0xc0) === 0x80) room -= 1;
  return { text: buf.subarray(0, room).toString("utf8") + TRUNCATION_MARKER, truncated: true };
}

/**
 * Redact, then bound to `bytes` of UTF-8, marker included: the one helper
 * for a text a span stores whole rather than through the step budget — the
 * self-trace root's prompt and answer, an LLM span's rendered input and
 * output. Redaction runs first (a cut could split a token and defeat a
 * pattern); the cut is byte-safe, so a CJK or emoji text lands under the
 * same ceiling as ASCII instead of three times over it.
 */
export function boundedText(text: string, bytes: number, options?: RedactOptions): string {
  return capText(text, bytes, options).text;
}

/** `boundedText`, and whether the cut happened — for a caller that marks the span it cut. */
export function capText(
  text: string,
  bytes: number,
  options?: RedactOptions,
): { text: string; truncated: boolean } {
  // The JSON-aware form: a text that is itself a JSON document (a prompt
  // that pastes a config, an answer that quotes one) takes the key walk,
  // so `{"apiToken": …}` is blanked by its key, not left to the patterns.
  return truncateTo(redactText(text, options), bytes);
}

/**
 * Key-aware redaction for a value about to be serialised into a span — a
 * tool call's arguments inside a model message, a rendered message list. A
 * credential-shaped key blanks its whole value; every string leaf takes the
 * JSON-aware text redaction (so a leaf that is itself a JSON document gets
 * the key walk too). A value too deep to walk degrades whole to the marker.
 * A bare string is redacted like a leaf.
 */
export function redactValue(value: unknown, options: RedactOptions = {}): unknown {
  if (typeof value === "string") return redactText(value, options);
  return value !== null && typeof value === "object" ? safeRedactStructured(value, options) : value;
}

/** What a kept result is stored as: text stays text, a structured value stays structured. */
export type CapturedResult = string | Record<string, unknown> | unknown[] | number | boolean | null;

export function applyCapturePolicy(
  input: {
    toolName: string;
    args: unknown;
    result: unknown;
    /**
     * The caller vouches that this tool's output is the customer's own
     * traceroot data, so it is kept like an allow-listed tool's. The agent
     * sets it for the registry-bound API tools (`create_alert`, `get_alert`,
     * …): their results are the resources the API returned, and the session
     * rebuild and the chat cards read the outcome back from the stored row.
     */
    keepOutput?: boolean;
    /** Optional project-configured literal credential prefixes applied to args and results. */
    customPrefixes?: readonly CustomPrefixRule[];
  },
  state: { spentBytes: number },
  budget: CaptureBudget = DEFAULT_CAPTURE_BUDGET,
): {
  args: unknown;
  /**
   * A string result is kept as redacted, truncated text. A structured result
   * is kept structured, bounded leaf by leaf the way args are, so a small
   * field beside a large one (a created resource's `details` next to its
   * `content`) survives instead of being cut off with the tail of one big
   * string; oversized leaves become the `"[withheld: budget]"` sentinel.
   */
  result?: CapturedResult;
  outputBytes: number;
  /** Whether anything kept — an args leaf, the result or one of its leaves — was cut. */
  truncated: boolean;
  withheld: "not-allowlisted" | "budget" | null;
} {
  // Args are captured for every tool, so they are the one thing every step
  // writes — and a `write` call carries its whole file body in them. Bound and
  // charge them like output, or the budgets only govern the smaller half.
  // One step allowance is shared by the args and the result, but when both
  // want more than fits, the args may take at most half of it: a large args
  // payload (a dashboard spec, a file body) must not starve the result — the
  // created resource's id — that the session rebuild reads back later.
  const customPrefixes = input.customPrefixes?.length
    ? validateCustomPrefixRules(input.customPrefixes)
    : undefined;
  const redactOptions: RedactOptions | undefined = customPrefixes ? { customPrefixes } : undefined;
  const keep = input.keepOutput === true || OUTPUT_ALLOWLIST.has(input.toolName);
  const wantArgs = serializedBytes(input.args);
  const wantResult = keep ? serializedBytes(input.result) : 0;
  const argsAllowance =
    wantArgs + wantResult <= budget.perStepBytes
      ? budget.perStepBytes
      : Math.max(Math.floor(budget.perStepBytes / 2), budget.perStepBytes - wantResult);
  const step = { remaining: Math.min(budget.perStepBytes, argsAllowance) };
  const { args, truncated: argsTruncated } = capArgs(
    input.args,
    state,
    budget,
    step,
    redactOptions,
  );
  // Whatever the args left of the step goes to the result.
  step.remaining += budget.perStepBytes - Math.min(budget.perStepBytes, argsAllowance);
  // `outputBytes` is what the tool actually returned — the size a withheld
  // step reports — so it is measured before any redaction changes the text.
  const outputBytes = Buffer.byteLength(toText(input.result), "utf8");
  if (!keep) {
    return { args, outputBytes, truncated: argsTruncated, withheld: "not-allowlisted" };
  }
  // Never spend past the run budget: the last step gets what is left, not a
  // full step on top of an almost-exhausted budget. Either allowance being
  // used up (by earlier steps, or by this step's own args) withholds the result
  // outright rather than keeping an empty string that reads as real output.
  const remaining = Math.min(step.remaining, budget.perRunBytes - state.spentBytes);
  if (remaining <= 0) {
    return { args, outputBytes, truncated: argsTruncated, withheld: "budget" };
  }
  if (typeof input.result === "string") {
    // A string result gets the key walk if it parses as JSON (the text
    // patterns cannot see a credential-shaped key once it is just text), and
    // the text patterns otherwise; then the cut.
    const { text, truncated } = truncateTo(
      redactSecrets(redactText(input.result, redactOptions), undefined, customPrefixes),
      remaining,
    );
    state.spentBytes += Buffer.byteLength(text, "utf8");
    return {
      args,
      result: text,
      outputBytes,
      truncated: argsTruncated || truncated,
      withheld: null,
    };
  }
  if (input.result === undefined) {
    return { args, outputBytes, truncated: argsTruncated, withheld: null };
  }
  // A structured result takes the same walk as the args: redacted by key and
  // by text pattern at every leaf, charged leaf by leaf against what is left
  // of the step, so a small field survives beside a large one. A value nested
  // too deeply to walk degrades whole to the marker, as a string would.
  const probe =
    typeof input.result === "object"
      ? safeRedactStructured(input.result, redactOptions)
      : input.result;
  if (probe === REDACTED) {
    state.spentBytes += Buffer.byteLength(JSON.stringify(REDACTED), "utf8");
    return { args, result: REDACTED, outputBytes, truncated: argsTruncated, withheld: null };
  }
  const { args: result, truncated } = capArgs(input.result, state, budget, step, redactOptions);
  return {
    args,
    result: result as CapturedResult,
    outputBytes,
    truncated: argsTruncated || truncated,
    withheld: null,
  };
}

/** JSON-serialised size of a value, for ordering; unserialisable sorts last. */
function serializedBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : Buffer.byteLength(json, "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** What `capArgs` substitutes for a value it can't fit any more of the budget into. */
const WITHHELD_BUDGET = "[withheld: budget]";

/**
 * Redact and bound captured args against the same budgets as output, charging
 * what is kept — not just string leaves, but every byte the eventual
 * `JSON.stringify(args)` will actually contain: keys, punctuation, and
 * numbers/booleans/nulls too. A number-only or boolean-only payload (a
 * 100,000-element array, say) has no string leaves to charge against a
 * leaf-only budget and would otherwise be captured for free.
 *
 * Byte accounting here is close but not exact:
 *  - a key costs `JSON.stringify(key)` bytes plus 1 for its colon;
 *  - a scalar (number/boolean/null) costs `JSON.stringify(value)` bytes;
 *  - a string costs `redactText`+`truncateTo`'s cut, plus 2 for the
 *    quotes `JSON.stringify` will wrap it in — the cut itself reserves those
 *    2 bytes first, so a string that gets cut lands on the budget exactly;
 *  - `{`/`}`/`[`/`]` cost 2 bytes per container, and each element after the
 *    first costs 1 for its separating comma.
 * A string's charge is its JSON-escaped size (quotes, `\"`, `\\`, control
 * characters included), and the cut is shrunk until that escaped size fits,
 * so a quote-heavy string cannot slip past either cap. Serialising once and
 * truncating the JSON would make this exact for punctuation too, but would
 * produce unparseable metadata on a mid-string cut.
 *
 * When the budget runs out partway through a container, the walk stops and
 * leaves ONE placeholder at the deepest node reached — `"[withheld: budget]"`
 * as a final array element, or a `"…"` key holding it in an object — and
 * every ancestor stops there too, so however deep the nesting, the result
 * carries a single (uncharged) sentinel rather than one per level.
 */
function capArgs(
  args: unknown,
  state: { spentBytes: number },
  budget: CaptureBudget,
  step: { remaining: number },
  redactOptions?: RedactOptions,
): { args: unknown; truncated: boolean } {
  let truncated = false;
  // Both budgets bind everywhere below: the step's remaining allowance is
  // shared across every leaf (a per-leaf cap would let an args object with
  // many leaves exceed perStepBytes by a multiple of its leaf count), and the
  // run's total is the hard ceiling.
  const remaining = () => Math.min(step.remaining, budget.perRunBytes - state.spentBytes);
  const spend = (bytes: number) => {
    state.spentBytes += bytes;
    step.remaining -= bytes;
  };

  // `exhausted` means the budget ran out ON this node, not merely inside a
  // descendant of it — it tells the caller (a container) to stop adding
  // siblings after this one rather than recurse into more nodes that would
  // each need their own placeholder.
  const cap = (value: unknown): { value: unknown; exhausted: boolean } => {
    if (typeof value === "string") {
      const room = remaining();
      // Less than the 2 quote bytes an empty string costs: nothing fits.
      if (room < 2) {
        truncated = true;
        return { value: WITHHELD_BUDGET, exhausted: true };
      }
      // Redact before cutting: a cut could otherwise split a token and defeat
      // a pattern. What is charged is the JSON-escaped size (quotes, `\"`,
      // `\\`, control characters), so the cut is bounded by that size too:
      // start from the raw allowance and shrink by the overshoot until the
      // escaped form fits — a string with no escapes converges in one pass.
      const redacted = redactText(value, redactOptions);
      let target = room - 2;
      let cut = truncateTo(redacted, target);
      let escapedBytes = Buffer.byteLength(JSON.stringify(cut.text), "utf8");
      while (escapedBytes > room && target > 0) {
        target = Math.max(0, target - (escapedBytes - room));
        cut = truncateTo(redacted, target);
        escapedBytes = Buffer.byteLength(JSON.stringify(cut.text), "utf8");
      }
      truncated ||= cut.truncated;
      spend(escapedBytes);
      return { value: cut.text, exhausted: false };
    }
    if (value === null || typeof value === "number" || typeof value === "boolean") {
      const bytes = Buffer.byteLength(JSON.stringify(value), "utf8");
      if (bytes > remaining()) {
        truncated = true;
        return { value: WITHHELD_BUDGET, exhausted: true };
      }
      spend(bytes);
      return { value, exhausted: false };
    }
    // `undefined` (and functions/symbols, which tool args never carry) are
    // dropped by JSON.stringify itself and cost nothing.
    if (value === undefined) return { value: undefined, exhausted: false };
    if (Array.isArray(value)) {
      if (remaining() < 2) {
        truncated = true;
        return { value: WITHHELD_BUDGET, exhausted: true };
      }
      spend(2); // '[' + ']'
      const out: unknown[] = [];
      let exhausted = false;
      for (const el of value) {
        const sep = out.length > 0 ? 1 : 0;
        if (remaining() < sep) {
          truncated = true;
          out.push(WITHHELD_BUDGET);
          exhausted = true;
          break;
        }
        spend(sep);
        const capped = cap(el);
        out.push(capped.value);
        if (capped.exhausted) {
          // The sentinel already sits at the deepest node; report exhaustion
          // upward so no ancestor appends an (uncharged) sentinel of its own.
          truncated = true;
          exhausted = true;
          break;
        }
      }
      return { value: out, exhausted };
    }
    if (typeof value === "object") {
      if (remaining() < 2) {
        truncated = true;
        return { value: WITHHELD_BUDGET, exhausted: true };
      }
      spend(2); // '{' + '}'
      // Entries are charged smallest first, so a large field takes the cut
      // and its small siblings survive (a created resource's `details` beside
      // a long `content`); the output keeps the original key order.
      const entries = Object.entries(value as Record<string, unknown>);
      const bySize = entries
        .map(([k, v], i) => ({ k, v, i, bytes: serializedBytes(v) }))
        .sort((a, b) => a.bytes - b.bytes || a.i - b.i);
      const kept = new Map<string, unknown>();
      let first = true;
      let exhausted = false;
      for (const { k, v } of bySize) {
        const sep = first ? 0 : 1;
        const keyBytes = Buffer.byteLength(JSON.stringify(k), "utf8") + 1; // + ':'
        if (remaining() < sep + keyBytes) {
          truncated = true;
          exhausted = true;
          break;
        }
        spend(sep + keyBytes);
        first = false;
        // A credential-shaped key is damning on its own: replace the whole
        // value — whatever its type — rather than recursing into it. Charged
        // like any other string leaf, via the same `cap`.
        const capped = CREDENTIAL_KEY.test(k) ? cap(REDACTED) : cap(v);
        kept.set(k, capped.value);
        if (capped.exhausted) {
          truncated = true;
          exhausted = true;
          break;
        }
      }
      const out: Record<string, unknown> = {};
      for (const [k] of entries) if (kept.has(k)) out[k] = kept.get(k);
      // One sentinel stands for every entry that did not fit, at the end.
      if (exhausted && kept.size < entries.length) out["…"] = WITHHELD_BUDGET;
      return { value: out, exhausted };
    }
    return { value, exhausted: false };
  };
  return { args: cap(args).value, truncated };
}
