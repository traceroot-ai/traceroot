import { createHash } from "node:crypto";
import { EMAIL_COLORS, escapeHtml, renderEmailCard } from "./email-card.ts";
import type { AlertCloseReason, AlertSeverity } from "../alerts.ts";

/** Verifies a close already in flight after deletion without placing the address in the audit log. */
export function deletedAlertEmailFingerprint(alertId: string, email: string): string {
  return createHash("sha256")
    .update(JSON.stringify([alertId, email]))
    .digest("hex");
}

export function metricAlertEmail(params: {
  name: string;
  severity: AlertSeverity;
  heading: string;
  context: string;
  detail?: string;
  description: string;
  url: string;
  deleted?: boolean;
}) {
  const { name, severity, heading, context, description, url, deleted } = params;
  const subject = `[${severity}] ${name}`;
  const buttonLabel = deleted ? "View alerts" : "View alert";
  const header = { line1: heading, line2: (params.detail ?? context).toUpperCase() };
  const summary = params.detail ? `${heading} · ${params.detail}` : heading;
  const html = renderEmailCard({
    header,
    title: escapeHtml(name),
    bodyHtml: `<tr><td style="padding:0 40px 8px;color:${EMAIL_COLORS.ink};font-size:14px">${escapeHtml(summary)}</td></tr>
      <tr><td style="padding:0 40px 12px;color:${EMAIL_COLORS.muted};font-size:14px">${escapeHtml(context)}</td></tr>
      <tr><td style="padding:0 40px 20px;color:${EMAIL_COLORS.ink};font-size:16px;line-height:1.55">${escapeHtml(description)}</td></tr>`,
    buttonLabel,
    buttonUrl: escapeHtml(url),
    footerText: "You received this message because email was enabled for this alert rule.",
  });
  return {
    subject,
    html,
    header,
    text: `${subject}\n${summary}\n${context}\n\n${description}\n\n${buttonLabel}: ${url}`,
  };
}

export function metricAlertClosedEmail(params: {
  appBaseUrl: string;
  projectId: string;
  alertId: string;
  name: string;
  actor: string | null;
  reason: AlertCloseReason;
}) {
  const listUrl = `${params.appBaseUrl}/projects/${encodeURIComponent(params.projectId)}/alerts`;
  const deleted = params.reason === "deleted";
  return metricAlertEmail({
    name: params.name,
    severity: "OK",
    heading: "ALERT CLOSED",
    context: `Rule ${params.reason}`,
    description: `Rule ${params.reason}${params.actor ? ` by ${params.actor}` : ""}. The previous alert is closed.`,
    url: deleted ? listUrl : `${listUrl}/${encodeURIComponent(params.alertId)}`,
    deleted,
  });
}
