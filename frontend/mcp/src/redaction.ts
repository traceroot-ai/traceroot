/**
 * Credential redaction for tool results.
 *
 * Trace content is whatever an application recorded: span attributes and
 * metadata routinely carry request headers, client configuration and provider
 * URLs, and with them API keys. A model reading a trace has no use for a
 * credential, and once a key is in its context it can end up anywhere, so every
 * result is passed through this rule before it is returned, whatever `fields`
 * asked for.
 *
 * The rule:
 *
 * - A value under a credential-like KEY is replaced with "[REDACTED]", at any
 *   depth. The key is split into words (snake, kebab, dotted and camel case) and
 *   is a credential when its last word is one of CREDENTIAL_WORDS (password,
 *   secret, authorization, cookie, apikey, …), its last two words are one of
 *   CREDENTIAL_PAIRS (api key, private key, access token, set cookie, …), or it
 *   is a bare or prefixed `token` (auth_token, x-token) that is not a paging
 *   token (next/page/continuation/cursor). Token COUNTS never match: their last
 *   word is `tokens`, `count` or similar (prompt_tokens, llm.usage.total_tokens,
 *   llm.token_count.prompt). Numbers and booleans are never redacted, so a count
 *   or flag under any key survives.
 * - `{key, value}` pairs (an attribute list) are judged by their `key`.
 * - In every string, wherever it sits: a URL's secret query parameters
 *   (SECRET_QUERY_PARAMS) and user:password are redacted, and values that look
 *   like credentials on their own (a `Bearer …` token, `sk-…` provider keys,
 *   PEM private keys, AWS access key ids, GitHub and Slack tokens, JWTs) are
 *   replaced.
 * - In a string that is not parsed as JSON (prose, a log line, a header dump,
 *   truncated JSON, or JSON too long to parse): a credential-named assignment
 *   or colon pair (`API_KEY=…`, `"x-api-key": "…"`, `password: …`) has its
 *   value replaced, and `bearer …` matches in any case.
 * - A string holding a JSON object or array (how OpenTelemetry attributes carry
 *   structured values) is parsed, redacted by the same rule and re-encoded.
 * - A table (`columns` naming each position, `rows` of positional cells, as
 *   run_sql returns) has every cell in a credential-named column redacted, so
 *   `SELECT metadata['api_key']` returns no key.
 * - Anything nested deeper than MAX_DEPTH is replaced whole: a value that deep
 *   is not worth the stack it would take to inspect.
 *
 * Each object that lost a value gets `_redactedKeys` listing the keys, so the
 * model knows something was there and why it cannot see it.
 */

export const REDACTED = "[REDACTED]";

/** Where an object lists the keys whose values were redacted. */
export const REDACTED_KEYS_FIELD = "_redactedKeys";

const CREDENTIAL_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "secret",
  "authorization",
  "cookie",
  "cookies",
  "apikey",
  "credential",
  "credentials",
  "privatekey",
]);

const CREDENTIAL_PAIRS = new Set([
  "api key",
  "private key",
  "secret key",
  "signing key",
  "encryption key",
  "access key",
  "client secret",
  "access token",
  "refresh token",
  "id token",
  "session token",
  "auth token",
  "bearer token",
  "security token",
  "set cookie",
  "api token",
]);

/** Words before `token` that make it a paging cursor, not a credential. */
const PAGING_WORDS = new Set(["next", "page", "continuation", "cursor", "pagination", "prev"]);

/** Query parameters that carry a credential in a URL. */
const SECRET_QUERY_PARAMS = new Set([
  "api_key",
  "apikey",
  "api-key",
  "key",
  "token",
  "access_token",
  "refresh_token",
  "id_token",
  "auth",
  "auth_token",
  "password",
  "secret",
  "client_secret",
  "sig",
  "signature",
  "x-amz-signature",
  "x-amz-credential",
  "x-amz-security-token",
  "code",
]);

/** Values that are credentials whatever key they sit under. */
const SECRET_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  // A bearer token, in any case (`authorization: bearer …`): long, or with a
  // digit, so "Bearer instruments" in prose survives.
  /\bbearer\s+(?:[A-Za-z0-9\-._~+/]{16,}|(?=[A-Za-z\-._~+/]*\d)[A-Za-z0-9\-._~+/]{8,})=*/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
];

