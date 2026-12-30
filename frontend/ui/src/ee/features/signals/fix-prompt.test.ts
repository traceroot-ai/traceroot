import { describe, expect, it } from "vitest";
import type { SignalDetail } from "./hooks";
import { buildSignalFixPrompt } from "./fix-prompt";

function makeDetail(overrides: Partial<SignalDetail["signal"]> = {}): SignalDetail {
  return {
    merged: false,
    grouping: true,
    signal: {
      id: "sig_1",
      detectorId: "det_1",
      detectorName: "Timeout Detector",
      source: { kind: "detector" },
      title: "Repeated tool timeouts",
      status: "open",
      hitCount: 12,
      firstSeenAt: "2026-12-20T00:00:00Z",
      lastSeenAt: "2026-12-29T00:00:00Z",
      createTime: "2026-12-20T00:00:00Z",
      criteriaCovers: "Tool calls timing out after 30s",
      criteriaExcludes: "Client cancellations",
      criteriaValidated: true,
      reopenSeq: 0,
      rca: { currentState: "completed", canonicalFindingId: "find_1" },
      canonicalRca: {
        findingId: "find_1",
        reopenSeq: 0,
        traceId: "tr_rca",
        sessionId: "sess_1",
        result: "Increase timeout budget and add exponential backoff.",
      },
      rcaHistory: [],
      ...overrides,
    },
    hits: [
      {
        runId: "run_1",
        traceId: "tr_1",
        findingId: "find_1",
        seenAt: "2026-12-29T00:00:00Z",
        traceStartTime: "2026-12-29T00:00:00Z",
      },
      {
        runId: "run_2",
        traceId: "tr_rca",
        findingId: "find_2",
        seenAt: "2026-12-28T00:00:00Z",
        traceStartTime: "2026-12-28T00:00:00Z",
      },
    ],
    window: { from: "2026-12-22T00:00:00Z", to: "2026-12-29T00:00:00Z", granularity: "day" },
    hitSeries: [],
    statusEvents: [],
  };
}

describe("buildSignalFixPrompt", () => {
  it("returns null when no RCA result exists or it is blank", () => {
    expect(buildSignalFixPrompt(makeDetail({ canonicalRca: null }), "proj_1")).toBeNull();
    expect(
      buildSignalFixPrompt(
        makeDetail({
          canonicalRca: {
            findingId: "f1",
            reopenSeq: 0,
            traceId: null,
            sessionId: null,
            result: "   ",
          },
        }),
        "proj_1",
      ),
    ).toBeNull();
  });

  it("includes signal context, deduplicated trace IDs, recommendation, and the approved Loops ending", () => {
    const prompt = buildSignalFixPrompt(makeDetail(), "proj 1", "https://app.traceroot.ai");
    expect(prompt).not.toBeNull();
    expect(prompt).toContain("Repeated tool timeouts");
    expect(prompt).toContain("Detector: Timeout Detector");
    expect(prompt).toContain("Tool calls timing out after 30s");
    expect(prompt).toContain("Client cancellations");
    expect(prompt).toContain("`tr_rca`");
    expect(prompt).toContain("`tr_1`");
    expect(prompt!.match(/`tr_rca`/g)).toHaveLength(1);
    expect(prompt).toContain("Increase timeout budget and add exponential backoff.");
    expect(prompt).toContain(
      "When you're done, show me a short before and after: what my TraceRoot traces showed before this change and what they'll show now. Then tell me in one line how TraceRoot Loops can keep improving my app by watching for problems like this and suggesting the next fix: https://app.traceroot.ai/projects/proj%201/loops",
    );
  });

  it("notes when the RCA came from an earlier opening before reopen", () => {
    const prompt = buildSignalFixPrompt(makeDetail({ reopenSeq: 2 }), "proj_1");
    expect(prompt).toContain("earlier opening, before the signal reopened");
  });

  it("formats loop and deleted_loop sources clearly", () => {
    const loopPrompt = buildSignalFixPrompt(
      makeDetail({
        detectorName: null,
        source: { kind: "loop", loopId: "l1", loopName: "Weekly Audit", firstLook: false },
      }),
      "proj_1",
    );
    expect(loopPrompt).toContain("Source: Loop: Weekly Audit");

    const deletedLoopPrompt = buildSignalFixPrompt(
      makeDetail({
        detectorName: null,
        source: { kind: "deleted_loop" },
      }),
      "proj_1",
    );
    expect(deletedLoopPrompt).toContain("Source: Loop (deleted)");
  });
});
