// Message-specific facts stay in text until the server prepares a single inline image.
// HTML previews, custom branding and rendering failures use the wrapping text row.
import {
  EMAIL_COLORS,
  EMAIL_STOCK_LOGOS,
  emailLogo,
  emailLogoImg,
  escapeHtml,
} from "./email-card.ts";
import type { EmailLogo } from "./email-card.ts";
import { WIDE_CHARACTER } from "./email-header-wide.ts";

const MONO =
  "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', 'Courier New', monospace";

/** Line 1 fits 18 monospace cells, line 2 30. */
export const EMAIL_HEADER_LINE1_MAX = 18;
export const EMAIL_HEADER_LINE2_MAX = 30;

/** Red only for a usage limit that has been hit; every other email is teal. */
export type EmailHeaderTone = "teal" | "red";

export interface EmailHeader {
  line1: string;
  line2: string;
  tone?: EmailHeaderTone;
  kind?: "signals";
}

/** Monospace cells a line takes. */
export function emailHeaderWidth(s: string): number {
  let cells = 0;
  for (const ch of s) cells += WIDE_CHARACTER.test(ch) ? 2 : 1;
  return cells;
}

/** Collapse spaces, upper-case, and cut to `cells` with an ellipsis. Escape after this, never before. */
export function fitEmailHeaderLine(s: string, cells: number): string {
  const out = s.split(/\s+/).filter(Boolean).join(" ").toUpperCase();
  if (emailHeaderWidth(out) <= cells) return out;
  let prefix = "";
  let remaining = cells - 1;
  for (const { segment } of new Intl.Segmenter("und", { granularity: "grapheme" }).segment(out)) {
    remaining -= emailHeaderWidth(segment);
    if (remaining < 0) break;
    prefix += segment;
  }
  return prefix.trimEnd() + "…";
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** The two lines of each email (see the handoff's examples table). */
export const emailHeaderLines = {
  /** Every item in the digest, including those past the rows the email lists. */
  signals(newCount: number, reopened: number): EmailHeader {
    const n = newCount + reopened;
    const parts = [newCount ? `${newCount} NEW` : "", reopened ? `${reopened} REOPENED` : ""];
    return {
      kind: "signals",
      line1: `${n} ${plural(n, "SIGNAL", "SIGNALS")} OPEN`,
      line2: parts.filter(Boolean).join(" · "),
    };
  },
  /** `total`, `entries.length` and the alert window (`windowEnd - windowStart`). */
  detector(total: number, detectors: number, windowMs: number): EmailHeader {
    const minutes = Math.round(windowMs / 60_000);
    let window: string;
    if (minutes < 60) window = `${minutes} MIN`;
    else {
      const hours = Math.floor(minutes / 60);
      window = `${hours} ${plural(hours, "HOUR", "HOURS")}`;
    }
    return {
      line1: `${total} NEW ${plural(total, "FINDING", "FINDINGS")}`,
      line2: `${detectors} ${plural(detectors, "DETECTOR", "DETECTORS")} · LAST ${window}`,
    };
  },
  /** The workspace gets whatever room the role leaves in line 2. */
  invite(workspaceName: string, role: string): EmailHeader {
    const r = role.toUpperCase();
    const tail = ` AS ${"AEIOU".includes(r[0] ?? "") ? "AN" : "A"} ${r}`;
    const room = EMAIL_HEADER_LINE2_MAX - emailHeaderWidth("JOIN ") - emailHeaderWidth(tail);
    return {
      line1: "YOU ARE INVITED",
      line2: `JOIN ${fitEmailHeaderLine(workspaceName, room)}${tail}`,
    };
  },
  /** Repeats the body's "The link expires in 1 hour"; change both together. */
  reset(): EmailHeader {
    return { line1: "RESET PASSWORD", line2: "LINK EXPIRES IN 1 HOUR" };
  },
  /** `pctStr` is sendUsageQuotaEmail's own, so the header and the body show the same percent. */
  usage(
    kind: "warning" | "blocked",
    meter: "events" | "rca" | "detector",
    pctStr: string,
  ): EmailHeader {
    if (kind === "warning") {
      const word = { events: "EVENTS", rca: "RCA RUNS", detector: "SCANS" }[meter];
      const willPause = {
        events: "INGESTION PAUSES AT 100%",
        rca: "ROOT-CAUSE RUNS PAUSE AT 100%",
        detector: "DETECTOR SCANS PAUSE AT 100%",
      }[meter];
      return { line1: `${pctStr} ${word} USED`, line2: willPause };
    }
    return {
      line1: { events: "EVENT LIMIT HIT", rca: "RCA LIMIT HIT", detector: "SCAN LIMIT HIT" }[meter],
      line2: {
        events: "INGESTION IS PAUSED",
        rca: "ROOT-CAUSE ANALYSIS IS PAUSED",
        detector: "DETECTOR SCANS ARE PAUSED",
      }[meter],
      tone: "red",
    };
  },
  welcome(variant: "generic" | "exploring"): EmailHeader {
    return variant === "exploring"
      ? { line1: "HELLO", line2: "EXPLORE THE DEMO PROJECT" }
      : { line1: "HELLO", line2: "SEND YOUR FIRST TRACE" };
  },
  followUp(
    campaign: "setup_help" | "last_note" | "connect_slack_github" | "first_eval" | "first_loop",
  ): EmailHeader {
    return {
      setup_help: { line1: "SETUP STUCK?", line2: "PICK UP WHERE YOU LEFT OFF" },
      last_note: { line1: "ONE LAST NOTE", line2: "OPEN THE DEMO PROJECT" },
      connect_slack_github: { line1: "CONNECT YOUR TOOLS", line2: "SLACK ALERTS · GITHUB REPO" },
      first_loop: { line1: "YOUR FIRST LOOP", line2: "CHECK YOUR TRACES" },
      first_eval: { line1: "TRY AN EVAL", line2: "BEFORE AND AFTER A CHANGE" },
    }[campaign];
  },
  /** The one-time First look scan: its count of things to fix, or how the scan ended. */
  firstLook(variant: "findings" | "healthy" | "neutral", count: number): EmailHeader {
    if (variant === "findings") {
      return {
        line1: "FIRST LOOK",
        line2: `${count} ${plural(count, "WAY", "WAYS")} TO IMPROVE YOUR AGENT`,
      };
    }
    return {
      line1: "FIRST LOOK",
      line2: variant === "healthy" ? "YOUR SETUP LOOKS GOOD" : "YOUR FIRST SCAN IS READY",
    };
  },
  selfHostedWelcome(): EmailHeader {
    return { line1: "SELF-HOSTED", line2: "CLI · DOCS · WEB APP" };
  },
};

// Critical sizing stays inline. A quoted email can lose its entire head.
export const EMAIL_HEADER_HEAD = `<!--[if mso]>
<style>
  body, table, td, p, a, span, div, h1 { font-family: 'Segoe UI', Arial, sans-serif !important; }
  .mono { font-family: Consolas, 'Courier New', monospace !important; }
</style>
<![endif]-->`;

export const STOCK_HEADER_START = "<!-- header:start -->";
export const HEADER_END = "<!-- header:end -->";

export function renderEmailHeaderRow(header: EmailHeader, logo: EmailLogo = emailLogo()): string {
  const stock = logo === EMAIL_STOCK_LOGOS.wordmark || logo === EMAIL_STOCK_LOGOS.mark;
  const line1 = escapeHtml(header.line1);
  const line2 = escapeHtml(header.line2);
  return `${stock ? STOCK_HEADER_START : ""}
<tr><td bgcolor="#FFFFFF" style="padding:24px;background:#FFFFFF;border-bottom:1px solid ${EMAIL_COLORS.border};word-break:break-word;overflow-wrap:anywhere;">
  ${stock ? "<strong>traceroot</strong>" : emailLogoImg(36, logo)}
  <div class="mono" style="margin-top:16px;font:600 18px/24px ${MONO};color:${EMAIL_COLORS.ink}">&gt; ${line1}</div>
  <div class="mono" style="margin-top:6px;font:500 14px/20px ${MONO};color:${EMAIL_COLORS.muted}">${line2}</div>
</td></tr>
${stock ? HEADER_END : ""}`;
}

/** The header as a table of its own, for the emails laid out as a note rather than a card. */
export function renderEmailHeaderTable(header: EmailHeader, logo: EmailLogo = emailLogo()): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin:0 auto;border-collapse:collapse;">
${renderEmailHeaderRow(header, logo)}
</table>`;
}

/**
 * Use the ink and accent values directly to avoid reading EMAIL_COLORS
 * while email-card.ts is importing this module.
 */
export const EMAIL_BUTTON = { background: "#14B8B0", label: "#0B1015" } as const;
