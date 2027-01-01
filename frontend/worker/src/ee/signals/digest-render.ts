import {
  type EmailHeader,
  EMAIL_COLORS as C,
  emailHeaderLines,
  escapeHtml,
  renderEmailCard,
} from "@traceroot/core";
import { signalDeepLinkPath } from "@traceroot/core/signals";
import { escapeMrkdwn, truncate, truncateEscaped } from "@traceroot/slack";
import type { DigestItem } from "./digest.js";

const APP_BASE_URL = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";

// Slack rejects a message with more than 50 blocks: header, one heading per
// section (two), the footer and a divider leave 45 for signal lines.
const MAX_SLACK_LINES = 45;
// Gmail clips a message over about 102 KB; like the detector digest, an email
// lists at most this many signals and counts the rest.
const MAX_EMAIL_ROWS = 45;
// Titles are model-written from detector output; bound them for one line.
const TITLE_CAP = 200;
// The summary is the signal's "covers" criteria; a few lines of it at most.
const SUMMARY_CAP = 300;

const SECTIONS = [
  { kind: "new", heading: "New" },
  { kind: "reopened", heading: "Reopened" },
] as const;

/** Link to the signal, opened on the Signals page. */
export function signalUrl(projectId: string, item: Pick<DigestItem, "signalId">): string {
  return `${APP_BASE_URL}${signalDeepLinkPath(projectId, item.signalId)}`;
}

function hitsText(item: DigestItem): string {
  return `${item.hitCount} ${item.hitCount === 1 ? "hit" : "hits"}`;
}

/** " · in 9c1e4f2" for a signal a new version reopened, shortening a full SHA as git does. */
function reopenedRefText(item: DigestItem): string {
  const ref = item.reopenedRef;
  if (!ref) return "";
  return ` · in ${/^[0-9a-f]{40,64}$/i.test(ref) ? ref.slice(0, 7) : truncate(ref, 64)}`;
}

/** The summary for an email line, bounded with an ellipsis; null when there is none. */
function summaryText(item: DigestItem): string | null {
  const summary = item.summary.trim();
  if (!summary) return null;
  return summary.length > SUMMARY_CAP ? `${summary.slice(0, SUMMARY_CAP - 1)}…` : summary;
}

export function digestHeadline(items: readonly DigestItem[], projectName: string): string {
  const parts = SECTIONS.map(({ kind, heading }) => {
    const n = items.filter((i) => i.kind === kind).length;
    return n ? `${n} ${heading.toLowerCase()}` : null;
  }).filter(Boolean);
  return `Signals in ${projectName}: ${parts.join(", ")}`;
}

