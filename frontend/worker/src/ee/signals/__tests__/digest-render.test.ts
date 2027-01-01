import { describe, expect, it, vi } from "vitest";

vi.mock("@traceroot/core", () => ({
  EMAIL_COLORS: {
    ink: "#0B1015",
    muted: "#5F646B",
    border: "#DFDFDF",
    surface: "#F4F4F6",
    white: "#FFFFFF",
    accent: "#14B8B0",
  },
  escapeHtml: (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  emailHeaderLines: {
    signals: (newCount: number, reopened: number) => ({
      line1: `${newCount + reopened} OPEN`,
      line2: `${newCount} NEW ${reopened} REOPENED`,
    }),
  },
  renderEmailCard: (p: {
    header: { line1: string; line2: string };
    title: string;
    bodyHtml: string;
    buttonUrl: string;
    footerText: string;
  }) =>
    `<card header="${p.header.line1} / ${p.header.line2}" title="${p.title}" button="${p.buttonUrl}">${p.bodyHtml}<footer>${p.footerText}</footer></card>`,
}));

import {
  buildSignalDigestBlocks,
  buildSignalDigestEmail,
  digestHeadline,
  signalUrl,
} from "../digest-render.js";
import type { DigestItem } from "../digest.js";

const item = (over: Partial<DigestItem> = {}): DigestItem => ({
  signalId: "sig1",
  title: "Timeout <swallowed>",
  detectorId: "det1",
  detectorName: "Failure",
  kind: "new",
  hitCount: 3,
  summary: "The tool error is <returned> as data.",
  ...over,
});

describe("signal digest rendering", () => {
  const items = [
    item(),
    item({ signalId: "sig2", kind: "reopened" }),
    item({ signalId: "sig3", hitCount: 12, summary: "  " }),
  ];

  it("summarises the counts per kind", () => {
    expect(digestHeadline(items, "Shop")).toBe("Signals in Shop: 2 new, 1 reopened");
  });

  it("links each signal to the Signals page that opens it", () => {
    expect(signalUrl("p 1", item())).toBe(
      "http://localhost:3000/projects/p%201/signals?signalId=sig1",
    );
  });

  it("builds Slack sections per kind with escaped titles and the summary, never RCA", () => {
    const blocks = buildSignalDigestBlocks({ projectId: "p1", projectName: "Shop", items }) as {
      type: string;
      text?: { text: string };
    }[];
    const texts = blocks.map((b) => b.text?.text ?? "");
    expect(texts).toContain("*New*");
    expect(texts).toContain("*Reopened*");
    expect(texts.some((t) => t.includes("Ongoing"))).toBe(false);
    const first = texts.find((t) => t.includes("sig1"))!;
    expect(first).toContain("Timeout &lt;swallowed&gt;");
    expect(first).toContain("· Failure · 3 hits");
    expect(first).toContain(">The tool error is &lt;returned&gt; as data.");
    expect(texts.find((t) => t.includes("sig2"))).toContain(">The tool error");
    // A signal without a summary gets no empty quote line.
    expect(texts.find((t) => t.includes("sig3"))).toContain("· 12 hits");
    expect(texts.find((t) => t.includes("sig3"))).not.toContain("\n>");
    expect(texts.some((t) => /RCA|Root cause/.test(t))).toBe(false);
  });

  it("stays under Slack's block limit and says how many were left out", () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      item({ signalId: `s${i}`, kind: "reopened" }),
    );
    const blocks = buildSignalDigestBlocks({ projectId: "p", projectName: "P", items: many }) as {
      type: string;
      elements?: { text: string }[];
    }[];
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(blocks.find((b) => b.type === "context")?.elements?.[0].text).toBe("+15 more signals");
  });

  it("lists at most 45 signals in the email and says how many were left out", () => {
    const many = [
      ...Array.from({ length: 30 }, (_, i) => item({ signalId: `n${i}` })),
      ...Array.from({ length: 30 }, (_, i) => item({ signalId: `o${i}`, kind: "reopened" })),
    ];
    const email = buildSignalDigestEmail({ projectId: "p", projectName: "P", items: many });
    expect(email.text.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(45);
    expect(email.text).toContain("+15 more signals");
    expect(email.html).toContain("+15 more signals");
    expect(email.html).not.toContain("signalId=o15");
    // The header counts every signal in the digest, not only the rows listed.
    expect(email.html).toContain('header="60 OPEN / 30 NEW 30 REOPENED"');
  });

  it("bounds a long summary in Slack and email", () => {
    const long = item({ summary: "x".repeat(1000) });
    const blocks = buildSignalDigestBlocks({
      projectId: "p",
      projectName: "P",
      items: [long],
    }) as { text?: { text: string } }[];
    const line = blocks.map((b) => b.text?.text ?? "").find((t) => t.includes("sig1"))!;
    expect(line.length).toBeLessThan(600);
    const email = buildSignalDigestEmail({ projectId: "p", projectName: "P", items: [long] });
    expect(email.text).toContain(`  ${"x".repeat(299)}…`);
    expect(email.text).not.toContain("x".repeat(300));
  });

  it("builds the email with the same content, escaped", () => {
    const email = buildSignalDigestEmail({ projectId: "p1", projectName: "Shop <x>", items });
    expect(email.subject).toBe("[traceroot] Signals in Shop <x>: 2 new, 1 reopened");
    expect(email.text).toContain("New:\n- Timeout <swallowed> · Failure · 3 hits");
    expect(email.text).toContain(
      "New:\n- Timeout <swallowed> · Failure · 3 hits\n  The tool error is <returned> as data.",
    );
    expect(email.html).toContain("The tool error is &lt;returned&gt; as data.");
    expect(`${email.text}${email.html}`).not.toMatch(/RCA|Root cause/);
    expect(email.html).toContain("Timeout &lt;swallowed&gt;");
    expect(email.html).not.toContain("<swallowed>");
    expect(email.html).toContain('button="http://localhost:3000/projects/p1/signals"');
    const manage = "http://localhost:3000/projects/p1/settings/notifications";
    expect(email.html).toContain("signal notifications are on for the Shop &lt;x&gt; project");
    expect(email.html).toContain(`href="${manage}"`);
    expect(email.text).toContain(`Manage notifications: ${manage}`);
  });

  it("renders finding evidence alongside covers in Slack and email when present", () => {
    const withEvidence = item({
      title: "Agent runs missing LLM spans",
      summary: "Agent traces with no LLM child spans",
      evidence: "44 of 45 agent runs contain no LLM span",
    });
    const blocks = buildSignalDigestBlocks({
      projectId: "p1",
      projectName: "Shop",
      items: [withEvidence],
    }) as { text?: { text: string } }[];
    const slackText = blocks.map((b) => b.text?.text ?? "").find((t) => t.includes("sig1"))!;
    expect(slackText).toContain(
      ">44 of 45 agent runs contain no LLM span\n>Agent traces with no LLM child spans",
    );

    const email = buildSignalDigestEmail({
      projectId: "p1",
      projectName: "Shop",
      items: [withEvidence],
    });
    expect(email.text).toContain(
      "- Agent runs missing LLM spans · Failure · 3 hits\n  44 of 45 agent runs contain no LLM span\n  Agent traces with no LLM child spans",
    );
    expect(email.html).toContain("44 of 45 agent runs contain no LLM span");
    expect(email.html).toContain("Agent traces with no LLM child spans");
  });

  it("drops a trailing high surrogate when truncating evidence at the cap", () => {
    const atBoundary = `${"a".repeat(298)}😀tail`;
    const email = buildSignalDigestEmail({
      projectId: "p1",
      projectName: "Shop",
      items: [item({ evidence: atBoundary, summary: "" })],
    });
    expect(email.text).toContain(`  ${"a".repeat(298)}…`);
    expect(email.text).not.toMatch(/[\uD800-\uDBFF]…/);
  });
});
