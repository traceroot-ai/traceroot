/**
 * The credential corpus shared with the ingest-side redactor
 * (`backend/shared/secret_redaction.py`). The two sides cannot share regexes
 * (this one uses JS-only features such as variable-width lookbehind), so they
 * share cases instead: a format added to one side only fails here or in the
 * backend's tests, rather than drifting silently.
 *
 * Positives are checked only for absence of the raw secret: the read side
 * replaces in its own shape (it keeps different prefixes, and its name-based
 * rules — `API_KEY=…`, `?key=…` — blank more than the ingest side does).
 * Negatives (`secret: null`) must come back unchanged, and JSON inputs must
 * still parse after redaction, as on the ingest side. Where the read side
 * knowingly differs, the case is listed below by id: a new divergence fails,
 * and a fixed one fails until it is removed from the list.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { redactSecrets } from "../lib/capture-policy.ts";

interface CredentialCase {
  id: string;
  input: string;
  expected_ingest: string;
  secret: string | null;
}

const CORPUS = fileURLToPath(
  new URL("../../../../../tests/fixtures/credential_cases.json", import.meta.url),
);
const { cases } = JSON.parse(readFileSync(CORPUS, "utf8")) as { cases: CredentialCase[] };
const positives = cases.filter((c): c is CredentialCase & { secret: string } => c.secret !== null);
const negatives = cases.filter((c) => c.secret === null);
const parses = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};
const jsonCases = cases.filter((c) => parses(c.input));

// Negatives the read side redacts although the ingest side keeps them: it is
// more aggressive by design (no digit or length checks, looser boundaries).
const NEGATIVES_READ_SIDE_REDACTS: ReadonlySet<string> = new Set([
  "negative/prose_bearer", // headerless `Bearer <word>` needs no digit here
  "negative/xoxo_word", // Slack prefix needs no leading digit here
  "negative/github_pat_identifier", // no minimum body shape here
  "negative/sklearn_long_identifier", // `sk-` needs no 32-alnum run here
  "negative/bearer_across_newlines", // `\s+` after `Bearer` spans newlines here
  "negative/aws_after_path_slash", // `/` counts as a left boundary here
]);
// JSON inputs whose redaction no longer parses: an unterminated PEM block runs
// to the end of the text here, taking the closing quotes and braces with it.
const JSON_READ_SIDE_BREAKS: ReadonlySet<string> = new Set([
  "private_key/unterminated_json",
  "private_key/unterminated_json_in_json",
  "private_key/escaped_quote_double_encoded",
]);

describe("redactSecrets against the shared credential corpus", () => {
  it("masks the whole password in a connection URL over one KiB", () => {
    const url = `postgres://app:${"example".repeat(250)}@db.local/app`;
    expect(redactSecrets(url)).toBe("postgres://app:[REDACTED]@db.local/app");
  });

  // Read-side named fields additionally withhold their entire value.
  const namedFieldOutputs: Record<string, string> = {
    "url_password/env_assignment": "API_KEY=[REDACTED]",
    "url_password/query_param": "https://h.example/p?key=[REDACTED]&x=1",
  };
  it.each(positives.filter((c) => c.id.startsWith("url_password/")).map((c) => [c.id, c] as const))(
    "%s: preserves the surrounding fields",
    (_id, c) => {
      expect(redactSecrets(c.input)).toBe(namedFieldOutputs[c.id] ?? c.expected_ingest);
    },
  );

  it("loads a non-trivial corpus", () => {
    expect(positives.length).toBeGreaterThan(50);
    expect(negatives.length).toBeGreaterThan(20);
    expect(jsonCases.length).toBeGreaterThan(50);
  });

  it("lists known divergences by ids the corpus still has", () => {
    const negativeIds = new Set(negatives.map((c) => c.id));
    const jsonIds = new Set(jsonCases.map((c) => c.id));
    expect([...NEGATIVES_READ_SIDE_REDACTS].filter((id) => !negativeIds.has(id))).toEqual([]);
    expect([...JSON_READ_SIDE_BREAKS].filter((id) => !jsonIds.has(id))).toEqual([]);
  });

  it.each(positives.map((c) => [c.id, c] as const))("%s: the raw secret is gone", (_id, c) => {
    expect(redactSecrets(c.input)).not.toContain(c.secret);
  });

  it.each(negatives.map((c) => [c.id, c] as const))("%s: comes back unchanged", (id, c) => {
    const out = redactSecrets(c.input);
    if (NEGATIVES_READ_SIDE_REDACTS.has(id)) {
      expect(out, "fixed on the read side: remove it from the list").not.toBe(c.input);
    } else {
      expect(out).toBe(c.input);
    }
  });

  it.each(jsonCases.map((c) => [c.id, c] as const))("%s: still parses as JSON", (id, c) => {
    const ok = parses(redactSecrets(c.input));
    expect(ok, JSON_READ_SIDE_BREAKS.has(id) ? "fixed: remove it from the list" : "").toBe(
      !JSON_READ_SIDE_BREAKS.has(id),
    );
  });
});
