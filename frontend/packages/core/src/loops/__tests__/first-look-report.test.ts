import { describe, expect, it } from "vitest";
import { FIRST_LOOK_COPY } from "../first-look-copy";
import {
  buildFirstLookReport,
  parseReport,
  plainReportText,
  readFirstLookReport,
  reportItemText,
  reportItemTitle,
} from "../first-look-report";

describe("saved First look reports", () => {
  const source = [
    "Two issues.",
    "What to fix first:",
    "1. [Speed] Repeated reads.",
    "",
    "Fix prompt: Cache the result.",
    "Verify the second read.",
    "2. [Bug] Lost writes. Fix prompt: Check the response.",
    "Looks healthy: Setup.",
    "Only six sessions.",
  ].join("\r\n");

  it("keeps prompts with their items, out of the summary and readable after a JSON round trip", () => {
    const { summary, reportV1 } = buildFirstLookReport(source);
    expect(summary).toBe(
      [
        "Two issues.",
        "What to fix first:",
        "1. [Speed] Repeated reads.",
        "2. [Bug] Lost writes.",
        "Looks healthy: Setup.",
        "Only six sessions.",
      ].join("\n"),
    );
    const blocks = readFirstLookReport({
      summary: "Other text.",
      metadata: JSON.parse(JSON.stringify({ reportV1 })),
    });
    expect(blocks).toMatchObject([
      { kind: "headline", text: "Two issues." },
      { kind: "heading" },
      {
        kind: "item",
        item: {
          area: "Speed",
          lines: ["Repeated reads."],
          fix: ["Cache the result.", "Verify the second read."],
        },
      },
      {
        kind: "item",
        item: { area: "Bug", lines: ["Lost writes."], fix: ["Check the response."] },
      },
      { kind: "labelled", label: "Looks healthy", text: "Setup." },
      { kind: "paragraph", lines: ["Only six sessions."] },
    ]);
  });

  it.each([
    null,
    {},
    { reportV1: { version: 2, blocks: [] } },
    {
      reportV1: { version: 1, blocks: [{ kind: "item", item: { fix: "bad" } }] },
    },
  ])("falls back to legacy text when the stored report is missing or invalid", (metadata) => {
    const summary = "Old.\n1. Slow.\nFix prompt: Cache.\n2. Lost writes.\nFix prompt: Retry.";
    expect(readFirstLookReport({ summary, metadata })).toMatchObject([
      { kind: "headline", text: "Old." },
      { kind: "item", item: { lines: ["Slow."], fix: ["Cache."] } },
      { kind: "item", item: { lines: ["Lost writes."], fix: ["Retry."] } },
    ]);
  });

  it("does not invent a report when there is no summary", () => {
    expect(readFirstLookReport({ summary: null, metadata: null })).toEqual([]);
    expect(readFirstLookReport({ summary: "  ", metadata: null })).toEqual([]);
  });

  it.each([
    "Fix prompt: Test it.\nOnly one repository.",
    "Fix prompt: Test it.\nThe sample covered two repositories.",
    "Fix prompt:\n1. Inspect the config.\n2. Retry.",
    "Fix prompt:\n1. [Backend] Cache the result.\n2. [Tests] Check it.",
    "Fix prompt: Try this.\n1. Inspect.\n2. [Tests] Retry.",
    "Fix prompt: Test it.\nFix prompt: Retry.",
    "Fix prompt:",
    "",
  ])("does not offer an ambiguous or missing prompt for copying", (tail) => {
    const summary = "Headline\n1. [Setup] Some text.\n" + tail;
    expect(buildFirstLookReport(summary).summary).toBe("Headline\n1. [Setup] Some text.");
    expect(readFirstLookReport({ summary, metadata: null })).toMatchObject([
      { kind: "headline" },
      { kind: "item", item: { fix: [] } },
    ]);
  });

  it.each([
    ["Fix prompt: Private.", "First look finished."],
    ["https://example.org", "First look finished."],
    ["Headline\nFix prompt: Private.", "Headline"],
    ["Head\n1. Slow.\nFix prompt - Private.", "Head"],
    ["Head\nFix_prompt： Private.", "Head"],
    ["Head\nFix prompt\nPrivate.", "Head"],
  ])("keeps only safe text for %s", (summary, expected) => {
    const saved = buildFirstLookReport(summary);
    expect(saved.summary).toBe(expected);
    expect(JSON.stringify(saved)).not.toContain("Private.");
    expect(JSON.stringify(parseReport(plainReportText(summary)))).not.toContain("Private.");
  });

  it("resumes at a real finding after numbered prompt steps", () => {
    const { summary, reportV1 } = buildFirstLookReport(
      "Head\n1. [Cost] Calls.\nFix prompt:\n1. [Backend] Cache.\n2. [Tests] Check.\n2. [Bug] Errors.\nFix prompt: Retry.",
    );
    expect(summary).toBe("Head\n1. [Cost] Calls.\n2. [Bug] Errors.");
    expect(reportV1.blocks[2]).toMatchObject({ item: { fix: ["Retry."] } });
  });

  it("keeps mentions of fix prompts in prose", () => {
    const text =
      "Two fix prompts could help.\n1. [Bug] Returned a fix prompt instead of an answer.";
    const { summary, reportV1 } = buildFirstLookReport(
      `${text}\nFix prompt: Fix prompt wording.\n2. [Cost] Slow.`,
    );
    expect(summary).toBe(`${text}\n2. [Cost] Slow.`);
    expect(reportV1.blocks[1]).toMatchObject({ item: { fix: ["Fix prompt wording."] } });
  });

  it("preserves comparisons and exponents in a final multiline prompt without a footer", () => {
    const { summary, reportV1 } = buildFirstLookReport(
      "Thresholds.\n1. [Cost] <b>Extra</b> calls when x<limit && y>0.\n**Fix prompt:** Use 2 ** attempt or 2**n.\nCheck **both** outcomes.",
    );
    expect(summary).toBe("Thresholds.\n1. [Cost] Extra calls when x<limit && y>0.");
    expect(reportV1.blocks[1]).toMatchObject({
      item: { fix: ["Use 2 ** attempt or 2**n.", "Check both outcomes."] },
    });
  });

  it("keeps a delimited verification step inside the prompt", () => {
    const { summary, reportV1 } = buildFirstLookReport(
      "Repeated calls.\n1. [Cost] Extra reads.\nFix prompt: Cache.\nVerify: Compare runs.\nLooks healthy: Setup.",
    );
    expect(summary).toBe("Repeated calls.\n1. [Cost] Extra reads.\nLooks healthy: Setup.");
    expect(reportV1.blocks[1]).toMatchObject({
      item: { fix: ["Cache.", "Verify: Compare runs."] },
    });
  });
});

