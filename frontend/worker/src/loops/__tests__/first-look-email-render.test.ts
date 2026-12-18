import { describe, expect, it } from "vitest";
import { PRODUCT_OPT_OUT_LABEL } from "@traceroot/core/email/founder";
import {
  buildFirstLookEmail as build,
  firstLookDetailsUrl,
  firstLookLoopsUrl,
  fixPromptEnding,
  parseReport,
  plainReportText,
  type FirstLookEmailInput,
  type FirstLookReader,
} from "../first-look-email-render.js";

const REPORT = [
  "4 fixes worth making; the biggest: most runs are split into lone calls you cannot follow.",
  "",
  "What to fix first:",
  "1. [Setup] 410 of 520 runs in the last 7 days are a single model call with no parent step. Fixing it shows each job as one run you can follow. Example trace 0a1b2c3d.",
  "Fix prompt: In agent.py, wrap run_job with @observe and pass session_id with using_attributes.",
  "2. [Cost] One grading step costs $31 of $58 in this window. Using a smaller model there could save up to $31. Example trace 4e5f6a7b.",
  "Fix prompt: In grader.py, switch grade_answer to a smaller model.",
  "3. [Bug] 23 replies in 9 sessions stop at the 2,000-token limit but report success. Example trace 8c9d0e1f.",
  "Fix prompt: Raise max_tokens for write_report_step and check the finish reason.",
  "4. [Noise] The fetch_config step appears 4,100 times and records nothing. Example trace 2a3b4c5d.",
  "Fix prompt: Stop tracing fetch_config.",
  "",
  "Looks healthy: speed.",
  "",
  "This review covers 7 days of traffic from a few sessions.",
].join("\n");

const input = (over: Partial<FirstLookEmailInput> = {}): FirstLookEmailInput => ({
  projectId: "proj_1",
  projectName: "Shop",
  loopId: "loop_1",
  status: "succeeded",
  agentStatus: "submitted",
  summary: REPORT,
  findingCount: 4,
  signalsAvailable: true,
  ...over,
});

const UNSUBSCRIBE = "http://localhost:3000/api/email/unsubscribe?t=tok";
const READER = { firstName: "Ada", unsubscribeUrl: UNSUBSCRIBE };
const buildFirstLookEmail = (over: FirstLookEmailInput, reader: FirstLookReader = READER) =>
  build(over, reader);
const LOOPS = "http://localhost:3000/projects/proj_1/loops";
const ENDING = fixPromptEnding(LOOPS);

/** The words the email must never show the reader, outside the fixed ending of a fix prompt. */
const FORBIDDEN = /\b(signals?|hits?|loops?|detectors?)\b/i;

/** What a reader sees: tags, attribute values and comments removed. */
function visibleText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]*>/g, " ");
}

