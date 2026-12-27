// @vitest-environment jsdom
/**
 * The N-run "Run Comparison" page: 2+ runs lined up case-by-case, anchored on the
 * baseline. Runs on the baseline's dataset (compared by the stable `datasetId`) align
 * by dataset-row id; runs on a different dataset align by shared (canonical) input — so
 * a mixed selection compares fine and a same-dataset pair keeps exact row identity even
 * alongside cross-dataset runs. Each case is a group with one line per run. Asserts the
 * scorer columns, each run's line in a case's group, the baseline legend,
 * that Input collapses when the runs agree, cross-dataset (and 3-run mixed) alignment,
 * the duplicate-input rules on both sides (a baseline's duplicate rows stay distinct and
 * a lone cross case fills each of them; a cross run's own extra occurrences of one input
 * are dropped keep-first), and that the removed chrome (swap / main score / status /
 * filter tabs / verdict) is gone while a click on a row opens its case.
 *
 * Fixture: the ticket-routing lab (opus #41 baseline vs sonnet #42) sharing two
 * dataset rows; ticket-05 routes differently between the two runs.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent, within } from "@testing-library/react";

vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));

const hooks = vi.hoisted(() => ({ useEvaluationRunDetails: vi.fn() }));
vi.mock("./hooks", () => hooks);

import { runsLegendNow } from "./compare/__tests__/runs-menu";
import { cellAt, summaryGroup } from "./compare/__tests__/table-grid";
import { withTableLayout } from "./compare/__tests__/table-layout";
import { CompareRunsView } from "./views/compare-runs-view";

const SCORERS = ["routing_accuracy", "is_known_category"];

const score = (name: string, v: number) => ({
  id: `${name}-id`,
  scorerName: name,
  scorerVersion: "v1",
  numericValue: v,
  boolValue: null,
  stringValue: null,
  passed: null,
  explanation: null,
  error: null,
});

const result = (
  caseId: string,
  input: string,
  output: string,
  scores: { routing_accuracy: number; is_known_category: number },
) => ({
  id: `${caseId}-r`,
  runId: "r",
  evaluationId: "ev1",
  testCaseId: caseId,
  traceId: `tr-${caseId}`,
  input,
  expectedOutput: "billing",
  candidateOutput: output,
  baselineOutput: null,
  status: "passed",
  change: null,
  taskError: null,
  durationMs: 2100,
  cost: 0.01,
  createTime: "2026-07-26T10:00:00.000Z",
  scores: [
    score("routing_accuracy", scores.routing_accuracy),
    score("is_known_category", scores.is_known_category),
  ],
  comparison: null,
});

const runDetail = (id: string, runNumber: number, ver: string) => ({
  id,
  runNumber,
  candidateVersion: ver,
  evaluationId: "ev1",
  evaluationName: "ticket-routing-quality",
  datasetId: "ds1",
  datasetName: "ticket-routing",
  datasetVersionId: "dv1",
  datasetVersionLabel: "v3",
  status: "completed",
});

// Two shared rows; ticket-05 routes billing (opus) vs account_management (sonnet).
const OPUS = {
  run: runDetail("opus", 41, "opus"),
  results: [
    result("ticket-01", "Ticket 1: my invoice looks wrong", "billing", {
      routing_accuracy: 1,
      is_known_category: 1,
    }),
    result("ticket-05", "Ticket 5: my card was double-charged and I want a refund", "billing", {
      routing_accuracy: 1,
      is_known_category: 1,
    }),
  ],
};
const SONNET = {
  run: runDetail("sonnet", 42, "sonnet"),
  results: [
    result("ticket-01", "Ticket 1: my invoice looks wrong", "billing", {
      routing_accuracy: 1,
      is_known_category: 1,
    }),
    result(
      "ticket-05",
      "Ticket 5: my card was double-charged and I want a refund",
      "account_management",
      { routing_accuracy: 0, is_known_category: 1 },
    ),
  ],
};

const RESP: Record<string, unknown> = { opus: OPUS, sonnet: SONNET };

// The table draws only the cases near the screen, and jsdom lays nothing out.
withTableLayout();

beforeEach(() => {
  hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
    ids.map((id) => ({ data: RESP[id], isLoading: false, isError: false })),
  );
});
afterEach(() => cleanup());

const mount = (baselineId = "opus") => {
  const onInspect = vi.fn();
  render(
    <CompareRunsView
      projectId="p1"
      runIds={["opus", "sonnet"]}
      baselineId={baselineId}
      onChangeBaseline={vi.fn()}
      onChangeRuns={vi.fn()}
      inspected={null}
      onInspect={onInspect}
    />,
  );
  return onInspect;
};

/** The run legend's chip for the baseline run, in the Runs menu. */
const baselineChip = () =>
  within(runsLegendNow())
    .getAllByRole("button")
    .find((chip) => chip.textContent?.includes("Baseline")) as HTMLElement;