// A credential-named assignment or colon pair in free text, as core's
// capture-policy.ts redacts them: `API_KEY=…`, `export DB_PASSWORD='…'`,
// `"x-api-key": "…"`, `password: …`. The pattern takes any name (from the start
// of a run of name characters only, so a long run is scanned once) and the
// replacement keeps the pair unless the name's last `_`- or `-`-separated word
// is key, token, secret, password or credential(s): `monkey=`, `token_count=`
// and `"total_tokens": 3` are left alone.
const NAMED_PAIR_PATTERN = new RegExp(
  String.raw`(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+"?\s*[=:]\s*)` +
    // An already-redacted value first, so it is matched whole and left as it is.
    String.raw`(\[REDACTED\]|"[^"]*"|'[^']*'|[^\s"',}\]&]+)`,
  "g",
);
const SECRET_NAME_END = /(?:^|[_-])(?:key|token|secret|password|passwd|credentials?)$/i;

/** Deepest nesting inspected; anything below is replaced whole. */
const MAX_DEPTH = 256;

// Starts only where a run of scheme characters starts, so a long run with no
// "://" is scanned once rather than once per position.
const URL_PATTERN = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi;

/** Longest string parsed as embedded JSON; longer ones only get the pattern pass. */
const MAX_EMBEDDED_JSON_CHARS = 200_000;

/** The words of a key: `llm.usage.prompt_tokens` → [llm, usage, prompt, tokens]. */
function words(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");
}

/** Whether a key names a credential, per the rule above. */
export function isCredentialKey(key: string): boolean {
  const parts = words(key);
  const last = parts.at(-1);
  if (last === undefined) return false;
  if (CREDENTIAL_WORDS.has(last)) return true;
  if (parts.length >= 2 && CREDENTIAL_PAIRS.has(`${parts.at(-2)} ${last}`)) return true;
  if (last === "token") {
    const before = parts.at(-2);
    return before === undefined || !PAGING_WORDS.has(before);
  }
  return false;
}

/** Counts what a redaction pass removed. */
export interface RedactionTally {
  redactions: number;
}

/** Redact `value` by the rule above, counting into `tally`. Returns a new value. */
export function redactCredentials(
  value: unknown,
  tally: RedactionTally = { redactions: 0 },
): unknown {
  return redactValue(value, tally, 0).value;
}

interface Redacted {
  value: unknown;
  changed: boolean;
}

function redactValue(value: unknown, tally: RedactionTally, depth: number): Redacted {
  if (typeof value === "string") {
    return redactString(value, tally, depth);
  }
  if (depth >= MAX_DEPTH && typeof value === "object" && value !== null) {
    tally.redactions++;
    return { value: REDACTED, changed: true };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const result = redactValue(item, tally, depth + 1);
      changed ||= result.changed;
      return result.value;
    });
    return { value: changed ? items : value, changed };
  }
  if (typeof value === "object" && value !== null) {
    return redactObject(value as Record<string, unknown>, tally, depth);
  }
  return { value, changed: false };
}

function redactObject(
  object: Record<string, unknown>,
  tally: RedactionTally,
  depth: number,
): Redacted {
  const table = redactTable(object, tally);
  if (table) object = table;
  const out: Record<string, unknown> = {};
  const redactedKeys: string[] = [];
  let changed = false;
  // An attribute-list entry: the credential is named by `key`, held in `value`.
  const pairKey =
    typeof object.key === "string" && "value" in object && isCredentialKey(object.key)
      ? object.key
      : undefined;
  for (const [key, item] of Object.entries(object)) {
    if (
      (isCredentialKey(key) || (pairKey !== undefined && key === "value")) &&
      isSecretCarrier(item)
    ) {
      out[key] = REDACTED;
      redactedKeys.push(pairKey !== undefined && key === "value" ? pairKey : key);
      tally.redactions++;
      changed = true;
      continue;
    }
    const result = redactValue(item, tally, depth + 1);
    if (result.changed) {
      changed = true;
      if (typeof item === "string") redactedKeys.push(key);
    }
    out[key] = result.value;
  }
  if (table) changed = true;
  if (!changed) return { value: object, changed: false };
  if (redactedKeys.length > 0 && !(REDACTED_KEYS_FIELD in object)) {
    out[REDACTED_KEYS_FIELD] = redactedKeys;
  }
  return { value: out, changed: true };
}

