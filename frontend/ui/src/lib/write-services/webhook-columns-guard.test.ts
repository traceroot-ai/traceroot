/**
 * Guard: the signal webhook's URL and sealed secret may be read or written only
 * by the webhook write service. The project routes and every other UI module
 * must not name those columns, so no response, log or support view can pick
 * them up by accident.
 */
import { describe, expect, it } from "vitest";

const COLUMN =
  /webhookUrl|webhookSecretEncrypted|webhookSecretLast4|webhookEnabled|webhook_url|webhook_enabled|webhook_secret_encrypted|webhook_secret_last4/;
const ALLOWED = new Set([
  "./signal-webhook.ts",
  // An unrelated local variable named webhookUrl: the sign-up Slack hook from the environment.
  "../signup/notify-slack.ts",
]);

// Every UI source file as text, bundled by Vite at test time (no file reads here).
// Test files are excluded by the glob itself, so they are never loaded.
const sources = import.meta.glob(["../../**/*.{ts,tsx}", "!../../**/*.test.{ts,tsx}"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

describe("webhook columns", () => {
  it("are named only by the webhook write service", () => {
    const files = Object.keys(sources);
    expect(files.some((file) => /\.test\.(ts|tsx)$/.test(file))).toBe(false);
    expect(files.length).toBeGreaterThan(500); // the glob really covered the tree
    for (const key of ALLOWED) expect(sources[key], `allowed file ${key} not found`).toBeDefined();
    const offenders = files.filter((file) => !ALLOWED.has(file) && COLUMN.test(sources[file]));
    expect(offenders).toEqual([]);
  });
});