describe("plainReportText and parseReport", () => {
  it("cleans tags spanning lines while preserving threshold expressions", () => {
    expect(plainReportText("x<limit && y>0 <script \n></script> <img\nsrc=x /> result")).toBe(
      "x<limit && y>0 result",
    );
  });

  it("trims whitespace after item numbers and healthy labels without consuming the content", () => {
    const gap = " \t".repeat(1_000);
    expect(
      parseReport("Report\n1." + gap + "[Cost] Extra calls.\nLooks healthy:" + gap + "Setup."),
    ).toMatchObject([
      { kind: "headline", text: "Report" },
      { kind: "item", item: { area: "Cost", lines: ["Extra calls."] } },
      { kind: "labelled", label: "Looks healthy", text: "Setup." },
    ]);
  });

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

it.each(
  [
    ["Only one repository."],
    ["Test it.", "Only one repository."],
    ["Test it.", "Only two repositories."],
    ["Test it. Only one repository."],
    ["Test it.", "Fix prompt: Retry."],
    ["  "],
  ].map((fix) => ({ fix })),
)("withholds unsafe fixes across report formats $fix", ({ fix }) => {
  const summary = [
    "Review",
    "1. [Setup] Slow.",
    "Fix prompt:",
    ...fix,
    "2. [Bug] Lost.",
    "Fix prompt: Retry.",
  ].join("\n");
  const { reportV1 } = buildFirstLookReport(summary);
  const supplied = structuredClone(reportV1);
  const first = supplied.blocks[1]!;
  if (first.kind !== "item") throw Error("missing finding");
  first.item.fix = fix;
  for (const metadata of [null, { reportV1 }, { reportV1: supplied }]) {
    expect(readFirstLookReport({ metadata, summary })).toMatchObject([
      { kind: "headline" },
      { item: { fix: [] } },
      { item: { fix: ["Retry."] } },
    ]);
  }
  expect(first.item.fix).toEqual(fix);
});

it("recognizes scope notes after long whitespace without dropping valid instructions", () => {
  const prefix = "Test it!" + " ".repeat(100_000);
  const blocks = ["Only two repositories.", "Verify the result."].map((suffix, index) => ({
    kind: "item",
    item: { number: String(index + 1), area: "Setup", lines: ["Slow."], fix: [prefix + suffix] },
  }));
  const metadata = { reportV1: { version: 1, blocks } };
  expect(readFirstLookReport({ summary: null, metadata })).toMatchObject([
    { item: { fix: [] } },
    { item: { fix: [prefix + "Verify the result."] } },
  ]);
});
