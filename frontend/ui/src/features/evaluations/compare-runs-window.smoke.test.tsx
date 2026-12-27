// @vitest-environment jsdom
/**
 * A comparison can hold up to a thousand cases a run, so the table draws only the case
 * groups near the screen, and holds the room of the rest. Every loaded case still counts:
 * the summary, the coverage line, filters, sort and export cover them all. The trace
 * panel's previous/next brings the case it moves to into view, Tab reaches cases below
 * the screen, the case open in the panel or holding focus stays drawn wherever the table
 * scrolls, and the label row and the toolbar stay put.
 */
import * as React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  QUALITY,
  fixtureResult,
  fixtureRun,
  fixtureScore,
} from "./compare/__tests__/paired-fixture";
import { caseGroup, caseGroups, cellAt, summaryGroup } from "./compare/__tests__/table-grid";
import { tableHeight, topInTable, withTableLayout } from "./compare/__tests__/table-layout";
import { groupHeightEstimate } from "./compare/case-window";
import { NO_ANALYSIS, type CaseAnalysis } from "./compare/filters";
import type { InspectedCase } from "./compare/inspector/use-case-inspector";
import type { RunBundle } from "./compare/model";

vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));

const hooks = vi.hoisted(() => ({
  useEvaluationRunDetails: vi.fn(),
  useEvaluationRuns: vi.fn(),
}));
vi.mock("./hooks", () => hooks);
// A case opens in the trace panel, which the trace panel's own tests mount for real.
vi.mock("@/features/traces/components", async () => ({
  TraceViewerPanel: (await import("./compare/__tests__/viewer-stand-in")).ViewerStandIn,
}));
vi.mock("@/features/traces/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/traces/hooks")>();
  const pending = { data: undefined, isLoading: true, isFetching: true, isError: false };
  return { ...actual, useTrace: () => ({ ...pending, refetch: vi.fn() }) };
});
// The open case keeps its baseline's trace live, which needs a server.
vi.mock("@/features/traces/hooks/use-trace-stream", () => ({ useTraceStream: vi.fn() }));

import { CompareRunsView } from "./views/compare-runs-view";

/** 60 cases on two runs. On quality, #2 improved the first 10 and regressed the last 11,
 *  the last case most of all: the changes a filter or sort picks are below the screen. */
const CASES = 60;
const BASE = fixtureRun("a", 1, "baseline-v1", "2026-11-01T10:00:00.000Z");
const CAND = fixtureRun("b", 2, "candidate-v2", "2026-11-02T10:00:00.000Z");
const candidateQuality = (n: number) => (n === CASES ? 0 : n >= 50 ? 0.2 : n <= 10 ? 0.9 : 0.5);
const resultsOf = (runId: string, quality: (n: number) => number) =>
  Array.from({ length: CASES }, (_, i) =>
    fixtureResult(runId, `case-${i + 1}`, `Ticket ${i + 1}`, [
      fixtureScore(QUALITY, quality(i + 1)),
    ]),
  );
const RUNS: RunBundle[] = [
  { run: CAND, results: resultsOf(CAND.id, candidateQuality) },
  { run: BASE, results: resultsOf(BASE.id, () => 0.5) },
];

// The screen holds five cases: two lines of 30 px each.
const VIEWPORT = 300;
const LINE = 30;
const GROUP = 2 * LINE;
withTableLayout({ viewport: VIEWPORT, line: LINE });

const { createObjectURL, revokeObjectURL } = URL;
let blobs: Blob[];

beforeEach(() => {
  hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
    ids.map((id) => ({
      data: RUNS.find((b) => b.run.id === id),
      isLoading: false,
      isError: false,
    })),
  );
  hooks.useEvaluationRuns.mockReturnValue({
    data: { data: [], meta: { page: 0, limit: 20, total: 0 } },
    isLoading: false,
  });
  blobs = [];
  URL.createObjectURL = vi.fn((blob: Blob) => {
    blobs.push(blob);
    return `blob:export-${blobs.length}`;
  });
  URL.revokeObjectURL = vi.fn();
  // jsdom can't follow a download link.
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  URL.createObjectURL = createObjectURL;
  URL.revokeObjectURL = revokeObjectURL;
});

