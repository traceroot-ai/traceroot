import { afterEach, describe, expect, it, vi } from "vitest";
import { buildFirstLookReport, FIRST_LOOK_COPY, LOOP_LIMITS } from "@traceroot/core/loops/pure";
import { withProductFooter } from "@traceroot/core/email";
import {
  buildFirstLookEmail as build,
  firstLookEmailBody,
  firstLookLoopsUrl,
  firstLookResultsUrl,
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
  metadata: { toolCalls: 14 },
  runId: "run_1",
  status: "succeeded",
  agentStatus: "submitted",
  summary: REPORT,
  findingCount: 4,
  tracesRead: 8,
  ...over,
});

const APP = "https://app.example.test";
const UNSUBSCRIBE = `${APP}/api/email/unsubscribe?t=tok`;
const READER = { firstName: "Ada", unsubscribeUrl: UNSUBSCRIBE };
const buildFirstLookEmail = (over: FirstLookEmailInput, reader: FirstLookReader = READER) =>
  build(over, reader);
const LOOPS = `${APP}/projects/proj_1/loops`;
const LOOP = `${LOOPS}/loop_1`;
const RESULTS = `${LOOP}?report=run_1`;
const C = FIRST_LOOK_COPY.email;
/** Text as the HTML part writes it. */
const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/'/g, "&#39;").replace(/"/g, "&quot;");

/** Product words the email never shows the reader. */
const FORBIDDEN = /\b(signals?|hits?|detectors?)\b/i;

/** What a reader sees: tags, attribute values and comments removed. */
function visibleText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<style[\s\S]*?<\/style>/g, " ")
    .replace(/<[^>]*>/g, " ");
}
const hrefs = (html: string) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]!);

vi.stubEnv("NEXT_PUBLIC_APP_URL", APP);
afterEach(() => vi.stubEnv("NEXT_PUBLIC_APP_URL", APP));

