import { describe, expect, it } from "vitest";
import { FIRST_LOOK_COPY } from "../first-look-copy";
import {
  parseReport,
  plainReportText,
  reportItemText,
  reportItemTitle,
} from "../first-look-report";

describe("plainReportText and parseReport", () => {
  it.each([null, undefined, "", "  \t\r\n "])("returns no blocks for %j", (summary) => {
    expect(parseReport(plainReportText(summary))).toEqual([]);
  });

  it("keeps malformed and unnumbered findings as paragraphs separated by blank lines", () => {
    const summary = "Head\n1.No space\n[Bug] No number\n\nOnly one session.";
    expect(parseReport(plainReportText(summary))).toEqual([
      { kind: "headline", text: "Head" },
      { kind: "paragraph", lines: ["1.No space", "[Bug] No number"] },
      { kind: "paragraph", lines: ["Only one session."] },
    ]);
  });

  it("preserves comparisons and Unicode when cleaning a finding without an area or prompt", () => {
    const summary =
      "# **结果**\n1) <b>速度</b> a < b & c > d -> `run` [详情](https://example.org) www.example.org https://example.org end";
    expect(parseReport(plainReportText(summary))).toEqual([
      { kind: "headline", text: "结果" },
      {
        kind: "item",
        item: { number: "1", area: null, lines: ["速度 a < b & c > d -> run 详情 end"], fix: [] },
      },
    ]);
  });

  it.each([
    ["LF", "\n", ""],
    ["CRLF", "\r\n", " \t "],
  ])("keeps a separated prompt with its finding (%s)", (_, newline, blank) => {
    const summary = [
      "Head",
      "1. [Speed] Repeated reads.",
      blank,
      "Fix prompt: Cache repeated reads.",
      "2. [Setup] No session.",
      "Fix prompt: Add session.",
    ].join(newline);
    expect(parseReport(plainReportText(summary))).toEqual([
      { kind: "headline", text: "Head" },
      {
        kind: "item",
        item: {
          number: "1",
          area: "Speed",
          lines: ["Repeated reads."],
          fix: ["Cache repeated reads."],
        },
      },
      {
        kind: "item",
        item: { number: "2", area: "Setup", lines: ["No session."], fix: ["Add session."] },
      },
    ]);
  });

  it("keeps blank-separated prompt lines together until the next label", () => {
    const summary = "Head\n1. Slow.\nFix prompt:\n\nCache.\n\nRetry.\n\nMain limit: one run.";
    expect(parseReport(plainReportText(summary))).toMatchObject([
      { kind: "headline" },
      { kind: "item", item: { lines: ["Slow."], fix: ["Cache.", "Retry."] } },
      { kind: "paragraph", lines: ["Main limit: one run."] },
    ]);
  });

  it("respects headings after empty prompts and paragraph breaks outside prompts", () => {
    const summary =
      "Head\n1. Slow.\n\nFix prompt:\n\nWhat to fix first:\n2. No session.\n\nOne run.";
    expect(parseReport(plainReportText(summary))).toMatchObject([
      { kind: "headline" },
      { kind: "item", item: { lines: ["Slow."], fix: [] } },
      { kind: "heading", text: "What to fix first" },
      { kind: "item", item: { lines: ["No session."], fix: [] } },
      { kind: "paragraph", lines: ["One run."] },
    ]);
  });

  it("keeps the main limit separate after an empty fix prompt", () => {
    const summary = "Head\n1. [Bug] Retry failed.\nFix prompt:\nMain limit: one session.";
    expect(parseReport(plainReportText(summary))).toEqual([
      { kind: "headline", text: "Head" },
      { kind: "item", item: { number: "1", area: "Bug", lines: ["Retry failed."], fix: [] } },
      { kind: "paragraph", lines: ["Main limit: one session."] },
    ]);
  });

  it("keeps multiline and inline prompts with their own findings and out of display text", () => {
    const summary = [
      "Head",
      "## What to fix first:",
      "1. [Bug] Retry failed.",
      "Fix prompt:",
      "Check the response.",
      "Retry once.",
      "2. [Cost] Duplicate calls. Fix prompt: Cache results.",
      "Main limit: one session.",
      "Looks healthy: Speed.",
    ].join("\r\n");
    const [, heading, first, second, limit, healthy] = parseReport(plainReportText(summary));
    expect(heading).toEqual({ kind: "heading", text: "What to fix first" });
    if (first?.kind !== "item" || second?.kind !== "item") throw new Error("Expected two findings");
    expect(first.item.fix).toEqual(["Check the response.", "Retry once."]);
    expect(reportItemText(first.item)).toBe("Retry failed.");
    expect(second.item.fix).toEqual(["Cache results."]);
    expect(reportItemText(second.item)).toBe("Duplicate calls.");
    expect(limit).toEqual({ kind: "paragraph", lines: ["Main limit: one session."] });
    expect(healthy).toEqual({ kind: "labelled", label: "Looks healthy", text: "Speed." });
  });

  it("drops tags, links, bold and code marks, keeping link labels", () => {
    expect(
      plainReportText("**Fix** `run_job` in <b>x</b> [the docs](https://a.b/c) at http://x.y"),
    ).toBe("Fix run_job in x the docs at");
  });

  it("removes bare www hosts, which mail clients link, and keeps the text around them", () => {
    expect(plainReportText(`re-authenticate at www.login.example/x now`)).toBe(
      "re-authenticate at now",
    );
    expect(plainReportText(`under both "site.com" and "www.site.com"`)).toBe(
      `under both "site.com" and ""`,
    );
    const line = `strip a leading "www." from the domain`;
    expect(plainReportText(line)).toBe(line);
  });

  it("removes a scheme URL but keeps its quotes, brackets and what follows", () => {
    expect(plainReportText(`see "https://x.y/z" now`)).toBe(`see "" now`);
    expect(plainReportText(`see 'http://x.y/a?b=1' (or [ftp://x.y]) then`)).toBe(
      `see '' (or []) then`,
    );
  });

  it('reads a prompt that starts on the line after a bare "Fix prompt:"', () => {
    const [, item] = parseReport(
      "Head\n1. [Setup] Most traces have no session.\nFix prompt:\nIn agent.py, wrap run_agent.\nPass session_id too.",
    );
    expect(item).toEqual({
      kind: "item",
      item: {
        number: "1",
        area: "Setup",
        lines: ["Most traces have no session."],
        fix: ["In agent.py, wrap run_agent.", "Pass session_id too."],
      },
    });
  });

  it("ends a fix prompt at a labelled line, which keeps its own paragraph", () => {
    const summary =
      "Head\n1. [Bug] Empty search.\nFix prompt: Log the query.\nretry once.\nAlso recorded: [Noise] load_config runs 3 times.";
    const [, item, after] = parseReport(summary);
    expect(item).toMatchObject({ item: { fix: ["Log the query.", "retry once."] } });
    expect(after).toEqual({
      kind: "paragraph",
      lines: ["Also recorded: [Noise] load_config runs 3 times."],
    });
  });

  it("splits an inline fix prompt from its item", () => {
    const [, item] = parseReport(
      "Head\n1. [Speed] Slow step. Fix prompt: Run the calls in parallel.",
    );
    expect(item).toEqual({
      kind: "item",
      item: {
        number: "1",
        area: "Speed",
        lines: ["Slow step."],
        fix: ["Run the calls in parallel."],
      },
    });
  });
});

describe("the helpers the email uses", () => {
  const item = {
    number: "2",
    area: "Cost",
    lines: ["One step costs $31 of $58.", "A smaller model saves up to $31."],
    fix: ["In grader.py, switch to a smaller model.", "Keep the same labels."],
  };

  it("titles an item by its number and area", () => {
    expect(reportItemTitle(item)).toBe("2. Cost");
    expect(reportItemTitle({ ...item, area: null })).toBe("2.");
    expect(reportItemText(item)).toBe(
      "One step costs $31 of $58. A smaller model saves up to $31.",
    );
  });

  it("keeps every email subject under 70 characters", () => {
    for (const subject of Object.values(FIRST_LOOK_COPY.email.subject)) {
      expect(subject.length).toBeLessThanOrEqual(70);
    }
  });
});
