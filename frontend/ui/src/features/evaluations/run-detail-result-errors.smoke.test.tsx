// @vitest-environment jsdom
/**
 * Run detail's result rows say on the row itself why a case has no output or no score: a
 * task that raised, a scorer that raised, or a case that simply returned nothing or wasn't
 * scored. The errors are marked, named in words, and their messages show on hover or
 * focus, so nobody has to open a row to find out it failed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@/components/ui/toast";

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1", runId: "run1" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/projects/p1/evaluations",
}));
vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));
// The trace panel is heavy; the rows are what these tests read.
vi.mock("@/features/traces/components", () => ({
  TraceViewerPanel: (props: { traceId: string }) => (
    <div data-testid="trace-panel" data-traceid={props.traceId} />
  ),
}));

import { TraceListTable } from "@/features/traces/components/TraceListTable";
import { RunDetailView } from "./views/run-detail-view";
import type { ResultRow, ScoreRow } from "./types";

const QUALITY = "quality";

const RUN = {
  id: "run1",
  evaluationId: "eval1",
  datasetId: "ds1",
  datasetVersionId: "dv1",
  runNumber: 3,
  candidateVersion: "git:4a91c02",
  environment: "evaluation",
  status: "completed_with_errors",
  baselineRunId: null,
  caseCount: 7,
  scoredCount: 2,
  taskErrorCount: 2,
  scorerErrorCount: 2,
  erroredCount: 2,
  notScoredCount: 3,
  scorers: [{ name: QUALITY, version: "1" }],
  model: null,
  startedAt: "2026-07-17T10:24:00Z",
  completedAt: "2026-07-17T10:30:00Z",
  evaluationName: "Support routing",
  datasetName: "Support routing",
  datasetVersionLabel: "v1",
  changeFromBaseline: null,
  errorCount: 4,
  baselineComparable: false,
  elapsedMs: 360000,
  resultsTruncated: false,
  comparison: {
    available: false,
    trustworthy: false,
    reasons: ["no_baseline"],
    baseline: null,
    scoreCellCounts: {
      improved: 0,
      regressed: 0,
      unchanged: 0,
      changed: 0,
      unpaired: 0,
      not_comparable: 0,
    },
    scorers: [],
    duration: { candidateMeanMs: null, baselineMeanMs: null, deltaMs: null, pairedCount: 0 },
  },
};

function score(partial: Partial<ScoreRow>): ScoreRow {
  return {
    id: `s-${Math.random()}`,
    scorerName: QUALITY,
    scorerVersion: "1",
    numericValue: null,
    boolValue: null,
    stringValue: null,
    passed: null,
    explanation: null,
    error: null,
    ...partial,
  };
}

function result(input: string, partial: Partial<ResultRow>): ResultRow {
  return {
    id: `res-${input}`,
    runId: "run1",
    evaluationId: "eval1",
    testCaseId: `case-${input}`,
    // No trace was emitted, so opening a result needs no trace request.
    traceId: null,
    input,
    expectedOutput: "billing",
    candidateOutput: "billing",
    baselineOutput: null,
    status: "passed",
    change: null,
    taskError: null,
    durationMs: 1200,
    cost: null,
    createTime: "2026-07-17T10:24:00Z",
    scores: [],
    comparison: null,
    ...partial,
  };
}

const RESULTS: ResultRow[] = [
  result("Ticket scored", { scores: [score({ numericValue: 0.9 })] }),
  // The task raised: no output, and its scorer never ran.
  result("Ticket task error", {
    status: "errored",
    candidateOutput: null,
    taskError: "Upstream timeout",
  }),
  // The task returned, then the judge raised. The SDK reports the case as errored.
  result("Ticket scorer error", {
    status: "errored",
    candidateOutput: "refund",
    scores: [score({ error: "judge timed out" })],
  }),
  // The task returned nothing, without failing, and nothing was scored.
  result("Ticket empty", { status: "not_scored", candidateOutput: null }),
  // The task returned, and no scorer recorded anything.
  result("Ticket unscored", { status: "not_scored" }),
  // The task failed without a message.
  result("Ticket silent task error", { status: "errored", candidateOutput: null }),
  // The judge failed without a message.
  result("Ticket silent scorer error", {
    status: "errored",
    scores: [score({ error: "" })],
  }),
];

function stubFetch(results: ResultRow[]) {
  global.fetch = vi.fn(async (url: RequestInfo | URL) => {
    const body = String(url).includes("/evaluations/runs/run1")
      ? { run: RUN, results }
      : { data: [], meta: { page: 0, limit: 50, total: 0 } };
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as unknown as typeof fetch;
}

async function mount(results: ResultRow[] = RESULTS) {
  stubFetch(results);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <RunDetailView projectId="p1" runId="run1" />
      </ToastProvider>
    </QueryClientProvider>,
  );
  await screen.findByText(results[0].input);
}

/** A result row's cell under a column header. */
function cellOf(input: string, header: string): HTMLElement {
  const row = screen.getByText(input).closest("tr");
  const table = row?.closest("table");
  if (!row || !table) throw new Error(`no row for ${input}`);
  const headers = Array.from(table.querySelectorAll("thead th")).map((th) => th.textContent);
  const index = headers.indexOf(header);
  if (index === -1) throw new Error(`no ${header} column in ${headers.join(", ")}`);
  return row.cells[index] as HTMLElement;
}