describe("buildFirstLookEmail", () => {
  it("uses each variant's subject, all under 70 characters", () => {
    expect(buildFirstLookEmail(input()).subject).toBe(C.subject.findings);
    for (const subject of Object.values(C.subject)) expect(subject.length).toBeLessThanOrEqual(70);
  });

  it("lays out the product email card, signed by no one", () => {
    const { html, text } = buildFirstLookEmail(input());
    expect(html).toContain("FIRST LOOK");
    expect(html).toContain("4 WAYS TO IMPROVE YOUR AGENT");
    expect(html).toContain(">Hi Ada,</p>");
    expect(text.startsWith("Hi Ada,\n\n")).toBe(true);
    expect(html).toContain(esc(C.opening.findings("Shop")));
    // The report's first line, in bold, right after the opening.
    expect(html).toContain(
      "<strong>4 fixes worth making; the biggest: most runs are split into lone calls you cannot follow.</strong>",
    );
    // The wordmark, the opt-out line and the postal address.
    expect(html).toContain('alt="traceroot"');
    expect(html).toContain(`>${C.optOut}</a>`);
    expect(text).toContain(`${C.optOut}: ${UNSUBSCRIBE}`);
    const product = build(input(), READER, "product");
    expect(withProductFooter(product)).toEqual({ text, html });
    for (const part of [text, html]) expect(part.split("989 Market St")).toHaveLength(2);
    // No author.
    for (const part of [html, text]) expect(part).not.toMatch(/Best,|Xinwei|CEO/);
  });

  it("ends every variant with the closing, the CLI command and the Set up a Loop link", () => {
    for (const over of [
      {},
      { status: "quiet", findingCount: 0, summary: "Looks healthy: cost." },
      { status: "quiet", agentStatus: "budget_exhausted", findingCount: 0 },
    ] as Partial<FirstLookEmailInput>[]) {
      const { html, text } = buildFirstLookEmail(input(over));
      const closing = `${C.closing.before}${C.closing.command}${C.closing.after}`;
      expect(text).toContain(`${closing}\n${C.setUpLoopLink}: ${LOOPS}`);
      expect(html).toContain(`>${C.closing.command}</code>`);
      expect(html).toContain(`<a href="${LOOPS}"`);
      expect(html.indexOf(`>${C.setUpLoopLink}</a>`)).toBeGreaterThan(html.indexOf("</code>"));
    }
  });

  it("greets with Hi, when there is no name to use", () => {
    const { html, text } = buildFirstLookEmail(input(), { ...READER, firstName: null });
    expect(html).toContain(">Hi,</p>");
    expect(text.startsWith("Hi,\n")).toBe(true);
  });

  it("shows each item's title and text, the same in both parts, and never its fix prompt", () => {
    const { html, text } = buildFirstLookEmail(input());
    for (const [title, body] of [
      [
        "1. Setup",
        "410 of 520 runs in the last 7 days are a single model call with no parent step. Fixing it shows each job as one run you can follow. Example trace 0a1b2c3d.",
      ],
      [
        "2. Cost",
        "One grading step costs $31 of $58 in this window. Using a smaller model there could save up to $31. Example trace 4e5f6a7b.",
      ],
      [
        "3. Bug",
        "23 replies in 9 sessions stop at the 2,000-token limit but report success. Example trace 8c9d0e1f.",
      ],
      [
        "4. Noise",
        "The fetch_config step appears 4,100 times and records nothing. Example trace 2a3b4c5d.",
      ],
    ]) {
      expect(html).toContain(`<strong>${title}</strong>`);
      expect(html).toContain(`${body}</p>`);
      expect(text).toContain(`${title}\n${body}`);
    }
    expect(firstLookEmailBody(input()).namesEveryFinding).toBe(true);
    for (const part of [html, text]) {
      expect(part).not.toContain("wrap run_job with @observe");
      expect(part).not.toMatch(/Fix prompt|When you're done|When you&#39;re done/);
      expect(part).not.toContain("What to fix first");
    }
    expect(html).not.toContain("<pre");
  });

  it("has one button to this exact run and no link to a transcript", () => {
    const { html, text } = buildFirstLookEmail(input());
    expect(html.split("padding:11px 20px")).toHaveLength(2);
    expect(html).toContain(`<a href="${esc(RESULTS)}"`);
    expect(html).toContain(`>${C.viewResultsButton}</a>`);
    expect(text).toContain(`${C.viewResultsButton}: ${RESULTS}`);
    // The button comes after the report and before the closing.
    expect(html.indexOf(C.viewResultsButton)).toBeGreaterThan(html.indexOf("records nothing"));
    expect(html.indexOf(C.viewResultsButton)).toBeLessThan(html.indexOf("</code>"));
    expect(hrefs(html).sort()).toEqual([esc(RESULTS), LOOPS, UNSUBSCRIBE].sort());
    expect(html + text).not.toContain("?run=");
  });

  it("builds every link from NEXT_PUBLIC_APP_URL", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.traceroot.ai");
    const { html, text } = buildFirstLookEmail(input(), {
      ...READER,
      unsubscribeUrl: "https://app.traceroot.ai/api/email/unsubscribe?t=x",
    });
    for (const href of hrefs(html))
      expect(href).toMatch(/^https:\/\/(app\.traceroot\.ai|traceroot\.ai)\b/);
    expect(html + text).not.toContain("localhost");
    expect(text).toContain(`${C.setUpLoopLink}: https://app.traceroot.ai/projects/proj_1/loops`);
    expect(text).toContain(
      `${C.viewResultsButton}: https://app.traceroot.ai/projects/proj_1/loops/loop_1?report=run_1`,
    );
  });

  it("escapes everything the model wrote and never makes a link from it", () => {
    const summary = [
      `Headline with <script>alert("x")</script> & 'quotes'`,
      "What to fix first:",
      `1. [Bug] Replies "cut off" at <b>2,000</b> & more; see https://evil.example/x and [docs](https://evil.example/d) or [[k](a)](//evil.example/n).`,
      `Fix prompt: Set a="1" & keep b < 2 -> c in <img src=x onerror=alert(1)> config.py.`,
    ].join("\n");
    const { html, text } = buildFirstLookEmail(input({ summary, findingCount: 1 }));
    expect(html).not.toMatch(/<script|<img src=x|<b>|onerror=/i);
    expect(hrefs(html).some((h) => h.includes("evil"))).toBe(false);
    expect(text).not.toContain("evil.example/x");
    expect(html).toContain("&amp; &#39;quotes&#39;");
    expect(hrefs(html).sort()).toEqual([esc(RESULTS), LOOPS, UNSUBSCRIBE].sort());
  });

  it("breaks bare hosts in both parts while keeping trusted links intact", () => {
    const summary = [
      "Calls to api.vendor.example time out.",
      "What to fix first:",
      "1. [Bug] Replies send users to acme-billing.example/reset. Config lives in agent.py.",
      "Fix prompt: Remove the acme-billing.example/reset link from agent.py.",
    ].join("\n");
    const { html, text } = buildFirstLookEmail(input({ summary, findingCount: 1 }));
    for (const part of [text, html]) {
      expect(part).toContain("api.\u200bvendor.\u200bexample time out.");
      expect(part).toContain("acme-billing.\u200bexample/reset. Config lives in agent.\u200bpy.");
      expect(part).not.toMatch(/acme-billing\.example|api\.vendor|Remove the acme/);
      expect(part).toContain(RESULTS);
      expect(part).toContain(UNSUBSCRIBE);
    }
  });

  it("escapes the project's name", () => {
    const { html } = buildFirstLookEmail(input({ projectName: `<i>R&D</i> "x"` }));
    expect(html).toContain("arrived in &lt;i&gt;R&amp;D&lt;/i&gt; &quot;x&quot;, a Loop");
    expect(html).not.toContain("<i>R&D");
  });

  it("counts the items the report does not list, right after the last one", () => {
    const { html, text } = buildFirstLookEmail(input({ findingCount: 9 }));
    expect(html).toContain(C.more(5));
    expect(text).toContain(C.more(5));
    expect(html.indexOf(C.more(5))).toBeGreaterThan(html.indexOf("records nothing"));
    expect(firstLookEmailBody(input({ findingCount: 9 })).namesEveryFinding).toBe(false);
  });

  it("says the setup looks good after a scan that ran to its end and found nothing", () => {
    const summary =
      "Your app looks healthy: we checked setup, cost, speed and noise and found nothing worth fixing yet.\n\nLooks healthy: setup, cost, speed, noise, bugs.\n\nThis review covers 2 days.";
    const email = buildFirstLookEmail(
      input({ status: "quiet", agentStatus: "submitted", summary, findingCount: 0 }),
    );
    expect(email.variant).toBe("healthy");
    expect(email.subject).toBe(C.subject.healthy);
    expect(email.html).toContain("YOUR SETUP LOOKS GOOD");
    expect(email.html).toContain(esc(C.opening.healthy("Shop")));
    expect(email.html).toContain(`href="${RESULTS}"`);
    expect(email.text).toContain(`View report: ${RESULTS}`);
    // The opening says what was checked; the report itself is not repeated.
    expect(email.html + email.text).not.toContain("This review covers 2 days");
  });

  it("stays neutral when a finished scan recorded nothing but still lists items to fix", () => {
    const summary =
      "1 thing worth fixing.\n\nWhat to fix first:\n1. [Setup] Most runs have no session id.\nFix prompt: Pass session_id.\n\nLooks healthy: cost.";
    const email = buildFirstLookEmail(
      input({ status: "quiet", agentStatus: "submitted", summary, findingCount: 0 }),
    );
    expect(email.variant).toBe("neutral");
    expect(email.subject).toBe(C.subject.neutral);
    expect(email.html).toContain("YOUR FIRST SCAN IS READY");
    expect(email.html).toContain(esc(C.opening.neutral("Shop")));
    // It sends the reader to the results instead of listing them.
    expect(email.html).toContain(`>${C.neutralLine}</p>`);
    // It recorded nothing, so the results are the run's report on its Loop page.
    expect(email.html).toContain(`<a href="${RESULTS}"`);
    expect(email.html).toContain(`>${C.viewResultsButton}</a>`);
    expect(email.text).toContain(`${C.viewResultsButton}: ${RESULTS}`);
    expect(email.html + email.text).not.toContain("/signals");
    expect(email.html + email.text).not.toContain("Pass session_id");
  });

  it("shows none of the product's internal words to the reader", () => {
    for (const over of [
      {},
      { findingCount: 9 },
      { status: "quiet", findingCount: 0 },
      { status: "quiet", agentStatus: "budget_exhausted", findingCount: 0 },
    ] as Partial<FirstLookEmailInput>[]) {
      const { subject, text, html } = buildFirstLookEmail(input(over));
      expect(subject).not.toMatch(FORBIDDEN);
      expect(visibleText(html)).not.toMatch(FORBIDDEN);
      expect(text.replace(/https?:\/\/\S+/g, "")).not.toMatch(FORBIDDEN);
    }
  });

  it("omits the report button without content", () => {
    const email = buildFirstLookEmail(input({ summary: null }));
    expect(email.html + email.text).not.toContain("View report");
  });

  it("prefers saved blocks over conflicting legacy content and omits private fields", () => {
    const { reportV1 } = buildFirstLookReport(REPORT);
    for (const summary of [null, "Conflicting.\n1. Private."]) {
      const email = buildFirstLookEmail(
        input({ summary, metadata: { reportV1, raw: "Trace payload" } }),
      );
      for (const part of [email.html, email.text]) {
        expect(part).toContain("410 of 520");
        expect(part).toContain(RESULTS);
        expect(part).not.toMatch(
          /wrap run_job|Private|Trace payload|grade_answer|max_tokens|Stop tracing/,
        );
      }
    }
  });

  it.each([
    { agentStatus: "budget_exhausted" },
    { metadata: { toolCalls: LOOP_LIMITS.toolCalls } },
    { metadata: null },
    { tracesRead: LOOP_LIMITS.traceReads },
    { tracesRead: 0 },
    { summary: "Insufficient evidence.\nLooks healthy: cost." },
    { summary: "Your app looks healthy." },
    { summary: "Your app looks healthy.\nLooks healthy: cost." },
    {
      summary:
        "Your app looks healthy.\nLooks healthy: setup, noise, bugs. Insufficient evidence for cost or speed.",
    },
    {
      summary:
        "Your app looks healthy so far, but the review is incomplete.\nLooks healthy: setup, cost, speed, noise, bugs.",
    },
  ])("keeps uncertain outcomes neutral %o", (over) => {
    const email = buildFirstLookEmail(
      input({
        status: "quiet",
        findingCount: 0,
        summary: "Your app looks healthy.\nLooks healthy: setup, cost, speed, noise, bugs.",
        ...over,
      }),
    );
    expect(email.variant).toBe("neutral");
    expect(email.text).toContain(`View report: ${RESULTS}`);
    expect(email.html + email.text).not.toMatch(/looks healthy/i);
  });

  it("does not claim coverage of omitted findings", () => {
    const items = Array.from({ length: 6 }, (_, i) => `${i + 1}. [Cost] Repeated call ${i + 1}.`);
    for (const summary of [
      ["Issues", ...items].join("\n"),
      "Issues\n1. [Cost] " + "x".repeat(3_001),
    ]) {
      const run = input({ summary, findingCount: 6 });
      const email = buildFirstLookEmail(run);
      expect(email.text).not.toMatch(/Repeated call 6|x{550}/);
      expect(firstLookEmailBody(run).namesEveryFinding).toBe(false);
      expect(email.text).toContain(summary.includes("Repeated") ? C.more(1) : C.more(6));
    }
  });

  it("encodes the deployment, project, Loop and run links", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", APP + "/");
    expect(firstLookResultsUrl(input({ loopId: "a/b", runId: "1&run=2" }))).toBe(
      `${LOOPS}/a%2Fb?report=1%26run%3D2`,
    );
    expect(firstLookLoopsUrl({ projectId: "p/1 x" })).toBe(`${APP}/projects/p%2F1%20x/loops`);
  });
});
