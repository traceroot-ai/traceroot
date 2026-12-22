import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emailHeaderLines as lines, type EmailHeader } from "../email-header.ts";

// Stock Resend campaigns have a finite set of headers. The same input must
// reference the same bytes even across workers with different fonts or CPUs.
export const fixedHeaders = {
  welcome: lines.welcome("generic"),
  exploring: lines.welcome("exploring"),
  self_hosted: lines.selfHostedWelcome(),
  setup_help: lines.followUp("setup_help"),
  last_note: lines.followUp("last_note"),
  connect_slack_github: lines.followUp("connect_slack_github"),
  first_eval: lines.followUp("first_eval"),
  first_loop: lines.followUp("first_loop"),
  first_loop_result: lines.firstLookResults(),
};

export const emailAssets =
  process.env.TRACEROOT_EMAIL_ASSETS ??
  join(dirname(fileURLToPath(import.meta.url)), "../../../email-assets");

export function fixedHeaderPath(header: EmailHeader): string | undefined {
  const match = Object.entries(fixedHeaders).find(
    ([, fixed]) =>
      fixed.line1 === header.line1 &&
      fixed.line2 === header.line2 &&
      fixed.kind === header.kind &&
      fixed.tone === header.tone,
  );
  if (!match) return;
  const [name, lines] = match;
  // A copy change must ship its matching artwork.
  const digest = createHash("sha256").update(JSON.stringify(lines)).digest("hex").slice(0, 12);
  return join(emailAssets, name + "-" + digest + ".png");
}
