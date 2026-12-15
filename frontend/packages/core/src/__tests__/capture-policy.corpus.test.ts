/**
 * The credential corpus shared with the ingest-side redactor
 * (`backend/shared/secret_redaction.py`). The two sides cannot share regexes
 * (this one uses JS-only features such as variable-width lookbehind), so they
 * share cases instead: a format added to one side only fails here or in the
 * backend's tests, rather than drifting silently.
 *
 * Only the positives are checked here, and only for absence of the raw secret:
 * the read side replaces in its own shape (it keeps different prefixes, and its
 * name-based rules — `API_KEY=…`, `?key=…` — blank more than the ingest side
 * does). For the same reason the negatives (`secret: null`) are not asserted:
 * the read side is intentionally more aggressive and may legitimately redact
 * text the ingest side must keep verbatim.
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

describe("redactSecrets against the shared credential corpus", () => {
  it("loads a non-trivial corpus", () => {
    expect(positives.length).toBeGreaterThan(50);
  });

  it.each(positives.map((c) => [c.id, c] as const))("%s: the raw secret is gone", (_id, c) => {
    expect(redactSecrets(c.input)).not.toContain(c.secret);
  });
});
