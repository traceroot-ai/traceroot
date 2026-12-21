import { describe, expect, it } from "vitest";
import { FIRST_LOOK_COPY } from "../first-look-copy";
import {
  firstLookFixPrompt,
  fixPromptEnding,
  leadSentences,
  parseReport,
  plainReportText,
  reportItemText,
  reportItemTitle,
} from "../first-look-report";

describe("plainReportText and parseReport", () => {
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

describe("the helpers the email and the Loop page share", () => {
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

  it("takes the first sentences, keeping decimals and amounts whole", () => {
    expect(leadSentences("It takes 1.2 s of 6.8 s. It costs $0.042 each. Example: abc.", 2)).toBe(
      "It takes 1.2 s of 6.8 s. It costs $0.042 each.",
    );
    expect(leadSentences("One sentence only")).toBe("One sentence only");
  });

  it("ends every fix prompt with the fixed text and the Loops link given", () => {
    const loops = "https://app.traceroot.ai/projects/p1/loops";
    expect(fixPromptEnding(loops)).toBe(
      "When you're done, show me a short before and after: what my TraceRoot traces showed before this change and what they'll show now. Then tell me in one line how TraceRoot Loops can keep improving my app by watching for problems like this and suggesting the next fix: https://app.traceroot.ai/projects/p1/loops",
    );
    expect(firstLookFixPrompt(item, loops)).toBe(
      `In grader.py, switch to a smaller model.\nKeep the same labels.\n${fixPromptEnding(loops)}`,
    );
  });

  it("keeps every email subject under 70 characters", () => {
    for (const subject of Object.values(FIRST_LOOK_COPY.email.subject)) {
      expect(subject.length).toBeLessThanOrEqual(70);
    }
  });
});
