import { afterEach, describe, expect, it, vi } from "vitest";
import { FIRST_LOOK_COPY } from "@traceroot/core/loops";
import {
  buildFirstLookEmail as build,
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
  loopName: "First look",
  runId: "run_1",
  status: "succeeded",
  agentStatus: "submitted",
  summary: REPORT,
  findingCount: 4,
  signalsAvailable: true,
  ...over,
});

const APP = "https://app.example.test";
const UNSUBSCRIBE = `${APP}/api/email/unsubscribe?t=tok`;
const READER = { firstName: "Ada", unsubscribeUrl: UNSUBSCRIBE };
const buildFirstLookEmail = (over: FirstLookEmailInput, reader: FirstLookReader = READER) =>
  build(over, reader);
const LOOPS = `${APP}/projects/proj_1/loops`;
const LOOP = `${LOOPS}/loop_1`;
// As the app's Loops table links a Loop's signals.
const SIGNALS = `${APP}/projects/proj_1/signals?${new URLSearchParams({
  filters: '[{"field":"loop","op":"in","value":["First look"]}]',
})}`;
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
    // The wordmark, the opt-out line and the slot the provider fills with the postal address.
    expect(html).toContain('alt="traceroot"');
    expect(html).toContain(`>${C.optOut}</a>`);
    expect(html).toContain("<!--traceroot:postal-address-->");
    expect(text.trimEnd().endsWith(`${C.optOut}: ${UNSUBSCRIBE}`)).toBe(true);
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
      expect(html).toContain(`>npx -y traceroot-cli@latest loops create</code>`);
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
    expect(html).toContain("<strong>1. Setup</strong>");
    const body =
      "410 of 520 runs in the last 7 days are a single model call with no parent step. Fixing it shows each job as one run you can follow. Example trace 0a1b2c3d.";
    expect(html).toContain(`${body}</p>`);
    expect(text).toContain(`1. Setup\n${body}`);
    for (const part of [html, text]) {
      expect(part).not.toContain("wrap run_job with @observe");
      expect(part).not.toMatch(/Fix prompt|When you're done|When you&#39;re done/);
      expect(part).not.toContain("What to fix first");
    }
    expect(html).not.toContain("<pre");
  });

  it("has one button, to the run's Loop's signals, and no link to a review", () => {
    const { html, text } = buildFirstLookEmail(input());
    expect(html.split("padding:11px 20px")).toHaveLength(2);
    expect(html).toContain(`<a href="${esc(SIGNALS)}"`);
    expect(html).toContain(`>${C.viewResultsButton}</a>`);
    expect(text).toContain(`${C.viewResultsButton}: ${SIGNALS}`);
    // The button comes after the report and before the closing.
    expect(html.indexOf(C.viewResultsButton)).toBeGreaterThan(html.indexOf("Looks healthy"));
    expect(html.indexOf(C.viewResultsButton)).toBeLessThan(html.indexOf("</code>"));
    expect(hrefs(html).sort()).toEqual([esc(SIGNALS), LOOPS, UNSUBSCRIBE].sort());
    expect(html + text).not.toContain("review=");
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
      `${C.viewResultsButton}: https://app.traceroot.ai/projects/proj_1/signals?filters=`,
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
    expect(html).not.toMatch(/<script|<img src=x|<b>|onerror=/);
    expect(hrefs(html).some((h) => h.includes("evil"))).toBe(false);
    expect(text).not.toContain("evil.example/x");
    expect(html).toContain("&amp; &#39;quotes&#39;");
    expect(hrefs(html).sort()).toEqual([esc(SIGNALS), LOOPS, UNSUBSCRIBE].sort());
  });

  it("keeps mail clients from linking a host in the report's HTML, and leaves the text part as written", () => {
    const summary = [
      "Calls to api.vendor.example time out.",
      "What to fix first:",
      "1. [Bug] Replies send users to acme-billing.example/reset. Config lives in agent.py.",
      "Fix prompt: Remove the acme-billing.example/reset link from agent.py.",
    ].join("\n");
    const { html, text } = buildFirstLookEmail(input({ summary, findingCount: 1 }));
    expect(html).toContain("api.&#8203;vendor.&#8203;example time out.");
    expect(html).toContain("acme-billing.&#8203;example/reset. Config lives in agent.&#8203;py.");
    expect(html).not.toMatch(/acme-billing\.example/);
    // The email's own words are untouched.
    expect(html).toContain(">npx -y traceroot-cli@latest loops create</code>");
    expect(text).toContain("Replies send users to acme-billing.example/reset.");
    expect(text).not.toContain("Remove the acme-billing.example/reset link");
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
    expect(html.indexOf(C.more(5))).toBeLessThan(html.indexOf("Looks healthy"));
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
    // An all-clear has nothing to look at: no button.
    expect(email.html).not.toContain(C.viewResultsButton);
    expect(email.text).not.toContain(C.viewResultsButton);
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
    expect(email.html).toContain(`<a href="${LOOP}"`);
    expect(email.html).toContain(`>${C.viewResultsButton}</a>`);
    expect(email.text).toContain(`${C.viewResultsButton}: ${LOOP}`);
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

  it("renders a run without a summary", () => {
    const { html } = buildFirstLookEmail(input({ summary: null, findingCount: 2 }));
    expect(html).toContain(C.more(2));
  });
});

describe("links", () => {
  it("opens the run's Loop's signals, or its Loop page with none to show, and the Loops page", () => {
    expect(firstLookResultsUrl(input())).toBe(SIGNALS);
    expect(firstLookResultsUrl(input({ signalsAvailable: false }))).toBe(LOOP);
    expect(firstLookResultsUrl(input({ findingCount: 0 }))).toBe(LOOP);
    expect(firstLookLoopsUrl({ projectId: "p/1 x" })).toBe(`${APP}/projects/p%2F1%20x/loops`);
  });

  it("sends the reader to the Loop page where findings make no signals", () => {
    const { html, text } = buildFirstLookEmail(input({ signalsAvailable: false }));
    expect(html).toContain(`<a href="${LOOP}"`);
    expect(text).toContain(`${C.viewResultsButton}: ${LOOP}`);
    expect(html + text).not.toContain("/signals");
  });
});
