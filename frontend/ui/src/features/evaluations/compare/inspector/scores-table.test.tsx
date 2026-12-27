// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import type { ResultComparison } from "@/lib/eval/comparison";
import { fixtureResult, fixtureScore, QUALITY } from "../__tests__/paired-fixture";
import { lookOf, traceErrorMark } from "../__tests__/trace-error-mark";
import { inferMetricFormat } from "../metric-format";
import type { ScorerColumn } from "../model";
import { ScoresTable } from "./scores-table";

afterEach(() => cleanup());

const column: ScorerColumn = {
  name: QUALITY,
  valueType: "numeric",
  direction: "higher_is_better",
  format: inferMetricFormat("numeric", [0.5]),
};

describe("ScoresTable", () => {
  it("reads the row the comparison reads when a scorer has two versions", () => {
    const superseded = {
      ...fixtureScore(QUALITY, 0.9),
      id: "v1",
      scorerVersion: "1",
      explanation: "Old judge.",
    };
    const current = {
      ...fixtureScore(QUALITY, 0.6),
      id: "v2",
      scorerVersion: "2",
      explanation: "Current judge.",
    };
    // The superseded row is listed last, so a plain find would take it.
    const result = fixtureResult("run-1", "case-1", "Ticket 1", [current, superseded]);
    render(
      <ScoresTable
        scorers={[column]}
        baseline={{ result, heading: "Baseline · #1", dot: "#000" }}
        candidate={{ result: undefined, heading: "Candidate · #2", dot: "#000" }}
        comparison={null}
      />,
    );
    const row = within(screen.getByRole("table")).getByText(QUALITY).closest("tr")!;
    expect(within(row).getByText("Current judge.")).toBeTruthy();
    expect(within(row).queryByText("Old judge.")).toBeNull();
    expect(within(row).getByText(/60\.0%/)).toBeTruthy();
    expect(within(row).getByText("No result")).toBeTruthy();
  });

  it("says a score wasn't loaded when the result limit cut its run off", () => {
    const result = fixtureResult("run-1", "case-1", "Ticket 1", [fixtureScore(QUALITY, 0.9)]);
    render(
      <ScoresTable
        scorers={[column]}
        baseline={{ result: undefined, heading: "Baseline · #1", dot: "#000", notLoaded: true }}
        candidate={{ result, heading: "Candidate · #2", dot: "#000", notLoaded: true }}
        comparison={null}
      />,
    );
    const row = screen.getByText(QUALITY).closest("tr")!;
    expect(within(row).getByText("Not loaded")).toBeTruthy();
    expect(within(row).queryByText("No result")).toBeNull();
    expect(within(row).getByText("90.0%")).toBeTruthy();
  });

  it("shows a numeric pair's change when another run records text for the scorer", () => {
    // The column reads as labels, since a run outside this pair recorded text; the pair
    // compared numbers, and its cell says so.
    const labels: ScorerColumn = {
      name: QUALITY,
      valueType: "categorical",
      direction: "none",
      format: inferMetricFormat("categorical", [0.4, 0.8]),
    };
    const result = (runId: string, value: number) =>
      fixtureResult(runId, "case-1", "Ticket 1", [fixtureScore(QUALITY, value)]);
    render(
      <ScoresTable
        scorers={[labels]}
        baseline={{ result: result("run-1", 0.4), heading: "Baseline · #1", dot: "#000" }}
        candidate={{ result: result("run-2", 0.8), heading: "Candidate · #2", dot: "#000" }}
        comparison={
          {
            scorerCells: [
              {
                scorerName: QUALITY,
                scorerVersion: "1",
                valueType: "numeric",
                direction: "higher_is_better",
                candidateValue: 0.8,
                baselineValue: 0.4,
                delta: 0.4,
                classification: "improved",
              },
            ],
          } as unknown as ResultComparison
        }
      />,
    );
    const row = within(screen.getByRole("table")).getByText(QUALITY).closest("tr")!;
    expect(within(row).queryByText("No change")).toBeNull();
    expect(within(row).getByText(/\+0\.4/).className).toContain("text-emerald-600");
  });

  it("reads a change too small for the column's unit as one, and only an equal score as no change", () => {
    const row = (from: number, to: number, classification: string) => {
      const result = (runId: string, value: number) =>
        fixtureResult(runId, "case-1", "Ticket 1", [fixtureScore(QUALITY, value)]);
      const { unmount } = render(
        <ScoresTable
          scorers={[column]}
          baseline={{ result: result("run-1", from), heading: "Baseline · #1", dot: "#000" }}
          candidate={{ result: result("run-2", to), heading: "Candidate · #2", dot: "#000" }}
          comparison={
            {
              scorerCells: [
                {
                  scorerName: QUALITY,
                  scorerVersion: "1",
                  valueType: "numeric",
                  direction: "higher_is_better",
                  candidateValue: to,
                  baselineValue: from,
                  delta: to - from,
                  classification,
                },
              ],
            } as unknown as ResultComparison
          }
        />,
      );
      const cells = [...screen.getByText(QUALITY).closest("tr")!.querySelectorAll("td")];
      const shown = cells.slice(1).map((td) => td.textContent);
      unmount();
      return shown;
    };
    // The summary and the filters count these as improved and regressed.
    expect(row(0.8504, 0.8506, "improved")).toEqual(["85.0%", "85.1%", "+<0.1 pp"]);
    expect(row(0.8504, 0.85, "regressed")).toEqual(["85.0%", "85.0%", "−<0.1 pp"]);
    expect(row(0.85, 0.85, "unchanged")).toEqual(["85.0%", "85.0%", "No change"]);
  });

  it("marks a task error and a scorer error the way the traces list marks a failed trace", () => {
    const failedTask = fixtureResult("run-1", "case-1", "Ticket 1", [], {
      status: "errored",
      taskError: "Upstream timeout",
      candidateOutput: null,
    });
    const failedJudge = fixtureResult("run-2", "case-1", "Ticket 1", [
      fixtureScore(QUALITY, null, "judge timed out"),
    ]);
    render(
      <ScoresTable
        scorers={[column]}
        baseline={{ result: failedTask, heading: "Baseline · #1", dot: "#000" }}
        candidate={{ result: failedJudge, heading: "Candidate · #2", dot: "#000" }}
        comparison={null}
      />,
    );
    const row = within(screen.getByRole("table")).getByText(QUALITY).closest("tr")!;
    const traceLook = lookOf(traceErrorMark());
    expect(lookOf(within(row).getByText("Task error"))).toEqual(traceLook);
    expect(lookOf(within(row).getByText("Scorer error"))).toEqual(traceLook);
    // The scorer's message still follows in full.
    expect(within(row).getByText("judge timed out")).toBeTruthy();
  });

  it("leaves a missing result and a missing score unmarked", () => {
    const unscored = fixtureResult("run-2", "case-1", "Ticket 1", [], { status: "not_scored" });
    render(
      <ScoresTable
        scorers={[column]}
        baseline={{ result: undefined, heading: "Baseline · #1", dot: "#000" }}
        candidate={{ result: unscored, heading: "Candidate · #2", dot: "#000" }}
        comparison={null}
      />,
    );
    const row = screen.getByText(QUALITY).closest("tr")!;
    for (const label of ["No result", "Not scored"]) {
      expect(within(row).getByText(label).className).not.toContain("text-danger");
    }
  });
});
