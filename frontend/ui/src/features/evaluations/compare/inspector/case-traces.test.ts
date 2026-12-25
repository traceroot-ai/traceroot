import { describe, expect, it } from "vitest";
import { ApiError } from "@/lib/api/errors";
import type { TraceDetail } from "@/types/api";
import { fixtureResult, fixtureRun } from "../__tests__/paired-fixture";
import { caseTrace } from "./case-traces";

const RUN = fixtureRun("run-1", 1, "baseline-v1", "2026-11-01T10:00:00.000Z");
const TRACE = { trace_id: "trace-1", spans: [] } as unknown as TraceDetail;
const idle = { data: undefined, error: null, missing: false };

describe("caseTrace", () => {
  it("says a run with no result for the case has nothing to show", () => {
    expect(caseTrace(undefined, RUN, idle)).toEqual({ kind: "no_result" });
  });

  it("rebuilds a result that reported no trace, as run detail does", () => {
    const result = fixtureResult("run-1", "case-1", "Ticket 1", []);
    const side = caseTrace(result, RUN, idle);
    expect(side.kind).toBe("reconstructed");
    expect(side.kind === "reconstructed" && side.trace.trace_id).toBe("eval-run-1-case-1");
  });

  it("shows a reported trace, loading or loaded", () => {
    const result = fixtureResult("run-1", "case-1", "Ticket 1", [], { traceId: "trace-1" });
    expect(caseTrace(result, RUN, idle)).toEqual({
      kind: "reported",
      traceId: "trace-1",
      trace: undefined,
      error: null,
    });
    expect(caseTrace(result, RUN, { ...idle, data: TRACE })).toEqual({
      kind: "reported",
      traceId: "trace-1",
      trace: TRACE,
      error: null,
    });
  });

  it("rebuilds a reported trace that is missing, under the result's own id", () => {
    const result = fixtureResult("run-1", "case-1", "Ticket 1", [], { traceId: "trace-1" });
    const side = caseTrace(result, RUN, {
      data: undefined,
      error: new ApiError(404, "Trace not found"),
      missing: true,
    });
    expect(side.kind).toBe("missing");
    expect(side.kind === "missing" && [side.traceId, side.trace.trace_id]).toEqual([
      "trace-1",
      "eval-run-1-case-1",
    ]);
  });

  it("keeps any other failure on the reported trace, for the panel to show", () => {
    const result = fixtureResult("run-1", "case-1", "Ticket 1", [], { traceId: "trace-1" });
    const error = new ApiError(403, { message: "Data outside retention window" });
    expect(caseTrace(result, RUN, { data: undefined, error, missing: false })).toEqual({
      kind: "reported",
      traceId: "trace-1",
      trace: undefined,
      error,
    });
    // A failed refetch of a trace already loaded keeps what it had.
    expect(caseTrace(result, RUN, { data: TRACE, error, missing: false })).toEqual({
      kind: "reported",
      traceId: "trace-1",
      trace: TRACE,
      error: null,
    });
  });
});