describe("CompareRunsView — N-run diff table", () => {
  it("renders one column per scorer", () => {
    mount();
    for (const s of SCORERS) {
      expect(screen.getAllByRole("columnheader", { name: new RegExp(s) }).length).toBeGreaterThan(
        0,
      );
    }
  });

  it("shows each run's output in the case's group, and a shared input once", () => {
    mount();
    const row = screen
      .getByText(/double-charged and I want a refund/)
      .closest("tbody") as HTMLElement;
    // Both runs' outputs are shown (baseline billing, candidate account_management).
    expect(within(row).getByText("account_management")).toBeTruthy();
    expect(within(row).getAllByText("billing").length).toBeGreaterThan(0);
    // The input is identical across both runs → shown once (not once per run).
    expect(within(row).getAllByText(/double-charged and I want a refund/)).toHaveLength(1);
  });

  it("names the selected baseline in the run legend", () => {
    mount("opus");
    // The baseline run's chip carries the "Baseline" badge.
    expect(baselineChip().textContent).toContain("#41 opus");
  });

  it("falls back to the oldest run as the baseline when the URL names none", () => {
    // Run numbers restart per evaluation: sonnet is #2 of a newer evaluation, opus is #41
    // of an older one. With no baseline in the URL, the earliest-started run anchors.
    const R: Record<string, unknown> = {
      opus: {
        ...OPUS,
        run: { ...OPUS.run, startedAt: "2026-07-20T10:00:00.000Z" },
      },
      sonnet: {
        ...SONNET,
        run: {
          ...runDetail("sonnet", 2, "sonnet"),
          evaluationId: "ev2",
          evaluationName: "ticket-routing-v2",
          startedAt: "2026-07-25T10:00:00.000Z",
        },
      },
    };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({ data: R[id], isLoading: false, isError: false })),
    );
    render(
      <CompareRunsView
        projectId="p1"
        runIds={["sonnet", "opus"]}
        baselineId={null}
        onChangeBaseline={vi.fn()}
        onChangeRuns={vi.fn()}
        inspected={null}
        onInspect={vi.fn()}
      />,
    );
    expect(baselineChip().textContent).toContain("ticket-routing-quality #41 opus");
  });

  it("shows a regression delta against the baseline in the cells", () => {
    mount("opus");
    const row = screen
      .getByText(/double-charged and I want a refund/)
      .closest("tbody") as HTMLElement;
    // sonnet routes ticket-05 wrong: routing_accuracy 0% vs baseline 100% → −100.0 pp.
    expect(within(row).getByText("−100.0 pp")).toBeTruthy();
  });

  it("shows a rubric score's change in points, not as a percentage", () => {
    // routing_accuracy on a 1–5 rubric: opus scores ticket-05 a 4, sonnet a 5.
    const rubric = (run: typeof OPUS, v: number) => ({
      ...run,
      results: run.results.map((r) =>
        r.testCaseId === "ticket-05"
          ? { ...r, scores: [score("routing_accuracy", v), score("is_known_category", 1)] }
          : { ...r, scores: [score("routing_accuracy", 4), score("is_known_category", 1)] },
      ),
    });
    const resp: Record<string, unknown> = { opus: rubric(OPUS, 4), sonnet: rubric(SONNET, 5) };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({ data: resp[id], isLoading: false, isError: false })),
    );
    mount();
    const row = screen
      .getByText(/double-charged and I want a refund/)
      .closest("tbody") as HTMLElement;
    expect(within(row).getByText("+1")).toBeTruthy();
    expect(within(row).queryByText("+100.0 pp")).toBeNull();
  });

  it("shows a whole-point rubric change as a whole number despite float noise", () => {
    // 4.1 - 3.1 is 0.9999999999999996 in floating point.
    const rubric = (run: typeof OPUS, v: number) => ({
      ...run,
      results: run.results.map((r) =>
        r.testCaseId === "ticket-05"
          ? { ...r, scores: [score("routing_accuracy", v), score("is_known_category", 1)] }
          : { ...r, scores: [score("routing_accuracy", 4), score("is_known_category", 1)] },
      ),
    });
    const resp: Record<string, unknown> = { opus: rubric(OPUS, 3.1), sonnet: rubric(SONNET, 4.1) };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({ data: resp[id], isLoading: false, isError: false })),
    );
    mount();
    const row = screen
      .getByText(/double-charged and I want a refund/)
      .closest("tbody") as HTMLElement;
    expect(within(row).getByText("+1")).toBeTruthy();
    expect(within(row).queryByText("+1.00")).toBeNull();
  });

  it("filters rows by the search box", () => {
    mount();
    expect(screen.getByText(/my invoice looks wrong/)).toBeTruthy();
    fireEvent.change(screen.getByPlaceholderText("Search..."), {
      target: { value: "double-charged" },
    });
    expect(screen.queryByText(/my invoice looks wrong/)).toBeNull();
    expect(screen.getByText(/double-charged/)).toBeTruthy();
  });

  it("has none of the removed chrome", () => {
    const onInspect = mount();
    expect(screen.queryByRole("button", { name: /Swap/ })).toBeNull();
    expect(screen.queryByText("Main score")).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Status" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Regressions/ })).toBeNull();
    expect(screen.queryByText("Regression")).toBeNull();
    // A click on a row opens its case in the trace panel, against the baseline.
    fireEvent.click(screen.getByText(/double-charged and I want a refund/));
    expect(onInspect).toHaveBeenCalledWith({ caseToken: "id:ticket-05", pair: ["opus", "sonnet"] });
  });

  it("compares runs across datasets by shared input (no refusal)", () => {
    // The other run is on a DIFFERENT dataset, so its cases carry different
    // (dataset-scoped) testCaseIds — but the same inputs. Old behaviour refused; the
    // new behaviour aligns on the shared inputs.
    const OTHER = {
      run: { ...SONNET.run, datasetId: "ds2", datasetName: "tickets-v2", datasetVersionId: "dv2" },
      results: [
        // Same inputs as OPUS, but different testCaseIds (a different dataset).
        result("tc_other_01", "Ticket 1: my invoice looks wrong", "billing", {
          routing_accuracy: 1,
          is_known_category: 1,
        }),
        result(
          "tc_other_05",
          "Ticket 5: my card was double-charged and I want a refund",
          "account_management",
          { routing_accuracy: 0, is_known_category: 1 },
        ),
      ],
    };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({
        data: id === "sonnet" ? OTHER : RESP[id],
        isLoading: false,
        isError: false,
      })),
    );
    mount();
    // Not blocked: no "needs the same dataset" refusal.
    expect(screen.queryByText(/needs the same dataset/)).toBeNull();
    // Both shared inputs align into rows despite disjoint testCaseIds.
    expect(screen.getByText(/my invoice looks wrong/)).toBeTruthy();
    const row = screen
      .getByText(/double-charged and I want a refund/)
      .closest("tbody") as HTMLElement;
    // Aligned pair still produces the regression delta against the baseline.
    expect(within(row).getByText("−100.0 pp")).toBeTruthy();
  });

  it("shows the shared-input empty state when cross-dataset runs share no inputs", () => {
    const OTHER = {
      run: { ...SONNET.run, datasetId: "ds2", datasetName: "tickets-v2", datasetVersionId: "dv2" },
      results: [
        result("tc_other_99", "A wholly unrelated question about API keys", "billing", {
          routing_accuracy: 1,
          is_known_category: 1,
        }),
      ],
    };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({
        data: id === "sonnet" ? OTHER : RESP[id],
        isLoading: false,
        isError: false,
      })),
    );
    mount();
    expect(screen.getByText(/share no inputs in common/)).toBeTruthy();
  });

  it("still aligns same-dataset runs by testCaseId, not input", () => {
    // Same dataset, IDENTICAL testCaseIds, but the inputs were edited to differ. The
    // rows must still line up (by id) — proving the common path did not switch to
    // input-keying.
    const EDITED = {
      run: SONNET.run,
      results: [
        result("ticket-01", "EDITED input text one", "billing", {
          routing_accuracy: 1,
          is_known_category: 1,
        }),
        result("ticket-05", "EDITED input text five", "account_management", {
          routing_accuracy: 0,
          is_known_category: 1,
        }),
      ],
    };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({
        data: id === "sonnet" ? EDITED : RESP[id],
        isLoading: false,
        isError: false,
      })),
    );
    mount();
    // Both ids intersect → ticket-05 aligns and its regression delta is computed,
    // even though the two runs now carry different input text for that id.
    expect(screen.getByText("−100.0 pp")).toBeTruthy();
    // Both runs' (now-differing) inputs are shown for the edited case.
    expect(screen.getByText("EDITED input text five")).toBeTruthy();
  });

  it("aligns 3 runs on one dataset by testCaseId even when the dataset was renamed", () => {
    // Three runs on the SAME dataset (datasetId ds1), but the dataset was renamed between
    // runs, so they carry different datasetNames. Detection keys off the stable datasetId,
    // NOT the mutable name — so this stays a same-dataset comparison (testCaseId alignment):
    // a 3rd run never flips the set to fuzzy input matching, and edited inputs still line up.
    const B = {
      run: { ...runDetail("sonnet", 42, "sonnet"), datasetName: "ticket-routing-v2" },
      results: [
        result("ticket-01", "Ticket 1: my invoice looks wrong", "billing", {
          routing_accuracy: 1,
          is_known_category: 1,
        }),
        result("ticket-05", "EDITED five (sonnet)", "account_management", {
          routing_accuracy: 0,
          is_known_category: 1,
        }),
      ],
    };
    const C = {
      run: { ...runDetail("haiku", 43, "haiku"), datasetName: "ticket-routing-v3" },
      results: [
        result("ticket-01", "Ticket 1: my invoice looks wrong", "billing", {
          routing_accuracy: 1,
          is_known_category: 1,
        }),
        result("ticket-05", "EDITED five (haiku)", "account_management", {
          routing_accuracy: 0,
          is_known_category: 1,
        }),
      ],
    };
    const R: Record<string, unknown> = { opus: OPUS, sonnet: B, haiku: C };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({ data: R[id], isLoading: false, isError: false })),
    );
    render(
      <CompareRunsView
        projectId="p1"
        runIds={["opus", "sonnet", "haiku"]}
        baselineId="opus"
        onChangeBaseline={vi.fn()}
        onChangeRuns={vi.fn()}
        inspected={null}
        onInspect={vi.fn()}
      />,
    );
    // Same datasetId across all three → NOT cross-dataset, despite the differing names.
    // ticket-05 aligns by row id across all three (its inputs were edited apart) → the
    // regression delta is computed and BOTH candidates' edited inputs are shown.
    const row = screen.getByText("EDITED five (sonnet)").closest("tbody") as HTMLElement;
    expect(within(row).getByText("EDITED five (haiku)")).toBeTruthy();
    expect(within(row).getAllByText("−100.0 pp").length).toBeGreaterThan(0);
  });

  it("keeps a same-dataset pair on testCaseId when a cross-dataset run joins the selection", () => {
    // A and B are on ds1 (B's ticket-05 input was EDITED, same testCaseId); C is on a
    // DIFFERENT dataset ds2 with matching inputs. The A/B pair must still align by row id
    // — so B's edited-input case is NOT dropped by the global switch to input matching —
    // while C aligns by shared input. (Regression guard for the single-global-flag bug.)
    const B = {
      run: SONNET.run, // ds1
      results: [
        result("ticket-01", "Ticket 1: my invoice looks wrong", "billing", {
          routing_accuracy: 1,
          is_known_category: 1,
        }),
        result("ticket-05", "EDITED-B double-charged", "account_management", {
          routing_accuracy: 0,
          is_known_category: 1,
        }),
      ],
    };
    const C = {
      run: {
        ...runDetail("haiku", 43, "haiku"),
        datasetId: "ds2",
        datasetName: "tickets-v2",
        datasetVersionId: "dv2",
      },
      results: [
        result("tc_other_01", "Ticket 1: my invoice looks wrong", "billing", {
          routing_accuracy: 1,
          is_known_category: 1,
        }),
        result(
          "tc_other_05",
          "Ticket 5: my card was double-charged and I want a refund",
          "account_management",
          { routing_accuracy: 0, is_known_category: 1 },
        ),
      ],
    };
    const R: Record<string, unknown> = { opus: OPUS, sonnet: B, haiku: C };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({ data: R[id], isLoading: false, isError: false })),
    );
    render(
      <CompareRunsView
        projectId="p1"
        runIds={["opus", "sonnet", "haiku"]}
        baselineId="opus"
        onChangeBaseline={vi.fn()}
        onChangeRuns={vi.fn()}
        inspected={null}
        onInspect={vi.fn()}
      />,
    );
    // The edited-input case survived: B's edited text is shown (aligned to A by row id,
    // not dropped for differing from A's input), and its regression delta is present.
    const row = screen.getByText("EDITED-B double-charged").closest("tbody") as HTMLElement;
    expect(within(row).getAllByText("−100.0 pp").length).toBeGreaterThan(0);
  });

  it("keeps a baseline's duplicate-input rows distinct in cross-dataset mode, filling both with the shared cross case", () => {
    // The BASELINE run has TWO dataset rows carrying the SAME input (occurrence-distinct
    // testCaseIds, differing scores). A cross-dataset run shares that input. The two baseline
    // rows must STAY two rows (they're distinct dataset rows) — never globally collapsed by
    // input. Alignment is a PLAIN input lookup: the lone cross-dataset case simply fills BOTH
    // duplicate rows (no occurrence pairing / consume-once), so its value appears in each.
    const DUP = "Ticket 9: refund status for order 7788";
    const BASE = {
      run: runDetail("opus", 41, "opus"), // ds1
      results: [
        result("dup-a", DUP, "billing", { routing_accuracy: 1, is_known_category: 1 }),
        result("dup-b", DUP, "billing", { routing_accuracy: 0, is_known_category: 1 }),
      ],
    };
    const CROSS = {
      run: { ...runDetail("sonnet", 42, "sonnet"), datasetId: "ds2", datasetName: "tickets-v2" },
      // A distinctive 3300ms duration lets us see the value land in both rows (3.3s per row)
      // and count twice in the pair's mean latency (n=2).
      results: [
        {
          ...result("x1", DUP, "billing", { routing_accuracy: 1, is_known_category: 1 }),
          durationMs: 3300,
        },
      ],
    };
    const R: Record<string, unknown> = { opus: BASE, sonnet: CROSS };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({ data: R[id], isLoading: false, isError: false })),
    );
    mount();
    // The two occurrence-distinct baseline rows are NOT collapsed away: the duplicate input
    // renders in BOTH rows, so it appears twice — and dup-b's distinct baseline score (0%)
    // survives alongside dup-a's (100%) rather than being dropped.
    expect(screen.getAllByText(DUP)).toHaveLength(2);
    expect(screen.getAllByText("0.0%").length).toBeGreaterThan(0);
    expect(screen.getAllByText("100.0%").length).toBeGreaterThan(0);
    // The single cross case fills BOTH duplicate rows (plain input lookup): its 3.3s per-row
    // duration shows in each row, and the pair's mean latency covers both rows.
    expect(screen.getAllByText("3.3s").length).toBeGreaterThanOrEqual(2);
    const latency = screen.getByText("2.1s → 3.3s").closest("td") as HTMLElement;
    expect(within(latency).getByText("n=2")).toBeTruthy();
  });

  it("keeps same-dataset duplicate-input cases distinct when a cross-dataset run joins", () => {
    // A (baseline) and B are BOTH on dataset X (ds1) and each carry two cases with the SAME
    // input "Hello" but distinct testCaseIds (the SDK disambiguates same-input cases by
    // occurrence) and distinct outputs/scores. C is on a DIFFERENT dataset Y (ds2) with a
    // single "Hello" case. C's presence makes the selection cross-dataset — which must NOT
    // collapse A/B's two "Hello" rows into one: A and B still compare case-2 exactly by
    // testCaseId, while C's lone case fills BOTH "Hello" rows (plain input lookup).
    const A = {
      run: runDetail("opus", 41, "opus"), // ds1 = dataset X
      results: [
        result("case-1", "Hello", "A-case1-out", { routing_accuracy: 1, is_known_category: 1 }),
        result("case-2", "Hello", "A-case2-out", { routing_accuracy: 1, is_known_category: 1 }),
      ],
    };
    const B = {
      run: runDetail("sonnet", 42, "sonnet"), // ds1 = dataset X (same as A)
      results: [
        result("case-1", "Hello", "B-case1-out", { routing_accuracy: 1, is_known_category: 1 }),
        // Distinct score from A's case-2 (0 vs 1) → a regression delta proves alignment.
        result("case-2", "Hello", "B-case2-out", { routing_accuracy: 0, is_known_category: 1 }),
      ],
    };
    const C = {
      run: {
        ...runDetail("haiku", 43, "haiku"),
        datasetId: "ds2", // dataset Y
        datasetName: "tickets-v2",
        datasetVersionId: "dv2",
      },
      // One "Hello" case; a distinctive 4400ms duration lets us see it land in both rows.
      results: [
        {
          ...result("tc_y_1", "Hello", "C-out", { routing_accuracy: 1, is_known_category: 1 }),
          durationMs: 4400,
        },
      ],
    };
    const R: Record<string, unknown> = { opus: A, sonnet: B, haiku: C };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({ data: R[id], isLoading: false, isError: false })),
    );
    render(
      <CompareRunsView
        projectId="p1"
        runIds={["opus", "sonnet", "haiku"]}
        baselineId="opus"
        onChangeBaseline={vi.fn()}
        onChangeRuns={vi.fn()}
        inspected={null}
        onInspect={vi.fn()}
      />,
    );
    // (a) + (b): TWO rows for the duplicate input — case-2 is NOT dropped, and BOTH A and B
    // show their case-2 values (they align by testCaseId across the same dataset).
    const row1 = screen.getByText("A-case1-out").closest("tbody") as HTMLElement;
    const row2 = screen.getByText("A-case2-out").closest("tbody") as HTMLElement;
    expect(row1).not.toBe(row2);
    expect(within(row2).getByText("B-case2-out")).toBeTruthy();
    // B's case-2 regresses against A's case-2 (0% vs 100%) → the delta proves exact
    // by-testCaseId alignment survived the cross-dataset run joining.
    expect(within(row2).getAllByText("−100.0 pp").length).toBeGreaterThan(0);
    // (c): C's lone case fills BOTH "Hello" rows (plain input lookup) — its value shows in each.
    expect(screen.getAllByText("C-out")).toHaveLength(2);
    expect(within(row1).getByText("C-out")).toBeTruthy();
    expect(within(row2).getByText("C-out")).toBeTruthy();
    // (d): C's per-row duration (4.4s) shows in both rows, and both count in its mean latency.
    expect(screen.getAllByText("4.4s").length).toBeGreaterThanOrEqual(2);
    // The pair's summary line counts both rows: n=2, not just the one case.
    expect(
      within(cellAt(summaryGroup(), "haiku", "Latency")).getByText("2.1s → 4.4s"),
    ).toBeTruthy();
    expect(within(cellAt(summaryGroup(), "haiku", "Latency")).getByText("n=2")).toBeTruthy();
  });

  it("takes only a cross-dataset run's FIRST case for an input it measured more than once", () => {
    // The mirror of the baseline-side duplicate cases above: here the duplicate input is on
    // the CROSS run's side and the baseline has a single row for it, so there is nothing to
    // hang the extra occurrences on. They can't be paired by occurrence either — a case's
    // `occurrence` is a slot allocated within ONE dataset's history (a delete leaves a gap),
    // not a portable ordinal, so dataset Y's 2nd copy of an input means nothing relative to
    // dataset X's. So the lookup is keep-first: the baseline row takes the cross run's FIRST
    // case for that input and its later duplicates are dropped, exactly as any of its cases
    // the baseline has no row for already are.
    const DUP = "Ticket 9: refund status for order 7788";
    const BASE = {
      run: runDetail("opus", 41, "opus"), // ds1, ONE row for DUP
      results: [result("only-a", DUP, "billing", { routing_accuracy: 1, is_known_category: 1 })],
    };
    const CROSS = {
      run: { ...runDetail("sonnet", 42, "sonnet"), datasetId: "ds2", datasetName: "tickets-v2" },
      // Two cases for the SAME input, with durations that tell the three candidate
      // behaviours apart: keep-first → 3.3s, keep-last → 7.7s, counting both → 5.5s mean.
      results: [
        {
          ...result("x1", DUP, "cross-first", { routing_accuracy: 1, is_known_category: 1 }),
          durationMs: 3300,
        },
        {
          ...result("x2", DUP, "cross-second", { routing_accuracy: 0, is_known_category: 1 }),
          durationMs: 7700,
        },
      ],
    };
    const R: Record<string, unknown> = { opus: BASE, sonnet: CROSS };
    hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
      ids.map((id) => ({ data: R[id], isLoading: false, isError: false })),
    );
    mount();
    // One row: the two runs agree on the aligning input, so Input collapses to a single value.
    expect(screen.getAllByText(DUP)).toHaveLength(1);
    // The FIRST cross case fills it; the second never appears.
    expect(screen.getByText("cross-first")).toBeTruthy();
    expect(screen.queryByText("cross-second")).toBeNull();
    // ...and only the first contributes to the cross run's mean latency, so the dropped
    // duplicate can't move it.
    expect(screen.getByText("3.3s")).toBeTruthy();
    expect(screen.getByText("2.1s → 3.3s")).toBeTruthy();
    expect(screen.queryByText(/7\.7s/)).toBeNull();
    expect(screen.queryByText(/5\.5s/)).toBeNull();
  });
});