const text = (input: string, header: string) => cellOf(input, header).textContent;

/** The classes that set how a mark looks (fill, colour, border, shape, padding, type), not
 *  how it sits in its cell. */
function lookOf(el: Element): string[] {
  return el.className
    .split(/\s+/)
    .filter((c) => /^(bg-|text-|border|rounded|font-|leading-|p[xy]?-)/.test(c))
    .sort();
}

/** How the traces list marks a failed trace: the error count on its row. */
function traceErrorMark(): Element {
  const { container } = render(
    <TraceListTable
      projectId="p1"
      traces={[
        {
          trace_id: "t1",
          project_id: "p1",
          name: "run",
          trace_start_time: "2026-07-17T10:24:00Z",
          user_id: null,
          session_id: null,
          span_count: 3,
          duration_ms: 120,
          error_count: 2,
          input: "in",
          output: "out",
        },
      ]}
      selectedTraceId={null}
      onSelectTrace={() => {}}
      visibleColumns={["errors"]}
    />,
  );
  return within(container).getByText("2");
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => cleanup());

describe("RunDetailView — a result row says why it has no output or score", () => {
  it("tells a task error, a scorer error and an empty or unscored case apart", async () => {
    await mount();
    expect([text("Ticket scored", "Output"), text("Ticket scored", QUALITY)]).toEqual([
      "billing",
      "0.9",
    ]);
    // The task's failure is said once, where its output would be.
    expect([text("Ticket task error", "Output"), text("Ticket task error", QUALITY)]).toEqual([
      "Task error",
      "—",
    ]);
    // The scorer's failure stays in its own column; the output it judged is kept.
    expect([text("Ticket scorer error", "Output"), text("Ticket scorer error", QUALITY)]).toEqual([
      "refund",
      "Scorer error",
    ]);
    // Returning nothing and recording no score aren't failures.
    expect([text("Ticket empty", "Output"), text("Ticket empty", QUALITY)]).toEqual([
      "No output",
      "—",
    ]);
    expect([text("Ticket unscored", "Output"), text("Ticket unscored", QUALITY)]).toEqual([
      "billing",
      "—",
    ]);
  });

  it("names an error that came without a message", async () => {
    await mount();
    expect(text("Ticket silent task error", "Output")).toBe("Task error");
    expect(text("Ticket silent scorer error", QUALITY)).toBe("Scorer error");
  });

  it("shows the task's error message on hover or focus, without opening the row", async () => {
    await mount();
    fireEvent.focus(within(cellOf("Ticket task error", "Output")).getByText("Task error"));
    expect(within(await screen.findByRole("tooltip")).getByText("Upstream timeout")).toBeTruthy();
    expect(screen.queryByTestId("trace-panel")).toBeNull();
  });

  it("shows the scorer's error message on hover or focus, without opening the row", async () => {
    await mount();
    fireEvent.focus(within(cellOf("Ticket scorer error", QUALITY)).getByText("Scorer error"));
    expect(within(await screen.findByRole("tooltip")).getByText("judge timed out")).toBeTruthy();
    expect(screen.queryByTestId("trace-panel")).toBeNull();
  });

  it("marks an error apart from an empty cell by tone as well as by its words", async () => {
    await mount();
    const taskError = within(cellOf("Ticket task error", "Output")).getByText("Task error");
    const scorerError = within(cellOf("Ticket scorer error", QUALITY)).getByText("Scorer error");
    const empty = within(cellOf("Ticket empty", "Output")).getByText("No output");
    expect(taskError.className).toContain("text-danger");
    expect(scorerError.className).toContain("text-danger");
    expect(empty.className).not.toContain("text-danger");
  });

  it("marks an error the way the traces list marks a failed trace", async () => {
    await mount();
    const taskError = within(cellOf("Ticket task error", "Output")).getByText("Task error");
    const silentTaskError = within(cellOf("Ticket silent task error", "Output")).getByText(
      "Task error",
    );
    const scorerError = within(cellOf("Ticket scorer error", QUALITY)).getByText("Scorer error");
    const traceLook = lookOf(traceErrorMark());
    expect(traceLook).toContain("text-danger");
    // With a message to hover and without one, a task's error and a scorer's.
    expect(lookOf(taskError)).toEqual(traceLook);
    expect(lookOf(silentTaskError)).toEqual(traceLook);
    expect(lookOf(scorerError)).toEqual(traceLook);
  });

  it("opens the result when its error mark is clicked, like the rest of the row", async () => {
    await mount();
    fireEvent.click(within(cellOf("Ticket task error", "Output")).getByText("Task error"));
    expect(await screen.findByTestId("trace-panel")).toBeTruthy();
  });

  it("keeps the output and a scorer's error when the case failed after its task returned", async () => {
    // A case deadline hit while scoring is reported as the case's task error, with the
    // output the task returned and the errors of the scorers that raised before it.
    await mount([
      result("Ticket timed out", {
        status: "errored",
        candidateOutput: "refund",
        taskError: "TimeoutError: case exceeded 30s",
        scores: [score({ scorerName: "a", error: "ValueError: bad judge" })],
      }),
      // Gives the table a second scorer column, which the timed-out case has no row for.
      result("Ticket scored", { scores: [score({ scorerName: "b", numericValue: 1 })] }),
    ]);
    const output = cellOf("Ticket timed out", "Output");
    expect(within(output).getByText("Task error")).toBeTruthy();
    expect(within(output).getByText("refund")).toBeTruthy();
    // The judge raised before the deadline: its own error stays in its column.
    expect(text("Ticket timed out", "a")).toBe("Scorer error");
    expect(text("Ticket timed out", "b")).toBe("—");
    fireEvent.focus(within(cellOf("Ticket timed out", "a")).getByText("Scorer error"));
    expect(
      within(await screen.findByRole("tooltip")).getByText("ValueError: bad judge"),
    ).toBeTruthy();
  });

  it("keeps a score a scorer recorded on a case whose task failed", async () => {
    await mount([
      result("Ticket failed but judged", {
        status: "errored",
        candidateOutput: null,
        taskError: "Upstream timeout",
        scores: [
          score({ scorerName: "a", passed: true }),
          score({ scorerName: "b", numericValue: 0.3 }),
        ],
      }),
    ]);
    expect(text("Ticket failed but judged", "Output")).toBe("Task error");
    expect(text("Ticket failed but judged", "a")).toBe("pass");
    expect(text("Ticket failed but judged", "b")).toBe("0.3");
  });

  it("doesn't open the result from a click inside an error's message", async () => {
    await mount();
    fireEvent.focus(within(cellOf("Ticket task error", "Output")).getByText("Task error"));
    fireEvent.click(within(await screen.findByRole("tooltip")).getByText("Upstream timeout"));
    expect(screen.queryByTestId("trace-panel")).toBeNull();
  });

  it("reads the same score row as the comparison when a case has two versions of a scorer", async () => {
    await mount([
      result("Ticket rescored", {
        scores: [
          score({ scorerVersion: "1", numericValue: 0.4 }),
          score({ scorerVersion: "2", error: "judge crashed" }),
        ],
      }),
    ]);
    expect(text("Ticket rescored", QUALITY)).toBe("Scorer error");
  });

  it("keeps each row a table row, so its error labels and messages reach a screen reader", async () => {
    await mount();
    const row = screen.getByText("Ticket task error").closest("tr") as HTMLElement;
    const label = within(cellOf("Ticket task error", "Output")).getByText("Task error");
    // A button's children are presentational: nothing focusable may sit inside one.
    for (const button of Array.from(document.querySelectorAll('[role="button"]'))) {
      expect(button.querySelector("[tabindex], a, button, input, select, textarea")).toBeNull();
    }
    expect(label.closest('[role="button"]')).toBeNull();
    expect(row.getAttribute("role")).toBe("row");
    // The row says how to open it, and still opens with Enter.
    const hint = document.getElementById(row.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toBe("Press Enter to open this result.");
    // The label's message is its description while it has focus.
    fireEvent.focus(label);
    await screen.findByRole("tooltip");
    const description = document.getElementById(label.getAttribute("aria-describedby") ?? "");
    expect(description?.textContent).toContain("Upstream timeout");
    fireEvent.keyDown(row, { key: "Enter" });
    expect(await screen.findByTestId("trace-panel")).toBeTruthy();
  });

  it("leaves Enter and Space on a focused error label to the label, as the comparison does", async () => {
    await mount();
    const label = within(cellOf("Ticket task error", "Output")).getByText("Task error");
    label.focus();
    expect(fireEvent.keyDown(label, { key: "Enter" })).toBe(true);
    expect(fireEvent.keyDown(label, { key: " " })).toBe(true);
    expect(screen.queryByTestId("trace-panel")).toBeNull();
  });
});
