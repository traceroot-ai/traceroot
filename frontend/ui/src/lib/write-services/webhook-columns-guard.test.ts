/**
 * Guard: the signal webhook's URL and sealed secret may be read or written only
 * by the webhook write service. The project routes and every other UI module
 * must not name those columns, so no response, log or support view can pick
 * them up by accident.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const SRC = path.resolve(__dirname, "../..");
const COLUMN =
  /webhookUrl|webhookSecretEncrypted|webhookSecretLast4|webhookEnabled|webhook_url|webhook_enabled|webhook_secret_encrypted|webhook_secret_last4/;
const ALLOWED = new Set([
  "lib/write-services/signal-webhook.ts",
  // An unrelated local variable named webhookUrl: the sign-up Slack hook from the environment.
  "lib/signup/notify-slack.ts",
]);

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

describe("webhook columns", () => {
  it("are named only by the webhook write service", () => {
    const offenders = sourceFiles(SRC)
      .map((file) => path.relative(SRC, file).split(path.sep).join("/"))
      .filter((rel) => !ALLOWED.has(rel))
      .filter((rel) => COLUMN.test(fs.readFileSync(path.join(SRC, rel), "utf8")));
    expect(offenders).toEqual([]);
  });
});