/** Slack blocks: one section per kind, one line per signal. Model-written text is escaped. */
export function buildSignalDigestBlocks(params: {
  projectId: string;
  projectName: string;
  items: readonly DigestItem[];
}): unknown[] {
  const blocks: unknown[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: truncate(digestHeadline(params.items, params.projectName), 150),
      },
    },
  ];
  let lines = 0;
  let omitted = 0;
  for (const { kind, heading } of SECTIONS) {
    const section = params.items.filter((i) => i.kind === kind);
    if (section.length === 0) continue;
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*${heading}*` } });
    for (const item of section) {
      if (lines >= MAX_SLACK_LINES) {
        omitted++;
        continue;
      }
      lines++;
      const title = truncateEscaped(escapeMrkdwn(item.title), TITLE_CAP);
      const detector = truncateEscaped(escapeMrkdwn(item.detectorName), TITLE_CAP);
      const summary = item.summary.trim();
      const text =
        `*<${signalUrl(params.projectId, item)}|${title}>* · ${detector} · ${hitsText(item)}` +
        escapeMrkdwn(reopenedRefText(item)) +
        (summary ? `\n>${truncateEscaped(escapeMrkdwn(summary), SUMMARY_CAP)}` : "");
      blocks.push({ type: "section", text: { type: "mrkdwn", text: truncate(text) } });
    }
  }
  if (omitted > 0) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `+${omitted} more signal${omitted === 1 ? "" : "s"}` }],
    });
  }
  blocks.push({ type: "divider" });
  return blocks;
}

/** Email subject, text and HTML for the same digest. */
export function buildSignalDigestEmail(params: {
  projectId: string;
  projectName: string;
  items: readonly DigestItem[];
}): { subject: string; text: string; html: string; header: EmailHeader } {
  const headline = digestHeadline(params.items, params.projectName);
  const text: string[] = [headline, ""];
  const htmlSections: string[] = [];
  let listed = 0;
  let omitted = 0;
  for (const { kind, heading } of SECTIONS) {
    const all = params.items.filter((i) => i.kind === kind);
    const section = all.slice(0, Math.max(0, MAX_EMAIL_ROWS - listed));
    listed += section.length;
    omitted += all.length - section.length;
    if (section.length === 0) continue;
    text.push(`${heading}:`);
    const rows = section.map((item) => {
      const summary = summaryText(item);
      const title = item.title.slice(0, TITLE_CAP);
      text.push(`- ${title} · ${item.detectorName} · ${hitsText(item)}${reopenedRefText(item)}`);
      if (summary) text.push(`  ${summary}`);
      text.push(`  ${signalUrl(params.projectId, item)}`);
      return (
        `<p style="margin: 6px 0; color: ${C.ink}; font-size: 14px; line-height: 1.6;">` +
        `<a href="${signalUrl(params.projectId, item)}" style="color: ${C.ink}; font-weight: 600; text-decoration: none;">${escapeHtml(title)}</a>` +
        ` <span style="color: ${C.muted};">· ${escapeHtml(item.detectorName)} · ${escapeHtml(hitsText(item) + reopenedRefText(item))}</span>` +
        (summary ? `<br/><span style="color: ${C.muted};">${escapeHtml(summary)}</span>` : "") +
        `</p>`
      );
    });
    text.push("");
    htmlSections.push(
      `<p style="margin: 12px 0 4px 0; color: ${C.ink}; font-size: 13px; font-weight: 600;">${heading}</p>` +
        rows.join("\n"),
    );
  }
  if (omitted > 0) {
    const more = `+${omitted} more signal${omitted === 1 ? "" : "s"}`;
    text.push(more, "");
    htmlSections.push(
      `<p style="margin: 12px 0 0 0; color: ${C.muted}; font-size: 13px;">${more}</p>`,
    );
  }
  const footerSentence = `You are receiving this because signal notifications are on for the ${params.projectName} project on traceroot.`;
  const manageUrl = `${APP_BASE_URL}/projects/${encodeURIComponent(params.projectId)}/settings/notifications`;
  text.push(footerSentence, `Manage notifications: ${manageUrl}`);
  // Every item counts, including those past the rows the email lists.
  const header = emailHeaderLines.signals(
    params.items.filter((i) => i.kind === "new").length,
    params.items.filter((i) => i.kind === "reopened").length,
  );
  const html = renderEmailCard({
    header,
    title: "Signals update",
    bodyHtml: `
      <tr>
        <td style="padding: 0 40px 16px 40px;">
          <p style="margin: 0; color: ${C.ink}; font-size: 15px; line-height: 1.6;">${escapeHtml(headline)}</p>
        </td>
      </tr>
      <tr>
        <td style="padding: 0 40px 32px 40px;">
          <table cellpadding="0" cellspacing="0" border="0" width="100%" style="border: 1px solid ${C.border}; border-radius: 6px; border-collapse: separate;">
            <tr><td style="padding: 8px 16px 12px 16px;">
${htmlSections.join("\n")}
            </td></tr>
          </table>
        </td>
      </tr>`,
    buttonLabel: "View signals",
    buttonUrl: `${APP_BASE_URL}/projects/${encodeURIComponent(params.projectId)}/signals`,
    footerText: `${escapeHtml(footerSentence)} <a href="${escapeHtml(manageUrl)}" style="color: ${C.muted}; text-decoration: underline;">Manage notifications</a>`,
  });
  return { subject: `[traceroot] ${headline}`, text: text.join("\n"), html, header };
}