/** The page's part: the open case lives in the URL, written back by `onInspect`. */
function Page({ analysis = NO_ANALYSIS }: { analysis?: CaseAnalysis }) {
  const [inspected, setInspected] = React.useState<InspectedCase | null>(null);
  return (
    <CompareRunsView
      projectId="p1"
      runIds={[BASE.id, CAND.id]}
      baselineId={null}
      onChangeBaseline={vi.fn()}
      onChangeRuns={vi.fn()}
      inspected={inspected}
      onInspect={setInspected}
      analysis={analysis}
    />
  );
}

const comparisonTable = () => screen.getAllByRole("table")[0];
const scrollArea = () => comparisonTable().parentElement as HTMLElement;
const scrollTo = (top: number) => act(() => scrollArea().scrollTo({ top }));
const scrollToBottom = () => scrollTo(tableHeight(comparisonTable(), LINE) - VIEWPORT);
/** The cases the table drew, top to bottom, by input. */
const drawnInputs = () => caseGroups().map((g) => g.querySelector("td")?.textContent);
/** The room the table holds for the cases it didn't draw. */
const roomHeld = () =>
  [...comparisonTable().querySelectorAll<HTMLElement>('tbody[aria-hidden="true"] td')].reduce(
    (sum, td) => sum + parseFloat(td.style.height || "0"),
    0,
  );
/** A case's tab stop: the first line of its group. */
const rowOf = (input: string) => caseGroup(input).querySelector<HTMLElement>("tr[data-row]")!;
/** The case of the element holding focus, by input. */
const focusedCase = () =>
  document.activeElement?.closest("tbody")?.querySelector("tr[data-row] td")?.textContent;
/** Ticket `n` lies on screen: its whole group, or its first `height` px. */
function expectOnScreen(n: number, height = GROUP) {
  const top = topInTable(caseGroup(`Ticket ${n}`), LINE);
  const shown = scrollArea().scrollTop;
  expect(top).toBeGreaterThanOrEqual(shown);
  expect(top + height).toBeLessThanOrEqual(shown + VIEWPORT);
}
const panel = () => screen.getByRole("dialog", { name: /^Case case-\d+$/ });
const step = (direction: "Previous" | "Next") =>
  fireEvent.click(within(panel()).getByRole("button", { name: `${direction} case` }));

/** Move focus to the next element Tab reaches, as a browser does. */
function pressTab() {
  const reachable = [
    ...document.querySelectorAll<HTMLElement>(
      "a[href], button, input, select, textarea, [tabindex]",
    ),
  ].filter(
    (el) =>
      el.tabIndex >= 0 &&
      !(el as HTMLButtonElement).disabled &&
      !el.closest('[aria-hidden="true"], [inert]'),
  );
  const next = reachable[reachable.indexOf(document.activeElement as HTMLElement) + 1];
  act(() => next?.focus());
}

describe("CompareRunsView — only the cases near the screen are drawn", () => {
  it("draws the first cases and holds the room of the rest", () => {
    render(<Page />);
    const drawn = drawnInputs();
    expect(drawn[0]).toBe("Ticket 1");
    expect(drawn.length).toBeLessThan(CASES / 2);
    expect(screen.queryByText("Ticket 60")).toBeNull();
    // A case not drawn holds the room of its height, measured once it was drawn, or a guess
    // at it before.
    const notDrawn = CASES - drawn.length;
    expect(roomHeld()).toBeGreaterThanOrEqual(notDrawn * groupHeightEstimate(2));
    expect(roomHeld()).toBeLessThanOrEqual(notDrawn * GROUP);
  });

  it("draws the cases a scroll brings on screen, and lets go of the ones it leaves", () => {
    render(<Page />);
    scrollToBottom();
    const drawn = drawnInputs();
    expect(drawn[drawn.length - 1]).toBe("Ticket 60");
    expect(drawn).not.toContain("Ticket 1");
    expect(drawn.length).toBeLessThan(CASES / 2);
    expect(topInTable(caseGroup(drawn[0]!), LINE)).toBe(roomHeld());
  });
});

