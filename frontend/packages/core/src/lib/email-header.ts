/**
 * The header of every product email: the cropped mark and white wordmark on ink,
 * with two lines of live text saying what the email is about (header D+C, chosen
 * on 30 November 2026). A deployment with its own logo gets the same two lines on
 * white under that logo instead, so its branding stays visible.
 *
 * The lines are plain text in a monospace face, so they read with images off.
 * Each email builds its two lines with one of the helpers below; renderEmailHeader*
 * fits them to length, then escapes them.
 */
import {
  EMAIL_COLORS,
  EMAIL_FONT_STACK,
  EMAIL_STOCK_LOGOS,
  emailLogo,
  emailLogoImg,
  escapeHtml,
} from "./email-card.ts";
import type { EmailLogo } from "./email-card.ts";
import { WIDE_CHARACTER } from "./email-header-wide.ts";

const REPO_FILES = "https://raw.githubusercontent.com/traceroot-ai/traceroot";
// Pinned to the commit that added the files, so emails already sent never change.
const HEADER_IMAGES = `${REPO_FILES}/c810e45629c7f974de854bb4017c7e06fb3f3d72/frontend/ui/public/images`;

/** Stock header artwork. The compact Signals mark has a transparent background. */
export const EMAIL_HEADER_IMAGES = {
  artTeal: `${HEADER_IMAGES}/email_header_art_teal.png`,
  artRed: `${HEADER_IMAGES}/email_header_art_red.png`,
  wordmarkWhite: `${HEADER_IMAGES}/email_header_wordmark_white.png`,
  signalMark: `${REPO_FILES}/62ef1805fce04846cc96c820af06f5b1189d7808/frontend/ui/public/images/email_header_signal_mark.png`,
} as const;

const RED = "#E5484D";
/** Line 2 on the ink header. */
const GREY_ON_INK = "#7D878C";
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
  compactArtUrl?: string;
}

/** Monospace cells a line takes. */
export function emailHeaderWidth(s: string): number {
  let cells = 0;
  for (const ch of s) cells += WIDE_CHARACTER.test(ch) ? 2 : 1;
  return cells;
}

