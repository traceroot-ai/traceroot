import { describe, expect, it, vi } from "vitest";
import {
  EMAIL_HEADER_IMAGES,
  EMAIL_HEADER_LINE1_MAX,
  EMAIL_HEADER_LINE2_MAX,
  emailHeaderLines as L,
  emailHeaderWidth,
  fitEmailHeaderLine,
  renderEmailHeaderRow,
} from "../lib/email-header.ts";
import { EMAIL_STOCK_LOGOS } from "../lib/email-card.ts";

// sendUsageQuotaEmail's own pctStr expression.
const pct = (used: number, cap: number) => `${Math.floor((used / cap) * 100)}%`;

describe("email header lines", () => {
  // Every row of the handoff's examples table (source/header.py), as approved,
  // by rule, or new wording that still needs marketing's sign-off.
  it.each([
    [
      "1 new, 1 reopened (approved)",
      L.signals(1, 1),
      "2 SIGNALS OPEN",
      "1 NEW · 1 REOPENED",
      "teal",
    ],
    ["3 new (rule)", L.signals(3, 0), "3 SIGNALS OPEN", "3 NEW", "teal"],
    ["1 reopened (rule)", L.signals(0, 1), "1 SIGNAL OPEN", "1 REOPENED", "teal"],
    [
      "5 findings, 2 detectors, 30m window (approved)",
      L.detector(5, 2, 1_800_000),
      "5 NEW FINDINGS",
      "2 DETECTORS · LAST 30 MIN",
      "teal",
    ],
    [
      "1 finding, 1 detector, 10m window (default) (rule)",
      L.detector(1, 1, 600_000),
      "1 NEW FINDING",
      "1 DETECTOR · LAST 10 MIN",
      "teal",
    ],
    [
      "120 findings, 14 detectors, 2h window (rule)",
      L.detector(120, 14, 7_200_000),
      "120 NEW FINDINGS",
      "14 DETECTORS · LAST 2 HOURS",
      "teal",
    ],
    [
      "Acme, MEMBER (approved)",
      L.invite("Acme", "MEMBER"),
      "YOU ARE INVITED",
      "JOIN ACME AS A MEMBER",
      "teal",
    ],
    [
      "Acme, ADMIN (rule)",
      L.invite("Acme", "ADMIN"),
      "YOU ARE INVITED",
      "JOIN ACME AS AN ADMIN",
      "teal",
    ],
    [
      "Northwind Research Labs, VIEWER (rule)",
      L.invite("Northwind Research Labs", "VIEWER"),
      "YOU ARE INVITED",
      "JOIN NORTHWIND RE… AS A VIEWER",
      "teal",
    ],
    [
      "数据平台团队, MEMBER (rule)",
      L.invite("数据平台团队", "MEMBER"),
      "YOU ARE INVITED",
      "JOIN 数据平台团队 AS A MEMBER",
      "teal",
    ],
    [
      "R&D <beta>, ADMIN (escape after fitting) (rule)",
      L.invite("R&D <beta>", "ADMIN"),
      "YOU ARE INVITED",
      "JOIN R&D <BETA> AS AN ADMIN",
      "teal",
    ],
    ["always (approved)", L.reset(), "RESET PASSWORD", "LINK EXPIRES IN 1 HOUR", "teal"],
    [
      "events, 40,000 of 50,000 (approved)",
      L.usage("warning", "events", pct(40_000, 50_000)),
      "80% EVENTS USED",
      "INGESTION PAUSES AT 100%",
      "teal",
    ],
    [
      "events, 49,999 of 50,000 (rule)",
      L.usage("warning", "events", pct(49_999, 50_000)),
      "99% EVENTS USED",
      "INGESTION PAUSES AT 100%",
      "teal",
    ],
    [
      "rca, 85 of 100 (new)",
      L.usage("warning", "rca", pct(85, 100)),
      "85% RCA RUNS USED",
      "ROOT-CAUSE RUNS PAUSE AT 100%",
      "teal",
    ],
    [
      "detector, 820 of 1,000 (new)",
      L.usage("warning", "detector", pct(820, 1_000)),
      "82% SCANS USED",
      "DETECTOR SCANS PAUSE AT 100%",
      "teal",
    ],
    [
      "events (approved)",
      L.usage("blocked", "events", "100%"),
      "EVENT LIMIT HIT",
      "INGESTION IS PAUSED",
      "red",
    ],
    [
      "rca (new)",
      L.usage("blocked", "rca", "100%"),
      "RCA LIMIT HIT",
      "ROOT-CAUSE ANALYSIS IS PAUSED",
      "red",
    ],
    [
      "detector (new)",
      L.usage("blocked", "detector", "100%"),
      "SCAN LIMIT HIT",
      "DETECTOR SCANS ARE PAUSED",
      "red",
    ],
    ["generic (approved)", L.welcome("generic"), "HELLO", "SEND YOUR FIRST TRACE", "teal"],
    ["exploring (new)", L.welcome("exploring"), "HELLO", "EXPLORE THE DEMO PROJECT", "teal"],
    [
      "setup_help (approved)",
      L.followUp("setup_help"),
      "SETUP STUCK?",
      "PICK UP WHERE YOU LEFT OFF",
      "teal",
    ],
    ["last_note (new)", L.followUp("last_note"), "ONE LAST NOTE", "OPEN THE DEMO PROJECT", "teal"],
    [
      "connect_slack_github (new)",
      L.followUp("connect_slack_github"),
      "CONNECT YOUR TOOLS",
      "SLACK ALERTS · GITHUB REPO",
      "teal",
    ],
    [
      "first_eval (new)",
      L.followUp("first_eval"),
      "TRY AN EVAL",
      "BEFORE AND AFTER A CHANGE",
      "teal",
    ],
    ["always (approved)", L.selfHostedWelcome(), "SELF-HOSTED", "CLI · DOCS · WEB APP", "teal"],
  ])("%s", (_case, header, line1, line2, tone) => {
    expect([header.line1, header.line2]).toEqual([line1, line2]);
    expect(header.tone ?? "teal").toBe(tone);
    expect(emailHeaderWidth(header.line1)).toBeLessThanOrEqual(EMAIL_HEADER_LINE1_MAX);
    expect(emailHeaderWidth(header.line2)).toBeLessThanOrEqual(EMAIL_HEADER_LINE2_MAX);
  });

  it("keeps the worst cases the formulas can produce within length", () => {
    for (const h of [
      L.signals(999, 999),
      L.detector(99_999, 999, 7_200_000),
      L.usage("warning", "rca", "99%"),
      L.invite("W".repeat(80), "VIEWER"),
      L.invite("W".repeat(80), "ADMIN"),
      L.invite("数据平台团队数据平台团队", "MEMBER"),
    ]) {
      expect(emailHeaderWidth(h.line1)).toBeLessThanOrEqual(EMAIL_HEADER_LINE1_MAX);
      expect(emailHeaderWidth(h.line2)).toBeLessThanOrEqual(EMAIL_HEADER_LINE2_MAX);
    }
    expect(L.invite("x".repeat(40), "ADMIN").line2).toBe("JOIN XXXXXXXXXXXX\u2026 AS AN ADMIN");
    expect(L.detector(1, 1, 60_000)).toEqual({
      line1: "1 NEW FINDING",
      line2: "1 DETECTOR · LAST 1 MIN",
    });
    expect(L.detector(2, 3, 3_600_000).line2).toBe("3 DETECTORS · LAST 1 HOUR");
  });

  // Expected lines from the reference implementation (header.py), which counts
  // with the same Unicode table: emoji and fullwidth letters take two cells.
  it.each([
    ["🚀".repeat(8), "VIEWER", "JOIN 🚀🚀🚀🚀🚀🚀… AS A VIEWER"],
    ["🫠".repeat(8), "MEMBER", "JOIN 🫠🫠🫠🫠🫠🫠… AS A MEMBER"],
    ["☕".repeat(10), "ADMIN", "JOIN ☕☕☕☕☕☕… AS AN ADMIN"],
    ["⌚".repeat(9), "VIEWER", "JOIN ⌚⌚⌚⌚⌚⌚… AS A VIEWER"],
    ["数据平台团队数据平台团队", "MEMBER", "JOIN 数据平台团队… AS A MEMBER"],
    ["Ｆｕｌｌｗｉｄｔｈ Ｎａｍｅ", "ADMIN", "JOIN ＦＵＬＬＷＩ… AS AN ADMIN"],
  ])("fits a workspace named %s as header.py does", (name, role, line2) => {
    expect(L.invite(name, role).line2).toBe(line2);
    expect(emailHeaderWidth(line2)).toBe(EMAIL_HEADER_LINE2_MAX);
  });

  it("counts wide characters as two cells and cuts with an ellipsis", () => {
    expect(emailHeaderWidth("数据")).toBe(4);
    expect(fitEmailHeaderLine("  hello   world  ", 30)).toBe("HELLO WORLD");
    expect(fitEmailHeaderLine("abcdefghij", 5)).toBe("ABCD…");
  });
});