describe("buildFirstLookEmail", () => {
  it("titles the email by its count of items, singular for one", () => {
    expect(buildFirstLookEmail(input()).subject).toBe(
      "Your first TraceRoot review: 4 ways to improve your agent",
    );
    expect(buildFirstLookEmail(input({ findingCount: 1 })).subject).toBe(
      "Your first TraceRoot review: 1 way to improve your agent",
    );
  });

  it("uses the founder email format: header, greeting, paragraphs, one button, sign-off, opt-out", () => {
    const { html, text } = buildFirstLookEmail(input());
    expect(html).toContain("YOUR FIRST REVIEW");
    expect(html).toContain("4 WAYS TO IMPROVE YOUR AGENT");
    expect(html).toContain("<p>Hi Ada,</p>");
    expect(text.startsWith("Hi Ada,\n\n")).toBe(true);
    expect(html).toContain("Xinwei He");
    expect(text).toContain("Best,\nXinwei He\ntraceroot | CEO");
    // One teal button.
    expect(
      html.match(/<table cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px">/g),
    ).toHaveLength(1);
    expect(html).toContain(">See the details</a>");
    expect(text).toContain("See the details: http://localhost:3000/projects/proj_1/signals");
    // The product-email opt-out line, linked to the reader's unsubscribe page.
    expect(html).toContain(`<a href="${UNSUBSCRIBE}"`);
    expect(html).toContain(`>${PRODUCT_OPT_OUT_LABEL}</a>`);
    expect(text.trimEnd().endsWith(`${PRODUCT_OPT_OUT_LABEL}: ${UNSUBSCRIBE}`)).toBe(true);
    // No custom layout from before: no item table, no area chips, no notification footer.
    expect(html).not.toMatch(
      /Manage notifications|<span style="display: inline-block|border-left: 3px/,
    );
  });

  it("greets with Hi, when there is no name to use", () => {
    const { html, text } = buildFirstLookEmail(input(), { ...READER, firstName: null });
    expect(html).toContain("<p>Hi,</p>");
    expect(text.startsWith("Hi,\n")).toBe(true);
  });

  it("lays out the report as paragraphs, each fix prompt as a command block", () => {
    const { html, text, variant } = buildFirstLookEmail(input());
    expect(variant).toBe("findings");
    expect(html).toContain("We looked at the first traces your app sent to the Shop project.");
    expect(html).toContain("<p>What to fix first:</p>");
    expect(html).toContain("<p>1. Setup: 410 of 520 runs in the last 7 days");
    expect(html).toContain("<p>4. Noise: The fetch_config step appears 4,100 times");
    expect(html.match(/<pre /g)).toHaveLength(4);
    // The prompt, without its "Fix prompt:" label, then the fixed ending, in one block.
    expect(html).toContain(
      `<pre style="margin:0 0 16px;padding:10px 12px;background:#F4F4F6;border-radius:6px;font-size:13px;white-space:pre-wrap"><code>In agent.py, wrap run_job with @observe and pass session_id with using_attributes.\n${ENDING.replace(/'/g, "&#39;")}</code></pre>`,
    );
    expect(html).toContain("<p>Looks healthy: speed.</p>");
    expect(html).toContain("<p>This review covers 7 days of traffic from a few sessions.</p>");
    expect(html).not.toContain("more in TraceRoot");
    // The plain-text part keeps each block indented four spaces, line by line.
    expect(text).toContain(
      `Fix prompt:\n\n    In agent.py, wrap run_job with @observe and pass session_id with using_attributes.\n    ${ENDING}\n\n`,
    );
  });

  it("ends every fix prompt with the fixed text and this project's Loops link, whatever the model wrote", () => {
    expect(ENDING).toBe(
      "When you're done, show me a short before and after: what my TraceRoot traces showed before this change and what they'll show now. Then tell me in one line how a TraceRoot Loop could keep watching for problems like this and suggest the next fix: http://localhost:3000/projects/proj_1/loops",
    );
    expect(firstLookLoopsUrl({ projectId: "p/1 x" })).toBe(
      "http://localhost:3000/projects/p%2F1%20x/loops",
    );
    const { text } = buildFirstLookEmail(input());
    // Once per fix prompt, and always last in its block.
    expect(text.split(ENDING)).toHaveLength(5);
    for (const fix of ["Stop tracing fetch_config.", "check the finish reason."]) {
      expect(text).toContain(`${fix}\n    ${ENDING}`);
    }
    // An item without a fix prompt gets no block and no ending.
    const noFix = buildFirstLookEmail(
      input({ summary: "Head\nWhat to fix first:\n1. [Setup] No prompt here.", findingCount: 1 }),
    );
    expect(noFix.text).not.toContain(ENDING);
    expect(noFix.html).not.toContain("<pre ");
  });

  it("escapes everything the model wrote and never makes a link from it", () => {
    const summary = [
      `Headline with <script>alert("x")</script> & 'quotes'`,
      "What to fix first:",
      `1. [Bug] Replies "cut off" at <b>2,000</b> & more; see https://evil.example/x and [docs](https://evil.example/d) or www.plain-host.example.`,
      `Fix prompt: Set a="1" & keep b < 2 -> c in <img src=x onerror=alert(1)> config.py.`,
    ].join("\n");
    const { html, text } = buildFirstLookEmail(input({ summary, findingCount: 1 }));
    expect(html).not.toMatch(/<script|<img src=x|<b>|onerror=/);
    expect(html).not.toContain("evil.example");
    expect(text).not.toContain("evil.example");
    expect(html).toContain("&amp; &#39;quotes&#39;");
    expect(html).toContain(
      "Replies &quot;cut off&quot; at 2,000 &amp; more; see and docs or www.plain-host.example.",
    );
    expect(html).toContain("Set a=&quot;1&quot; &amp; keep b &lt; 2 -&gt; c in config.py.");
    // The only links are ours: the button, the opt-out line and the wordmark's.
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs.sort()).toEqual(
      ["http://localhost:3000/projects/proj_1/signals", UNSUBSCRIBE].sort(),
    );
  });

  it("makes no link from a nested link or a protocol-relative URL in the report", () => {
    const summary = [
      "Head [[Reset your key](a)](//attacker.example/login)",
      "What to fix first:",
      "1. [Bug] See [[docs](x)](//attacker.example/d).",
      "Fix prompt: Open [[here](x)](//attacker.example/f).",
      "Looks healthy: [[a](b)](//attacker.example/h)",
    ].join("\n");
    const { html } = buildFirstLookEmail(input({ summary, findingCount: 1 }));
    expect(html).not.toMatch(/href="\/\/attacker/);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs.sort()).toEqual(
      ["http://localhost:3000/projects/proj_1/signals", UNSUBSCRIBE].sort(),
    );
  });

  it("escapes the project's name and never makes a link or code from it", () => {
    const { html } = buildFirstLookEmail(input({ projectName: `<i>R&D</i> "x"` }));
    expect(html).toContain("the &lt;i&gt;R&amp;D&lt;/i&gt; &quot;x&quot; project");
    expect(html).not.toContain("<i>R&D");
    const linked = buildFirstLookEmail(input({ projectName: "[a](https://evil.example) `x`" }));
    expect(linked.html).not.toContain('href="https://evil.example"');
    expect(linked.html).not.toContain("<code style");
  });

  it("counts the items the report does not list", () => {
    const { html, text } = buildFirstLookEmail(input({ findingCount: 9 }));
    expect(html).toContain("<p>+5 more in TraceRoot.</p>");
    expect(text).toContain("+5 more in TraceRoot.");
    // Right after the last item's fix prompt, before "Looks healthy".
    expect(html.indexOf("+5 more")).toBeGreaterThan(html.indexOf("Stop tracing fetch_config."));
    expect(html.indexOf("+5 more")).toBeLessThan(html.indexOf("Looks healthy"));
  });

  it("lists many items and counts the rest when the report is not in its usual shape", () => {
    const summary = Array.from({ length: 12 }, (_, i) => `${i + 1}) [Setup] Item ${i + 1}.`).join(
      "\n",
    );
    const { html } = buildFirstLookEmail(
      input({ summary: `Many items\n${summary}`, findingCount: 15 }),
    );
    expect(html).toContain("<p>12. Setup: Item 12.</p>");
    expect(html).toContain("+3 more in TraceRoot.");
  });

  it("says the setup looks good after a review that ran to its end and found nothing", () => {
    const summary =
      "Your app looks healthy: we checked setup, cost, speed and noise and found nothing worth fixing yet.\n\nLooks healthy: setup, cost, speed, noise, bugs.\n\nThis review covers 2 days.";
    const email = buildFirstLookEmail(
      input({ status: "quiet", agentStatus: "submitted", summary, findingCount: 0 }),
    );
    expect(email.variant).toBe("healthy");
    expect(email.subject).toBe("Your first TraceRoot review: your setup looks good");
    expect(email.html).toContain("YOUR SETUP LOOKS GOOD");
    expect(email.html).toContain(
      "We reviewed your first traces and your setup looks good. Here is what we checked.",
    );
    expect(email.html).toContain("<p>Looks healthy: setup, cost, speed, noise, bugs.</p>");
    expect(email.html).not.toContain("more in TraceRoot");
    expect(email.html).not.toContain("<pre ");
    expect(email.html).toContain(`>${PRODUCT_OPT_OUT_LABEL}</a>`);
  });

  it("stays neutral when a finished review recorded nothing but still lists items to fix", () => {
    const summary =
      "1 thing worth fixing.\n\nWhat to fix first:\n1. [Setup] Most runs have no session id.\nFix prompt: Pass session_id.\n\nLooks healthy: cost.";
    const email = buildFirstLookEmail(
      input({ status: "quiet", agentStatus: "submitted", summary, findingCount: 0 }),
    );
    expect(email.variant).toBe("neutral");
    expect(email.subject).toBe("Your first TraceRoot review is ready");
    expect(email.html).toContain("HERE IS WHAT WE FOUND");
    expect(email.html).not.toContain("looks good");
    expect(email.html).toContain("<p>1. Setup: Most runs have no session id.</p>");
    expect(email.text).toContain(`    Pass session_id.\n    ${ENDING}`);
    expect(email.html).toContain(`>${PRODUCT_OPT_OUT_LABEL}</a>`);
  });

  it("stays neutral when a quiet review stopped before its end", () => {
    const email = buildFirstLookEmail(
      input({
        status: "quiet",
        agentStatus: "budget_exhausted",
        summary: "We checked setup and cost before running out of time.",
        findingCount: 0,
      }),
    );
    expect(email.variant).toBe("neutral");
    expect(email.subject).toBe("Your first TraceRoot review is ready");
    expect(email.html).toContain(
      "We reviewed the first traces your app sent to the Shop project. Here is what we found.",
    );
    expect(email.html).not.toContain("looks good");
  });

  it("shows none of the product's internal words outside the fixed ending", () => {
    for (const over of [
      {},
      { findingCount: 9 },
      { status: "quiet", findingCount: 0 },
      { status: "quiet", agentStatus: "budget_exhausted", findingCount: 0 },
      { signalsAvailable: false },
    ] as Partial<FirstLookEmailInput>[]) {
      const { subject, text, html } = buildFirstLookEmail(input(over));
      expect(subject).not.toMatch(FORBIDDEN);
      expect(visibleText(html).split(ENDING.replace(/'/g, "&#39;")).join(" ")).not.toMatch(
        FORBIDDEN,
      );
      // The text part, without the ending and its URLs.
      expect(
        text
          .split(ENDING)
          .join(" ")
          .replace(/https?:\/\/\S+/g, ""),
      ).not.toMatch(FORBIDDEN);
      expect(html).toContain("See the details");
    }
  });

  it("renders a run without a summary", () => {
    const { html } = buildFirstLookEmail(input({ summary: null, findingCount: 2 }));
    expect(html).toContain("+2 more in TraceRoot.");
  });
});

describe("firstLookDetailsUrl", () => {
  it("opens the Signals page when signals are on, else the run's page", () => {
    expect(firstLookDetailsUrl(input())).toBe("http://localhost:3000/projects/proj_1/signals");
    expect(firstLookDetailsUrl(input({ signalsAvailable: false }))).toBe(
      "http://localhost:3000/projects/proj_1/loops/loop_1",
    );
  });
});

describe("plainReportText and parseReport", () => {
  it("drops tags, links, bold and code marks, keeping link labels", () => {
    expect(
      plainReportText("**Fix** `run_job` in <b>x</b> [the docs](https://a.b/c) at http://x.y"),
    ).toBe("Fix run_job in x the docs at");
  });

  it("keeps bare hosts and the text around them", () => {
    for (const line of [
      `under both "site.com" and "www.site.com"`,
      `strip a leading "www." from the domain`,
    ]) {
      expect(plainReportText(line)).toBe(line);
      const { html } = buildFirstLookEmail(input({ summary: `Head\n${line}` }));
      expect(html).toContain(line.replace(/"/g, "&quot;"));
    }
  });

  it("removes a scheme URL but keeps its quotes, brackets and what follows", () => {
    expect(plainReportText(`see "https://x.y/z" now`)).toBe(`see "" now`);
    expect(plainReportText(`see 'http://x.y/a?b=1' (or [ftp://x.y]) then`)).toBe(
      `see '' (or []) then`,
    );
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
    const { text } = buildFirstLookEmail(input({ summary, findingCount: 1 }));
    expect(text).toContain(
      `    retry once.\n    ${ENDING}\n\nAlso recorded: [Noise] load_config runs 3 times.`,
    );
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
