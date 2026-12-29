import assert from "node:assert/strict";
import ts from "typescript";
import type { AlertCloseReason, AlertSeverity, UsageMeter } from "@traceroot/core";
import type { FollowUp } from "../../ui/src/lib/lifecycle/follow-up.ts";
import type { WelcomeVariant } from "../../ui/src/lib/email/welcome/founder-copy.ts";

// A new discriminant in the app requires a corresponding capture in this table.
type Sample =
  | `first-look-${import("@traceroot/core/loops/pure").FirstLookCopyVariant}`
  | `welcome-${WelcomeVariant | "self-hosted"}`
  | FollowUp
  | "invite"
  | "reset"
  | "verify-email"
  | "signals"
  | "detector"
  | `${"warning" | "blocked"}-${UsageMeter}`
  | `metric-${Exclude<AlertSeverity, "UNKNOWN">}`
  | `metric-closed-${AlertCloseReason}`;

const cases = {
  "first-look-findings": "smtp",
  "first-look-healthy": "smtp",
  "first-look-neutral": "smtp",
  "welcome-generic": "resend",
  "welcome-exploring": "resend",
  "welcome-self-hosted": "resend",
  setup_help: "resend",
  connect_slack_github: "resend",
  first_eval: "resend",
  first_loop: "resend",
  last_note: "resend",
  invite: "smtp",
  reset: "smtp",
  "verify-email": "resend",
  signals: "smtp",
  detector: "smtp",
  "warning-events": "smtp",
  "warning-detector": "smtp",
  "warning-rca": "smtp",
  "blocked-events": "smtp",
  "blocked-detector": "smtp",
  "blocked-rca": "smtp",
  "metric-OK": "smtp",
  "metric-ALERT": "smtp",
  "metric-NO_DATA": "smtp",
  "metric-closed-deleted": "smtp",
  "metric-closed-edited": "smtp",
  "metric-closed-resumed": "smtp",
} satisfies Record<Sample, "resend" | "smtp">;

// The public builders, their shared templates, and the actual dispatch calls.
// Keep an example fixture for each so no new sender silently bypasses this suite.
const senders = {
  "worker/src/loops/first-look-email-render.ts#buildFirstLookEmail": "first-look-findings",
  "worker/src/loops/first-look-email.ts#deliver": "first-look-findings",
  "worker/src/loops/first-look-email.ts#sendFirstLookEmail": "first-look-findings",
  "ui/src/lib/email/founder-email.ts#renderFounderEmail": "welcome-generic",
  "ui/src/lib/email/welcome/render.ts#renderWelcome": "welcome-self-hosted",
  "ui/src/lib/email/welcome/send-welcome-email.ts#sendWelcomeEmail": "welcome-exploring",
  "ui/src/lib/email/follow-up/render.ts#renderFollowUp": "setup_help",
  "ui/src/lib/lifecycle/follow-up-job.ts#sendFollowUp": "last_note",
  "ui/src/lib/email/send-password-reset-email.ts#sendPasswordResetEmail": "reset",
  "ui/src/lib/signup/verification-email.ts#renderVerificationEmail": "verify-email",
  "ui/src/lib/signup/verification-email.ts#sendVerificationEmail": "verify-email",
  "ui/src/lib/email/send-invite-email.ts#sendInviteEmail": "invite",
  "ui/src/lib/email/send-invite-email.ts#buildHtmlEmail": "invite",
  "ui/src/lib/email/send-invite-email.ts#buildTextEmail": "invite",
  "ui/src/lib/alerts/post-deleted-close.ts#postDeletedAlertClose": "metric-closed-deleted",
  "worker/src/notifications/alert-slack.ts#sendAlertNotification": "metric-ALERT",
  "worker/src/notifications/alert-slack.ts#sendAlertClose": "metric-closed-edited",
  "worker/src/notifications/alert-slack.ts#prepareCloseEmail": "metric-closed-resumed",
  "worker/src/notifications/alert-slack.ts#sendMetricEmail": "metric-ALERT",
  "worker/src/notifications/email.ts#sendDigestAlertEmail": "detector",
  "worker/src/notifications/email.ts#sendUsageQuotaEmail": "warning-events",
  "worker/src/notifications/email.ts#buildUsageQuotaHtml": "blocked-events",
  "worker/src/ee/signals/digest-render.ts#buildSignalDigestEmail": "signals",
  "worker/src/ee/signals/digest.ts#flushSignalDigest": "signals",
  "packages/core/src/lib/metric-alert-email.ts#metricAlertClosedEmail": "metric-closed-resumed",
  "packages/core/src/lib/email/resend.ts#sendEmail": "welcome-generic",
  "packages/core/src/lib/metric-alert-email.ts#metricAlertEmail": "metric-OK",
  "packages/core/src/lib/email/send-once.ts#sendOnce": "first_eval",
  "packages/core/src/lib/email/smtp.ts#prepareSmtpEmail": "metric-ALERT",
  "packages/core/src/lib/email/smtp.ts#sendEmail": "signals",
  "packages/core/src/lib/email-card.ts#renderEmailCard": "detector",
  "packages/core/src/lib/email-header.ts#renderEmailHeaderTable": "welcome-generic",
} satisfies Record<string, Sample>;

function discover() {
  const calls =
    /\b(sendMail|sendEmail|prepareSmtpEmail|sendMetricEmail|sendOnce|renderEmailCard|renderEmailHeaderRow|renderEmailHeaderTable|renderFounderEmail|metricAlertEmail|metricAlertClosedEmail|buildSignalDigestEmail)\b/;
  const template = /\b(?:build|send|render)\w*Email\b/;
  const found = new Set<string>();
  for (const file of ts.sys.readDirectory(
    ".",
    [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs"],
    ["**/node_modules/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/*.d.ts"],
    ["ui/src/**/*", "worker/src/**/*", "packages/*/src/**/*", "ee/*/src/**/*"],
  )) {
    const source = ts.sys.readFile(file);
    if (!source || !(calls.test(source) || template.test(source))) continue;
    const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
    const aliases = new Set<string>();
    const visit = (node: ts.Node, owner: string) => {
      if (ts.isImportSpecifier(node) && node.propertyName && calls.test(node.propertyName.text))
        aliases.add(node.name.text);
      if (ts.isFunctionDeclaration(node) && node.name) {
        owner = node.name.text;
        if (template.test(owner)) found.add(file + "#" + owner);
      }
      if (
        ts.isVariableDeclaration(node) &&
        node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) {
        owner = node.name.getText(tree);
        if (template.test(owner)) found.add(file + "#" + owner);
      }
      if (ts.isCallExpression(node)) {
        const fn = node.expression;
        const name = ts.isIdentifier(fn)
          ? fn.text
          : ts.isPropertyAccessExpression(fn)
            ? fn.name.text
            : "";
        if (calls.test(name) || aliases.has(name)) found.add(file + "#" + owner);
      }
      ts.forEachChild(node, (child) => visit(child, owner));
    };
    visit(tree, "top-level");
  }
  return [...found].sort();
}
export function checkCoverage(samples: { id: string; transport: string }[]) {
  assert.deepEqual(
    Object.fromEntries(samples.map((s) => [s.id, s.transport])),
    cases,
    "Unexpected product email coverage",
  );
  assert.deepEqual(
    discover(),
    Object.keys(senders).sort(),
    "Register the sender and add a rendered fixture",
  );
}
