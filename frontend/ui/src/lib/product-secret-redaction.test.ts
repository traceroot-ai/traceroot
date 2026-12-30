import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { redactSecrets } from "@traceroot/core/capture-policy";
import { generateWebhookSecret } from "@traceroot/core/signal-webhook";
import { describe, expect, it } from "vitest";

import { generateApiKey } from "./api-keys";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

function pythonBin(): string {
  const candidates = [
    process.env.TRACEROOT_PYTHON,
    path.join(REPO, ".venv/bin/python"),
    "python3.12",
    "python3.11",
    "python3",
  ].filter((candidate): candidate is string => !!candidate);

  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["-c", "from shared.secret_redaction import redact_text"], {
      cwd: REPO,
      env: { ...process.env, PYTHONPATH: path.join(REPO, "backend") },
      encoding: "utf8",
    });
    if (probe.status === 0) return candidate;
  }
  throw new Error("no Python that can import shared.secret_redaction");
}

function ingestRedact(text: string): string {
  const result = spawnSync(
    pythonBin(),
    [
      "-c",
      "import sys; from shared.secret_redaction import redact_text; sys.stdout.write(redact_text(sys.argv[1])[0])",
      text,
    ],
    {
      cwd: REPO,
      env: { ...process.env, PYTHONPATH: path.join(REPO, "backend") },
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    throw new Error(result.stderr || `ingest redaction exited ${result.status}`);
  }
  return result.stdout;
}

describe("product-generated secrets through both redactors", () => {
  it("masks a webhook secret from generateWebhookSecret", () => {
    const secret = generateWebhookSecret();
    expect(secret).toMatch(/^trwhsec_[0-9a-f]{64}$/);
    expect(redactSecrets(secret)).toBe("trwhsec_[REDACTED]");
    expect(ingestRedact(secret)).toBe("trwhsec_[REDACTED]");
  });

  it("masks an API key from generateApiKey", () => {
    const key = generateApiKey();
    expect(key).toMatch(/^tr-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(redactSecrets(key)).toBe("tr-[REDACTED]");
    expect(ingestRedact(key)).toBe("tr-[REDACTED]");
  });

  it("leaves a workspace invite id unchanged", () => {
    // Invites are crypto.randomUUID() with no prefix. Masking that shape would
    // also blank ordinary trace and project ids.
    const inviteId = randomUUID();
    expect(inviteId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(redactSecrets(inviteId)).toBe(inviteId);
    expect(ingestRedact(inviteId)).toBe(inviteId);
    expect(redactSecrets(`/invites/${inviteId}`)).toBe(`/invites/${inviteId}`);
    expect(ingestRedact(`/invites/${inviteId}`)).toBe(`/invites/${inviteId}`);
  });
});