describe("renderEmailHeaderRow", () => {
  it("escapes the lines after fitting them, so an entity is never cut", () => {
    const html = renderEmailHeaderRow(L.invite("R&D <beta>", "ADMIN"), EMAIL_STOCK_LOGOS.wordmark);
    expect(html).toContain("JOIN R&amp;D &lt;BETA&gt; AS AN ADMIN");
    expect(html).not.toContain("<BETA>");
  });

  it("draws TraceRoot's own logo as the ink header with the teal mark", () => {
    for (const logo of [EMAIL_STOCK_LOGOS.wordmark, EMAIL_STOCK_LOGOS.mark]) {
      const html = renderEmailHeaderRow(L.reset(), logo);
      expect(html).toContain(`src="${EMAIL_HEADER_IMAGES.wordmarkWhite}"`);
      expect(html).toContain(`src="${EMAIL_HEADER_IMAGES.artTeal}"`);
      expect(html).toContain('bgcolor="#0B1015"');
      expect(html).not.toContain("#E5484D");
    }
  });

  it("is red only for a usage limit that has been hit", () => {
    const hit = renderEmailHeaderRow(
      L.usage("blocked", "events", "100%"),
      EMAIL_STOCK_LOGOS.wordmark,
    );
    expect(hit).toContain(`src="${EMAIL_HEADER_IMAGES.artRed}"`);
    expect(hit).toContain("color:#E5484D");
    const warning = renderEmailHeaderRow(
      L.usage("warning", "events", "80%"),
      EMAIL_STOCK_LOGOS.wordmark,
    );
    expect(warning).toContain(`src="${EMAIL_HEADER_IMAGES.artTeal}"`);
    expect(warning).not.toContain("#E5484D");
  });

  it("pairs the desktop crop with a compact mark only on stock Signals headers", () => {
    const header = L.signals(3, 0);
    const html = renderEmailHeaderRow(header, EMAIL_STOCK_LOGOS.wordmark);
    expect(html).toContain(`class="hdr-art-wide" src="${EMAIL_HEADER_IMAGES.artTeal}"`);
    expect(html).toContain(`class="hdr-art-compact" src="${EMAIL_HEADER_IMAGES.signalMark}"`);
    expect(renderEmailHeaderRow(header, { url: "https://example.org/logo.png" })).not.toContain(
      EMAIL_HEADER_IMAGES.signalMark,
    );
    const resetHtml = renderEmailHeaderRow(L.reset(), EMAIL_STOCK_LOGOS.wordmark);
    expect(resetHtml).not.toContain("hdr-art-wide");
    expect(resetHtml).not.toContain(EMAIL_HEADER_IMAGES.signalMark);
  });

  it("keeps a deployment's own logo, on white, without the mark", () => {
    const html = renderEmailHeaderRow(L.reset(), { url: "https://cdn.acme.example/logo.png" });
    expect(html).toContain('src="https://cdn.acme.example/logo.png"');
    expect(html).toContain('bgcolor="#FFFFFF"');
    expect(html).not.toContain(EMAIL_HEADER_IMAGES.wordmarkWhite);
    expect(html).not.toContain(EMAIL_HEADER_IMAGES.artTeal);
  });

  it("reads the logo setting when none is passed", () => {
    vi.stubEnv("NEXT_PUBLIC_LOGO_URL", "https://cdn.acme.example/logo.png");
    expect(renderEmailHeaderRow(L.reset())).toContain('bgcolor="#FFFFFF"');
    vi.unstubAllEnvs();
  });

  it("points at the committed 4x images, pinned to their commit", () => {
    for (const url of Object.values(EMAIL_HEADER_IMAGES)) {
      expect(url).toMatch(
        /^https:\/\/raw\.githubusercontent\.com\/traceroot-ai\/traceroot\/[0-9a-f]{40}\/frontend\/ui\/public\/images\/email_header_\w+\.png$/,
      );
    }
  });
});
