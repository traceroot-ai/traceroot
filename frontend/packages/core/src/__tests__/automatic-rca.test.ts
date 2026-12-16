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