describe("CompareRunsView — every loaded case counts, drawn or not", () => {
  it("covers every case in the coverage line and the summary", () => {
    render(<Page />);
    expect(screen.getByText(`${CASES} cases in all runs`)).toBeTruthy();
    const quality = cellAt(summaryGroup(), CAND.id, QUALITY);
    expect(within(quality).getByText(`n=${CASES}`)).toBeTruthy();
    expect(within(quality).getByLabelText("10 improved, 11 regressed vs baseline")).toBeTruthy();
  });

  it("filters and sorts every case, not only the ones on screen", () => {
    render(
      <Page
        analysis={{
          ...NO_ANALYSIS,
          filters: [{ kind: "regressed", scorer: QUALITY, runId: CAND.id }],
        }}
      />,
    );
    expect(screen.getByText(`11 matching · ${CASES} total`)).toBeTruthy();
    expect(drawnInputs()[0]).toBe("Ticket 50");
    cleanup();
    render(
      <Page
        analysis={{ ...NO_ANALYSIS, sort: { kind: "regression", scorer: QUALITY, runId: CAND.id } }}
      />,
    );
    expect(drawnInputs()[0]).toBe("Ticket 60");
  });

  it("exports every case as CSV", async () => {
    render(<Page />);
    const toolbar = document.querySelector('[data-toolbar="cases"]') as HTMLElement;
    fireEvent.pointerDown(within(toolbar).getByRole("button", { name: "Export" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(await screen.findByText(`${CASES} cases, in table order`)).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: /^CSV/ }));
    await waitFor(() => expect(blobs).toHaveLength(1));
    const cases = (await blobs[0].text())
      .split("\r\n")
      .slice(1, -1)
      .map((line) => line.split(",")[0]);
    expect(cases).toEqual(Array.from({ length: CASES }, (_, i) => `id:case-${i + 1}`));
  });
});

describe("CompareRunsView — moving through cases off screen", () => {
  it("brings the case the trace panel moves to into view, drawn and open", () => {
    render(<Page />);
    fireEvent.click(rowOf("Ticket 2"));
    for (let i = 0; i < 38; i += 1) step("Next");
    expect(caseGroup("Ticket 40").dataset.selected).toBe("true");
    expectOnScreen(40);
    // Scrolled away to the top, then back one case: the panel brings it into view again.
    scrollTo(0);
    step("Previous");
    expect(caseGroup("Ticket 39").dataset.selected).toBe("true");
    expectOnScreen(39);
  });

  it("keeps the case open in the panel drawn while the table scrolls, and gives focus back to it", async () => {
    render(<Page />);
    fireEvent.click(rowOf("Ticket 2"));
    for (let i = 0; i < 38; i += 1) step("Next");
    scrollTo(0);
    expect(drawnInputs()).toContain("Ticket 40");
    expect(drawnInputs()).not.toContain("Ticket 39");
    fireEvent.click(within(panel()).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(focusedCase()).toBe("Ticket 40"));
    expect(document.activeElement).toBe(rowOf("Ticket 40"));
  });

  it("reaches cases below the screen with Tab", () => {
    render(<Page />);
    act(() => rowOf("Ticket 1").focus());
    for (let i = 0; i < 1000 && focusedCase() !== "Ticket 30"; i += 1) pressTab();
    expect(document.activeElement).toBe(rowOf("Ticket 30"));
    // Focus scrolls its line into view, not the whole case.
    expectOnScreen(30, LINE);
  });

  it("keeps the case holding focus drawn while the table scrolls away from it", () => {
    render(<Page />);
    act(() => rowOf("Ticket 3").focus());
    scrollToBottom();
    expect(drawnInputs()).toContain("Ticket 3");
    expect(document.activeElement).toBe(rowOf("Ticket 3"));
  });
});

describe("CompareRunsView — what stays put as the table scrolls", () => {
  it("keeps the label row on top of the table and the Runs menu outside it", () => {
    render(<Page />);
    scrollTo(30 * GROUP);
    const labels = within(comparisonTable()).getAllByRole("row")[0];
    expect(labels.closest("thead")).toBeTruthy();
    expect(labels.className).toContain("row-sticky-top");
    expect(within(labels).getByRole("columnheader", { name: "Input" })).toBeTruthy();
    const runs = screen.getByRole("button", { name: /^Runs \(2\)$/ });
    expect(scrollArea().contains(runs)).toBe(false);
  });
});
