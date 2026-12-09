import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock global fetch
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

import { readDetectorWindowSummary, readTraceFindings } from "../findings-reader.js";

const START = new Date("2026-06-01T00:00:00.000Z");
const END = new Date("2026-06-08T00:00:00.000Z");

describe("readTraceFindings", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GETs the trace findings scoped to the project and returns them", async () => {
    const rows = [{ finding_id: "f1", summary: "[Slow] hit", payload: '[{"detectorId":"d1"}]' }];
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ findings: rows }) });

    const findings = await readTraceFindings("proj-1", "trace-1");

    expect(findings).toEqual(rows);
    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain("/api/v1/internal/traces/trace-1/findings");
    expect(url).toContain("project_id=proj-1");
  });
});

describe("readDetectorWindowSummary", () => {
  beforeEach(() => vi.clearAllMocks());

  it("GETs detector-window-summary with project_id and window bounds, returns the data map", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: { d1: { finding_count: 3, run_count: 9, sample_trace_ids: ["t-abc"] } },
      }),
    });

    const summary = await readDetectorWindowSummary("proj-1", START, END);

    expect(summary).toEqual({
      d1: { finding_count: 3, run_count: 9, sample_trace_ids: ["t-abc"] },
    });

    const url = mockFetch.mock.calls[0][0] as string;
    expect(url).toContain("/api/v1/internal/detector-window-summary");
    expect(url).toContain("project_id=proj-1");
    expect(url).toContain(`start_after=${encodeURIComponent(START.toISOString())}`);
    expect(url).toContain(`end_before=${encodeURIComponent(END.toISOString())}`);
  });

  it("sends the X-Internal-Secret header", async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {} }) });

    await readDetectorWindowSummary("proj-1", START, END);

    const headers = mockFetch.mock.calls[0][1].headers;
    expect(headers).toHaveProperty("X-Internal-Secret");
  });

  it("throws on a non-ok response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: async () => "boom",
    });

    await expect(readDetectorWindowSummary("proj-1", START, END)).rejects.toThrow(
      "Backend API error: 500",
    );
  });

  it("passes include_summaries=true and returns sample_summaries", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        data: {
          d1: {
            finding_count: 3,
            run_count: 9,
            sample_trace_ids: ["t-abc"],
            sample_summaries: ["payments charge timed out 4x", "parse_invoice error swallowed"],
          },
        },
      }),
    });

    const summary = await readDetectorWindowSummary("proj-1", START, END, {
      includeSummaries: true,
    });

    expect(mockFetch.mock.calls[0][0]).toContain("include_summaries=true");
    expect(summary.d1.sample_summaries).toHaveLength(2);
  });

  it("omits include_summaries by default", async () => {
    mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ data: {} }) });
    await readDetectorWindowSummary("proj-1", START, END);
    expect(mockFetch.mock.calls[0][0]).not.toContain("include_summaries");
  });
});
