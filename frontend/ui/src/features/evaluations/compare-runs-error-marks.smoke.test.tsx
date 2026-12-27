// @vitest-environment jsdom
/**
 * The run comparison marks a task error and a scorer error on each run's line of a case the
 * way the traces page marks a failed trace, as run detail's result rows do. What the page
 * says, where it says it and what it counts stay as they are; a case that simply has no
 * result or no score is not marked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, within } from "@testing-library/react";
import {
  POLICY,
  QUALITY,
  fixtureResult,
  fixtureRun,
  fixtureScore,
} from "./compare/__tests__/paired-fixture";
import { caseGroup, cellAt, columnTexts } from "./compare/__tests__/table-grid";
import { lookOf, traceErrorMark } from "./compare/__tests__/trace-error-mark";
import type { RunBundle } from "./compare/model";

vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));

const hooks = vi.hoisted(() => ({ useEvaluationRunDetails: vi.fn() }));
vi.mock("./hooks", () => hooks);

import { CompareRunsView } from "./views/compare-runs-view";

/** Two runs, `a` the baseline, each failing somewhere on each of three cases. */
const RUNS: RunBundle[] = [
  {
    run: fixtureRun("a", 1, "a", "2026-11-01T00:00:00Z"),
    results: [
      // The task raised and nothing was scored: the line says so once, across its scorers.
      fixtureResult("a", "tc-1", "Ticket 1", [], {
        status: "errored",
        taskError: "Upstream timeout",
        candidateOutput: null,
      }),
      // The judge failed without a message.
      fixtureResult(
        "a",
        "tc-2",
        "Ticket 2",
        [fixtureScore(QUALITY, null, ""), fixtureScore(POLICY, 0)],
        { status: "errored" },
      ),
      // Returned, but nothing was scored.
      fixtureResult("a", "tc-3", "Ticket 3", [], { status: "not_scored" }),
    ],
  },
  {
    run: fixtureRun("b", 2, "b", "2026-11-02T00:00:00Z"),
    results: [
      // The task returned, then the judge raised.
      fixtureResult(
        "b",
        "tc-1",
        "Ticket 1",
        [fixtureScore(QUALITY, null, "judge timed out"), fixtureScore(POLICY, 0)],
        { status: "errored" },
      ),
      // The task raised, but a scorer still recorded a value: the failure is in the output.
      fixtureResult("b", "tc-2", "Ticket 2", [fixtureScore(QUALITY, 0.4)], {
        status: "errored",
        taskError: "Ran out of time",
        candidateOutput: null,
      }),
      // No result for case 3.
    ],
  },
];

beforeEach(() => {
  hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
    ids.map((id) => ({
      data: RUNS.find((x) => x.run.id === id),
      isLoading: false,
      isError: false,
    })),
  );
});
afterEach(() => cleanup());

function mount() {
  render(
    <CompareRunsView
      projectId="p1"
      runIds={["a", "b"]}
      baselineId="a"
      onChangeBaseline={vi.fn()}
      onChangeRuns={vi.fn()}
      inspected={null}
      onInspect={vi.fn()}
    />,
  );
}

/** The element reading `label` in the cell under `header` on `runId`'s line of a case. */
const labelIn = (input: string, runId: string, header: string, label: string) =>
  within(cellAt(caseGroup(input), runId, header)).getByText(label);

describe("CompareRunsView — error marks", () => {
  it("marks each run's task and scorer errors the way the traces list marks a failed trace", () => {
    mount();
    const marks = [
      // The baseline's own line too.
      labelIn("Ticket 1", "a", QUALITY, "Task error"),
      labelIn("Ticket 1", "b", QUALITY, "Scorer error"),
      labelIn("Ticket 2", "a", QUALITY, "Scorer error"),
      labelIn("Ticket 2", "b", "Output", "Task error"),
      labelIn("Ticket 2", "b", POLICY, "Task error"),
    ];
    const traceLook = lookOf(traceErrorMark());
    expect(traceLook).toContain("text-danger");
    for (const mark of marks) expect(lookOf(mark)).toEqual(traceLook);
  });

  it("leaves a missing result, a missing score and a failed task's message unmarked", () => {
    mount();
    const unmarked = [
      labelIn("Ticket 3", "b", "Output", "No result in this run"),
      labelIn("Ticket 3", "a", QUALITY, "Not scored"),
      labelIn("Ticket 1", "a", QUALITY, "Upstream timeout"),
    ];
    for (const el of unmarked) {
      expect(el.className).not.toContain("text-danger");
      expect(el.className).not.toContain("bg-danger-soft");
    }
  });

  it("says the same words in the same cells", () => {
    mount();
    expect(columnTexts(caseGroup("Ticket 1"), QUALITY)).toEqual([
      "Task error·Upstream timeout",
      "Scorer error",
    ]);
    expect(columnTexts(caseGroup("Ticket 2"), QUALITY)).toEqual(["Scorer error", "40.0%"]);
    expect(columnTexts(caseGroup("Ticket 2"), "Output")).toEqual(["a output", "Task error"]);
    expect(columnTexts(caseGroup("Ticket 2"), POLICY)).toEqual(["0.0%", "Task error"]);
  });
});
