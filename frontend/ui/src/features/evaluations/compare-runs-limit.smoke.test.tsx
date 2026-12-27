// @vitest-environment jsdom
/**
 * How many runs one comparison holds. Each run is a full read of its results and a line in
 * every case of the table, so the page's work grows with runs times cases: past the limit
 * no run is read, and no way into the comparison adds one more.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, screen, within, fireEvent } from "@testing-library/react";
import type { ComponentProps } from "react";
import {
  QUALITY,
  fixtureResult,
  fixtureRun,
  fixtureScore,
} from "./compare/__tests__/paired-fixture";
import type { RunBundle } from "./compare/model";
import type { RunRow } from "./types";

vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));

const hooks = vi.hoisted(() => ({
  useEvaluationRunDetails: vi.fn(),
  useEvaluationRuns: vi.fn(),
}));
vi.mock("./hooks", () => hooks);

import { NO_ANALYSIS } from "./compare/filters";
import { MAX_COMPARED_RUNS } from "./compare/run-limit";
import { openRuns } from "./compare/__tests__/runs-menu";
import { CompareRunsView } from "./views/compare-runs-view";

const MAX = MAX_COMPARED_RUNS;

/** `n` runs of one dataset, oldest first, each with one scored case. */
function manyRuns(n: number): RunBundle[] {
  return Array.from({ length: n }, (_, i) => {
    const id = `run-${String(i + 1).padStart(3, "0")}`;
    const startedAt = new Date(Date.UTC(2026, 10, 1, 10, i)).toISOString();
    return {
      run: fixtureRun(id, i + 1, `v${i + 1}`, startedAt),
      results: [fixtureResult(id, "case-1", "Ticket 1", [fixtureScore(QUALITY, 0.5 + i / 1000)])],
    };
  });
}
const RUNS = manyRuns(MAX + 5);
const ids = (n: number) => RUNS.slice(0, n).map((b) => b.run.id);
/** Runs the project has that no test compares at first, for the picker to offer. */
const SPARE: RunRow = RUNS[RUNS.length - 1].run;
const OTHER_SPARE: RunRow = RUNS[RUNS.length - 2].run;

beforeEach(() => {
  hooks.useEvaluationRunDetails.mockImplementation((_p: string, runIds: string[]) =>
    runIds.map((id) => ({
      data: RUNS.find((b) => b.run.id === id),
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
    })),
  );
  hooks.useEvaluationRuns.mockImplementation(() => ({
    data: { data: [SPARE, OTHER_SPARE], meta: { page: 0, limit: 50, total: 2 } },
    isLoading: false,
  }));
});
afterEach(() => cleanup());

const view = (
  runIds: string[],
  onChangeRuns: ComponentProps<typeof CompareRunsView>["onChangeRuns"] = vi.fn(),
  baselineId: string | null = null,
) => (
  <CompareRunsView
    projectId="p1"
    runIds={runIds}
    baselineId={baselineId}
    onChangeBaseline={vi.fn()}
    onChangeRuns={onChangeRuns}
    inspected={null}
    onInspect={vi.fn()}
  />
);
const lastRead = () => hooks.useEvaluationRunDetails.mock.lastCall?.[1] as string[];
const FULL_TEXT = `Up to ${MAX} runs can be compared at once. Remove one to add another.`;

describe("CompareRunsView — how many runs a comparison holds", () => {
  it("reads every run up to the limit", () => {
    render(view(ids(MAX)));
    expect(lastRead()).toEqual(ids(MAX));
    expect(screen.getByRole("button", { name: `Runs (${MAX})` })).toBeTruthy();
  });

  it("reads no run when the URL names more than it holds, and says why", () => {
    render(view(ids(MAX + 1)));
    expect(lastRead()).toEqual([]);
    expect(
      screen.getByText(`This link compares ${MAX + 1} runs. Up to ${MAX} can be compared at once.`),
    ).toBeTruthy();
    expect(screen.queryByText("Comparing…")).toBeNull();
  });

  it("compares the first runs the URL names", () => {
    const onChangeRuns = vi.fn();
    render(view(ids(MAX + 3), onChangeRuns));
    fireEvent.click(screen.getByRole("button", { name: `Compare the first ${MAX}` }));
    expect(onChangeRuns).toHaveBeenCalledWith(ids(MAX), null, NO_ANALYSIS, null);
  });

  it("keeps the URL's baseline among them, where the URL lists it", () => {
    const onChangeRuns = vi.fn();
    const all = ids(MAX + 3);
    const baseline = all[MAX + 1];
    render(view(all, onChangeRuns, baseline));
    fireEvent.click(screen.getByRole("button", { name: `Compare the first ${MAX}` }));
    expect(onChangeRuns).toHaveBeenCalledWith(
      [...all.slice(0, MAX - 1), baseline],
      baseline,
      NO_ANALYSIS,
      null,
    );
  });

  it("offers no run to add once it holds the most it can", async () => {
    render(view(ids(MAX)));
    const menu = await openRuns();
    const add = menu.getByRole("button", { name: "Add runs" });
    expect((add as HTMLButtonElement).disabled).toBe(true);
    expect(menu.getByText(FULL_TEXT)).toBeTruthy();
  });

  it("still adds runs below the limit", async () => {
    const onChangeRuns = vi.fn();
    render(view(ids(MAX - 1), onChangeRuns));
    fireEvent.click((await openRuns()).getByRole("button", { name: "Add runs" }));
    const picker = within(await screen.findByRole("dialog", { name: "Add runs" }));
    fireEvent.click(picker.getByRole("button", { name: new RegExp(`^#${SPARE.runNumber} `) }));
    expect(onChangeRuns).toHaveBeenCalledWith(
      [...ids(MAX - 1), SPARE.id],
      ids(1)[0],
      NO_ANALYSIS,
      null,
    );
  });

  it("stops offering runs in a picker left open as the comparison fills, keeping focus in it", async () => {
    const onChangeRuns = vi.fn();
    const { rerender } = render(view(ids(MAX - 1), onChangeRuns));
    fireEvent.click((await openRuns()).getByRole("button", { name: "Add runs" }));
    const picker = within(await screen.findByRole("dialog", { name: "Add runs" }));
    fireEvent.click(picker.getByRole("button", { name: new RegExp(`^#${SPARE.runNumber} `) }));
    // The page adds the run to the URL: the comparison now holds the most it can.
    rerender(view([...ids(MAX - 1), SPARE.id], onChangeRuns));
    expect(picker.getByText(FULL_TEXT)).toBeTruthy();
    expect(picker.queryAllByRole("button")).toHaveLength(0);
    expect(document.activeElement).toBe(picker.getByRole("textbox", { name: "Search runs" }));
  });
});