/** Collapse spaces, upper-case, and cut to `cells` with an ellipsis. Escape after this, never before. */
export function fitEmailHeaderLine(s: string, cells: number): string {
  let out = s.split(/\s+/).filter(Boolean).join(" ").toUpperCase();
  if (emailHeaderWidth(out) <= cells) return out;
  let chars = Array.from(out);
  while (emailHeaderWidth(chars.join("")) + 1 > cells) chars = chars.slice(0, -1);
  out = chars.join("").trimEnd();
  return `${out}…`;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** The two lines of each email (see the handoff's examples table). */
export const emailHeaderLines = {
  /** Every item in the digest, including those past the rows the email lists. */
  signals(newCount: number, reopened: number): EmailHeader {
    const n = newCount + reopened;
    const parts = [newCount ? `${newCount} NEW` : "", reopened ? `${reopened} REOPENED` : ""];
    return {
      line1: `${n} ${plural(n, "SIGNAL", "SIGNALS")} OPEN`,
      line2: parts.filter(Boolean).join(" · "),
      compactArtUrl: EMAIL_HEADER_IMAGES.signalMark,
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
    campaign: "setup_help" | "last_note" | "connect_slack_github" | "first_eval",
  ): EmailHeader {
    return {
      setup_help: { line1: "SETUP STUCK?", line2: "PICK UP WHERE YOU LEFT OFF" },
      last_note: { line1: "ONE LAST NOTE", line2: "OPEN THE DEMO PROJECT" },
      connect_slack_github: { line1: "CONNECT YOUR TOOLS", line2: "SLACK ALERTS · GITHUB REPO" },
      first_eval: { line1: "TRY AN EVAL", line2: "BEFORE AND AFTER A CHANGE" },
    }[campaign];
  },
  selfHostedWelcome(): EmailHeader {
    return { line1: "SELF-HOSTED", line2: "CLI · DOCS · WEB APP" };
  },
};

/**
 * Goes into `<head>`: the phone rules, and for Outlook on Windows (which shows
 * Times New Roman when a stack starts with a web font) Segoe UI and Consolas.
 */
export const EMAIL_HEADER_HEAD = `<style>
  @media (max-width: 600px) {
    .hdr-txt { padding-left: 20px !important; padding-top: 22px !important; }
    .hdr-l1 { font-size: 17px !important; line-height: 20px !important; }
    .hdr-l2 { font-size: 10px !important; letter-spacing: 0.3px !important; }
    .hdr-cur { width: 8px !important; height: 14px !important; }
    .hdr-art { width: 30% !important; }
    .hdr-art img { width: 100% !important; height: auto !important; }
    .hdr-art-wide { display: none !important; }
    .hdr-art-compact { display: block !important; max-width: 140px; max-height: none !important; margin-left: auto; }
  }
</style>
<!--[if mso]>
<style>
  body, table, td, p, a, span, div, h1 { font-family: 'Segoe UI', Arial, sans-serif !important; }
  .mono { font-family: Consolas, 'Courier New', monospace !important; }
</style>
<![endif]-->`;

function lines(
  l1: string,
  l2: string,
  accent: string,
  l1Color: string,
  l2Color: string,
  gap: number,
): string {
  const t = `font-family:${MONO};font-weight:500;white-space:nowrap;`;
  // The cursor cell holds a fixed-width div so a narrow phone cannot squeeze it to a hairline.
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:${gap}px;">
  <tr>
    <td class="mono hdr-l1" valign="middle" style="${t}font-size:20px;line-height:24px;color:${accent};padding:0 7px 0 0;">&gt;</td>
    <td valign="middle" style="padding:0;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td class="mono hdr-l1" valign="middle" style="${t}font-size:20px;line-height:24px;color:${l1Color};">${l1}</td>
      <td valign="middle" style="padding:0 0 0 5px;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="hdr-cur" width="10" height="17" bgcolor="${accent}" style="width:10px;height:17px;background:${accent};font-size:0;line-height:0;">&nbsp;<!--[if !mso]><!--><div class="hdr-cur" style="width:10px;height:17px;"></div><!--<![endif]--></td>
      </tr></table></td>
    </tr></table></td>
  </tr>
  <tr>
    <td></td>
    <td class="mono hdr-l2" style="${t}font-size:11px;line-height:14px;letter-spacing:0.5px;color:${l2Color};padding:9px 0 0 0;">${l2}</td>
  </tr>
  </table>`;
}

/** Whether a logo is TraceRoot's own (unset, or a stock value), which gets the ink header. */
function isStockLogo(logo: EmailLogo): boolean {
  return logo === EMAIL_STOCK_LOGOS.wordmark || logo === EMAIL_STOCK_LOGOS.mark;
}

/**
 * The header as one `<tr>` for a table 560px wide: ink with the mark and white
 * wordmark, or, for a deployment's own logo, that logo on white with the same
 * lines and no mark.
 */
export function renderEmailHeaderRow(header: EmailHeader, logo: EmailLogo = emailLogo()): string {
  const accent = header.tone === "red" ? RED : EMAIL_COLORS.accent;
  const l1 = escapeHtml(fitEmailHeaderLine(header.line1, EMAIL_HEADER_LINE1_MAX));
  const l2 = escapeHtml(fitEmailHeaderLine(header.line2, EMAIL_HEADER_LINE2_MAX));
  const ink = EMAIL_COLORS.ink;
  if (!isStockLogo(logo)) {
    return `<!-- header:start (custom logo) -->
<tr><td bgcolor="#FFFFFF" style="padding:0;background:#FFFFFF;border-bottom:1px solid ${EMAIL_COLORS.border};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFF" style="background:#FFFFFF;">
<tr>
<td class="hdr-txt" valign="top" style="padding:28px 36px 24px 36px;">
  ${emailLogoImg(36, logo)}
  ${lines(l1, l2, accent, ink, EMAIL_COLORS.muted, 24)}
</td>
</tr></table>
</td></tr>
<!-- header:end -->`;
  }
  const art = header.tone === "red" ? EMAIL_HEADER_IMAGES.artRed : EMAIL_HEADER_IMAGES.artTeal;
  // Only swap the decorative image in clients that apply the narrow-screen styles.
  const wideClass = header.compactArtUrl ? ' class="hdr-art-wide"' : "";
  const compactArt = header.compactArtUrl
    ? `<!--[if !mso]><!--><img class="hdr-art-compact" src="${escapeHtml(header.compactArtUrl)}" width="0" height="0" alt="" style="display:none;width:0;height:0;max-height:0;overflow:hidden;border:0;"><!--<![endif]-->`
    : "";
  return `<!-- header:start -->
<tr><td bgcolor="${ink}" style="padding:0;background:${ink};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${ink}" style="background:${ink};">
<tr>
<td class="hdr-txt" valign="top" style="padding:28px 12px 24px 36px;">
  <img src="${EMAIL_HEADER_IMAGES.wordmarkWhite}" width="110" height="17" alt="traceroot" style="display:block;border:0;width:110px;height:17px;font-family:${EMAIL_FONT_STACK};font-size:16px;line-height:17px;font-weight:600;color:#FFFFFF;">
  ${lines(l1, l2, accent, "#FFFFFF", GREY_ON_INK, 34)}
</td>
<td class="hdr-art" width="260" valign="top" style="width:260px;padding:0;"><img${wideClass} src="${art}" width="260" height="168" alt="" style="display:block;border:0;width:260px;height:168px;">${compactArt}</td>
</tr></table>
</td></tr>
<!-- header:end -->`;
}

/** The header as a table of its own, for the emails laid out as a note rather than a card. */
export function renderEmailHeaderTable(header: EmailHeader, logo: EmailLogo = emailLogo()): string {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;margin:0 auto;border-collapse:collapse;">
${renderEmailHeaderRow(header, logo)}
</table>`;
}

/**
 * Button colours: teal (EMAIL_COLORS.accent) with the warm-white label marketing
 * chose on 30 November 2026, knowing it is 2.4:1. Written out, not read from
 * email-card.ts, which imports this module.
 */
export const EMAIL_BUTTON = { background: "#14B8B0", label: "#FFFBF5" } as const;