/**
 * A table whose rows are positional (run_sql's `columns` + `rows`): a cell has
 * no key of its own, so it is judged by its column's name. Returns a copy with
 * those cells redacted, or undefined when there is nothing to redact.
 */
function redactTable(
  object: Record<string, unknown>,
  tally: RedactionTally,
): Record<string, unknown> | undefined {
  const { columns, rows } = object;
  if (!Array.isArray(columns) || !Array.isArray(rows)) return undefined;
  const secret = columns.flatMap((column, index) => {
    const name = (column as { name?: unknown } | null)?.name;
    return typeof name === "string" && isCredentialKey(name) ? [index] : [];
  });
  if (secret.length === 0) return undefined;
  let changed = false;
  const redactedRows = rows.map((row) => {
    if (!Array.isArray(row)) return row;
    const cells = [...row];
    for (const index of secret) {
      if (isSecretCarrier(cells[index])) {
        cells[index] = REDACTED;
        tally.redactions++;
        changed = true;
      }
    }
    return cells;
  });
  return changed ? { ...object, rows: redactedRows } : undefined;
}

/** A count, flag or empty value carries no secret; anything else under a credential key does. */
function isSecretCarrier(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "number" || typeof value === "boolean") return false;
  if (typeof value === "string") return value !== "" && value !== REDACTED;
  return true;
}

function redactString(text: string, tally: RedactionTally, depth: number): Redacted {
  const embedded = redactEmbeddedJson(text, tally, depth);
  if (embedded) return embedded;
  let out = text.replace(URL_PATTERN, (url) => redactUrl(url, tally));
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match) => {
      tally.redactions++;
      const bearer = /^bearer\s/i.exec(match);
      return bearer ? `${match.slice(0, 6)} ${REDACTED}` : REDACTED;
    });
  }
  out = out.replace(NAMED_PAIR_PATTERN, (match, kept: string, secret: string) => {
    const name = kept.replace(/"?\s*[=:]\s*$/, "");
    if (!SECRET_NAME_END.test(name) || secret === REDACTED) return match;
    tally.redactions++;
    const quote = /^["']/.exec(secret)?.[0] ?? "";
    return `${kept}${quote}${REDACTED}${quote}`;
  });
  return out === text ? { value: text, changed: false } : { value: out, changed: true };
}

/** A string that is a JSON object or array, redacted inside and re-encoded. */
function redactEmbeddedJson(
  text: string,
  tally: RedactionTally,
  depth: number,
): Redacted | undefined {
  const trimmed = text.trimStart();
  if (
    !(trimmed.startsWith("{") || trimmed.startsWith("[")) ||
    text.length > MAX_EMBEDDED_JSON_CHARS
  ) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const result = redactValue(parsed, tally, depth + 1);
  return result.changed
    ? { value: JSON.stringify(result.value), changed: true }
    : { value: text, changed: false };
}

/**
 * A URL with its secret query parameters and any user:password redacted. Done
 * on the text, not through URL parsing, so the rest of the URL reads exactly as
 * it was recorded.
 */
function redactUrl(url: string, tally: RedactionTally): string {
  let out = url.replace(
    /^([a-z][a-z0-9+.-]*:\/\/[^/?#@:]*):([^/?#@]+)@/i,
    (match, head: string, password: string) => {
      if (password === REDACTED) return match;
      tally.redactions++;
      return `${head}:${REDACTED}@`;
    },
  );
  out = out.replace(
    /([?&])([^=&#]+)=([^&#]*)/g,
    (match, separator: string, name: string, value: string) => {
      if (
        value === "" ||
        value === REDACTED ||
        !SECRET_QUERY_PARAMS.has(safeDecode(name).toLowerCase())
      ) {
        return match;
      }
      tally.redactions++;
      return `${separator}${name}=${REDACTED}`;
    },
  );
  return out;
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
