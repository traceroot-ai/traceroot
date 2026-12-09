import { describe, expect, it } from "vitest";
import { automaticRcaModelInput, formatAutomaticRcaRequest } from "../automatic-rca.ts";

const evidence = {
  traceId: "t1",
  hasGitHub: false,
  findings: [{ number: 1, detectorName: "Checkout", signalTitle: null, summary: "Slow\nresponse" }],
};

describe("automatic RCA requests across worker and agent versions", () => {
  it.each(["signal", "detector"] as const)(
    "keeps the %s task readable for an older agent",
    (mode) => {
      const request = formatAutomaticRcaRequest(mode, evidence);
      expect(request).toContain(
        mode === "signal" ? "### <number>. <detector name>" : "Report one root cause",
      );
      expect(request).toContain("- Root cause:");
      // A replay uses the current platform instructions even if the saved wording differs.
      const stored = request.replace(
        "Perform the platform's automatic root-cause analysis",
        "Earlier platform wording",
      );
      const input = automaticRcaModelInput(stored);
      expect(input.task).not.toContain("Earlier platform wording");
      expect(input.task).toContain("- Root cause:");
      expect(JSON.parse(input.data)).toEqual(evidence);
    },
  );

  it("keeps the whole request from an older worker as data", () => {
    const legacy = "A detector fired on this trace.\n\nTrace ID: t1";
    const input = automaticRcaModelInput(legacy);
    expect(input.task).toContain("one section per hit");
    expect(input.task).not.toContain("t1");
    expect(JSON.parse(input.data)).toEqual({ request: legacy });
  });
});

it.each(["signal", "detector"] as const)(
  "preserves later %s hits after an oversized first summary",
  (mode) => {
    const request = formatAutomaticRcaRequest(mode, {
      ...evidence,
      findings: [
        { ...evidence.findings[0], summary: "x".repeat(50_000) },
        { number: 2, detectorName: "Second", signalTitle: "later signal", summary: "later cause" },
      ],
    });
    const parsed = JSON.parse(automaticRcaModelInput(request).data);
    expect(parsed.findings).toHaveLength(2);
    expect(parsed.findings[0].summary).toContain("42000 chars omitted");
    expect(parsed.findings[0].summary.length).toBeLessThan(8100);
    expect(parsed.findings[1]).toEqual({
      number: 2,
      detectorName: "Second",
      signalTitle: "later signal",
      summary: "later cause",
    });
    expect(request).toContain(mode === "signal" ? "one section per hit" : "Report one root cause");
  },
);
