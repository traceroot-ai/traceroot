// @vitest-environment jsdom
/**
 * A comparison case opens in the trace panel on the candidate's real trace, in diff mode
 * against the baseline's, the two drawn as one tree. A result that reported no trace is
 * rebuilt from the result, as run detail does, and so is one whose trace can't be found
 * (expired, or not ingested yet), with a way to check again; any other failure says why,
 * above the case; a run with no result says so. Only the open case's two traces are
 * fetched. The case's root carries its usage on both runs: latency, cost and the task's
 * tokens with the change, "—" for anything unknown, and each side's breakdown folded away.
 */
import * as React from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpanKind, SpanStatus } from "@traceroot/core";
import type { Span, SpanIO, TraceDetail } from "@/types/api";
import { ApiError } from "@/lib/api/errors";
import { fixtureResult, fixtureRun } from "./compare/__tests__/paired-fixture";
import type { RunBundle } from "./compare/model";
import type { InspectedCase } from "./compare/inspector/use-case-inspector";

vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));

const hooks = vi.hoisted(() => ({ useEvaluationRunDetails: vi.fn() }));
vi.mock("./hooks", () => hooks);

/** Each stored trace by id (one missing here can't be found: its fetch fails with
 *  `notFound`, or with its own error in `errors`), and each span's I/O by "traceId/spanId". */
const traces = vi.hoisted(() => ({
  byId: new Map<string, unknown>(),
  io: new Map<string, unknown>(),
  errors: new Map<string, unknown>(),
  notFound: undefined as unknown,
  useTrace: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock("@/features/traces/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/traces/hooks")>();
  return {
    ...actual,
    useTrace: traces.useTrace,
    useSpanIO: (_p: string, traceId: string, spanId: string | null) => ({
      data: spanId ? traces.io.get(`${traceId}/${spanId}`) : undefined,
      isLoading: false,
    }),
  };
});
// The panel fetches the trace it shows itself, from the same store.
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  getTrace: async (_p: string, traceId: string) => {
    const trace = traces.byId.get(traceId);
    if (!trace) throw traces.errors.get(traceId) ?? traces.notFound;
    return trace;
  },
}));
// The trace panel's parts that need a browser or a server.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 32,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, start: index * 32, size: 32 })),
    scrollToIndex: vi.fn(),
  }),
}));
vi.mock("@/features/traces/hooks/use-trace-stream", () => ({ useTraceStream: vi.fn() }));
vi.mock("@/features/detectors/hooks/use-findings", () => ({
  useTraceFindings: () => ({ data: undefined }),
  useRca: () => ({ data: undefined }),
}));
vi.mock("@/features/ai-assistant/components/ai-assistant-panel", () => ({
  AiAssistantPanel: () => null,
}));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => null,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/lib/auth-client", () => ({ useSession: () => ({ data: undefined, isPending: false }) }));

import { CompareRunsView } from "./views/compare-runs-view";

const T0 = Date.UTC(2026, 10, 1, 10);
const at = (ms: number) => new Date(T0 + ms).toISOString();

type Row = [
  id: string,
  parent: string | null,
  name: string,
  kind: Span["span_kind"],
  start: number,
  end: number,
  extra?: Partial<Span>,
];

function traceOf(traceId: string, rows: Row[]): TraceDetail {
  return {
    trace_id: traceId,
    project_id: "p1",
    name: "evaluation-item",
    trace_start_time: at(0),
    user_id: null,
    session_id: null,
    git_ref: null,
    git_repo: null,
    environment: "evaluation",
    release: null,
    input: null,
    output: null,
    metadata: null,
    spans: rows.map(([span_id, parent_span_id, name, span_kind, start, end, extra]) => ({
      span_id,
      trace_id: traceId,
      parent_span_id,
      name,
      span_kind,
      span_start_time: at(start),
      span_end_time: at(end),
      status: SpanStatus.OK,
      status_message: null,
      error_type: "",
      model_name: null,
      cost: null,
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      git_source_file: null,
      git_source_line: null,
      git_source_function: null,
      ...extra,
    })),
  };
}

const llm = (input: number, output: number, cost: number): Partial<Span> => ({
  input_tokens: input,
  output_tokens: output,
  total_tokens: input + output,
  cost,
  model_name: "gpt-4o-mini",
});

/** An evaluation trace: the task, which may search before it answers, and a judge's LLM
 *  call under a scorer, whose tokens are the evaluation's, not the task's. */
const evaluation = (traceId: string, p: string, task: [number, number], searches: boolean) =>
  traceOf(traceId, [
    [`${p}r`, null, "evaluation-item", SpanKind.EVALUATION, 0, 1000],
    [`${p}t`, `${p}r`, "task", SpanKind.TASK, 10, 600],
    ...(searches
      ? ([[`${p}s`, `${p}t`, "web_search", SpanKind.TOOL, 20, 100]] satisfies Row[])
      : []),
    [`${p}a`, `${p}t`, "answer", SpanKind.LLM, 110, 590, llm(task[0], task[1], 0.004)],
    [`${p}j0`, `${p}r`, "faithfulness", SpanKind.SCORER, 610, 990],
    [
      `${p}j`,
      `${p}j0`,
      "judge",
      SpanKind.LLM,
      620,
      980,
      { ...llm(300, 0, 0.001), model_name: "judge-model" },
    ],
  ]);

const BASE = fixtureRun("run-1", 1, "baseline-v1", "2026-11-01T10:00:00.000Z");
const CAND = fixtureRun("run-2", 2, "candidate-v2", "2026-11-02T10:00:00.000Z");
// sso: both real traces, the candidate no longer searches. refund: the baseline reported no
// trace; the candidate's isn't ingested yet. billing: the candidate reported no trace.
// export: only the baseline has a result.
const BUNDLES: RunBundle[] = [
  {
    run: BASE,
    results: [
      fixtureResult("run-1", "sso", "Reset SSO", [], {
        traceId: "trace-b1",
        durationMs: 1000,
        cost: 0.01,
      }),
      fixtureResult("run-1", "refund", "Refund me", [], { traceId: null, durationMs: null }),
      fixtureResult("run-1", "billing", "Billing", [], { traceId: "trace-b3" }),
      fixtureResult("run-1", "export", "Export as CSV", [], { traceId: "trace-b4" }),
    ],
  },
  {
    run: CAND,
    results: [
      fixtureResult("run-2", "sso", "Reset SSO", [], {
        traceId: "trace-c1",
        durationMs: 1200,
        cost: 0.02,
      }),
      fixtureResult("run-2", "refund", "Refund me", [], { traceId: "trace-c2", cost: null }),
      fixtureResult("run-2", "billing", "Billing", [], { traceId: null }),
    ],
  },
];

beforeEach(() => {
  traces.byId = new Map([
    ["trace-b1", evaluation("trace-b1", "b", [1000, 200], true)],
    ["trace-c1", evaluation("trace-c1", "c", [1100, 350], false)],
    ["trace-b3", evaluation("trace-b3", "x", [10, 10], false)],
    ["trace-b4", evaluation("trace-b4", "y", [10, 10], false)],
  ]);
  traces.io = new Map<string, Partial<SpanIO>>([
    ["trace-b1/ba", { input: '"Reset SSO"', output: '"Open Settings, then SSO."' }],
    ["trace-c1/ca", { input: '"Reset SSO"', output: '"Open Settings, then SSO, then Reset."' }],
  ]);
  traces.errors = new Map();
  traces.notFound = new ApiError(404, "Trace not found");
  traces.useTrace.mockReset();
  traces.refetch.mockReset();
  traces.useTrace.mockImplementation((_p: string, traceId: string, enabled: boolean) => {
    const data = enabled ? traces.byId.get(traceId) : undefined;
    const error = enabled && !data ? (traces.errors.get(traceId) ?? traces.notFound) : null;
    return {
      data,
      error,
      isPending: false,
      isLoading: false,
      isFetching: false,
      isError: !!error,
      errorUpdateCount: error ? 1 : 0,
      refetch: traces.refetch,
    };
  });
  hooks.useEvaluationRunDetails.mockImplementation((_p: string, ids: string[]) =>
    ids.map((id) => ({
      data: BUNDLES.find((b) => b.run.id === id),
      isLoading: false,
      isError: false,
    })),
  );
});
afterEach(() => cleanup());

function Page({ initial }: { initial: InspectedCase | null }) {
  const [inspected, setInspected] = React.useState(initial);
  return (
    <CompareRunsView
      projectId="p1"
      runIds={[BASE.id, CAND.id]}
      baselineId={null}
      onChangeBaseline={vi.fn()}
      onChangeRuns={vi.fn()}
      inspected={inspected}
      onInspect={setInspected}
    />
  );
}

const withQueries = (ui: React.ReactElement) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {ui}
    </QueryClientProvider>,
  );
const open = (caseId: string) =>
  withQueries(<Page initial={{ caseToken: `id:${caseId}`, pair: null }} />);
const inspector = () => screen.getByRole("dialog");
/** A usage figure as shown for the pair, e.g. "1.0s → 1.2s+200ms". */
const metric = (name: string) =>
  within(inspector())
    .getByRole("group", { name: "Usage for this case" })
    .querySelector(`[data-metric="${name}"] dd`)?.textContent;
/** The trace ids fetched so far. */
const fetched = () =>
  traces.useTrace.mock.calls.filter(([, , enabled]) => enabled).map(([, traceId]) => traceId);
/** The tree's rows in diff mode, as [state, name]. */
const treeRows = () =>
  [...inspector().querySelectorAll<HTMLElement>("[data-diff-state]")]
    .filter((r) => r.querySelector("[data-span-name]"))
    .map((r) => [r.dataset.diffState, r.querySelector("[data-span-name]")!.textContent]);
const divergence = () => inspector().querySelector("[data-diff-summary]")?.textContent;
/** The plan's retention gate refusing a trace, as the API answers it. */
const retentionError = () =>
  new ApiError(403, {
    message: "Data outside retention window",
    retention_days: 15,
    cutoff: "2026-11-20T00:00:00",
    plan: "free",
  });
/** Wait for the panel to draw the candidate's trace, which it fetches itself. */
const traceShown = () => waitFor(() => expect(treeRows().length).toBeGreaterThan(0));
/** Wait for the case's usage, which the trace's root shows once the panel draws the trace. */
const usageShown = () => within(inspector()).findByRole("group", { name: "Usage for this case" });

describe("A comparison case in the trace panel", () => {
  it("opens the candidate's real trace, as one tree with the baseline's", async () => {
    open("sso");
    await traceShown();
    expect(
      within(inspector()).getByRole("button", { name: "Diff" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(treeRows()).toEqual([
      ["matched", "evaluation-item"],
      ["matched", "task"],
      ["removed", "web_search"],
      ["matched", "answer"],
      ["matched", "faithfulness"],
      ["matched", "judge"],
    ]);
    expect(divergence()).toBe("3 matched · 0 added · 1 removed");
  });

  it("compares a selected span's input and output with the baseline's", async () => {
    open("sso");
    await traceShown();
    const answer = [...inspector().querySelectorAll<HTMLElement>("[data-diff-state]")].find(
      (r) => r.querySelector("[data-span-name]")?.textContent === "answer",
    )!;
    fireEvent.click(answer);
    const output = within(inspector()).getByRole("region", { name: "Output" });
    expect([...output.querySelectorAll("[data-word='add']")].map((w) => w.textContent)).toEqual([
      ", then Reset",
    ]);
    // Each side is named by its run.
    expect(within(output).getByRole("heading", { name: "Baseline · #1" })).toBeTruthy();
    expect(within(output).getByRole("heading", { name: "Candidate · #2" })).toBeTruthy();
  });

  it("shows the plain trace of the candidate with diff mode off", async () => {
    open("sso");
    await traceShown();
    fireEvent.click(within(inspector()).getByRole("button", { name: "Diff" }));
    expect(treeRows()).toEqual([]);
    // Only the candidate's own spans: the search was the baseline's.
    expect(within(inspector()).queryAllByText("web_search")).toHaveLength(0);
    expect(within(inspector()).getAllByText("answer").length).toBeGreaterThan(0);
    expect(within(inspector()).queryByRole("combobox", { name: "Baseline run" })).toBeNull();
  });

  it("shows the baseline's trace after a swap", async () => {
    open("sso");
    await traceShown();
    fireEvent.click(
      within(inspector()).getByRole("button", { name: "Swap baseline and candidate" }),
    );
    await waitFor(() => expect(divergence()).toBe("3 matched · 1 added · 0 removed"));
  });

  it("offers the trace and its timeline, without detectors", async () => {
    open("sso");
    await traceShown();
    expect(within(inspector()).getByRole("button", { name: "Trace" })).toBeTruthy();
    expect(within(inspector()).getByRole("button", { name: "Timeline" })).toBeTruthy();
    expect(within(inspector()).queryByRole("button", { name: "Detectors" })).toBeNull();
  });

  it("opens the candidate's trace on its own in a new tab, but not a rebuilt one", async () => {
    const newTab = vi.spyOn(window, "open").mockReturnValue(null);
    open("sso");
    await traceShown();
    fireEvent.click(within(inspector()).getByRole("button", { name: "Open in new tab" }));
    expect(newTab).toHaveBeenCalledTimes(1);
    expect(String(newTab.mock.calls[0][0])).toContain("traceId=trace-c1");
    cleanup();
    open("billing");
    expect(within(inspector()).queryByRole("button", { name: "Open in new tab" })).toBeNull();
    newTab.mockRestore();
  });

  it("rebuilds the trace of a result that reported none, as run detail does", () => {
    open("billing");
    expect(
      within(inspector()).getByText("Reconstructed — no telemetry was emitted for this result"),
    ).toBeTruthy();
    expect(treeRows().map(([, name]) => name)).toContain("task");
  });

  it("rebuilds a trace that can't be found, as run detail does, and checks for it again", () => {
    open("refund");
    expect(
      within(inspector()).getByText(
        "Reconstructed — this result's trace has expired or isn't ingested yet",
      ),
    ).toBeTruthy();
    expect(treeRows().map(([, name]) => name)).toContain("task");
    fireEvent.click(within(inspector()).getByRole("button", { name: "Try again" }));
    expect(traces.refetch).toHaveBeenCalled();
    // The case is still shown below the notice.
    expect(within(inspector()).getByRole("region", { name: "Output" })).toBeTruthy();
  });

  it("leaves any other failure to the trace viewer, which says why", async () => {
    traces.errors.set("trace-c2", retentionError());
    open("refund");
    expect(
      await within(inspector()).findByText("This trace is outside your retention window"),
    ).toBeTruthy();
    expect(within(inspector()).queryByText(/^Reconstructed/)).toBeNull();
    expect(within(inspector()).queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("says so when the candidate has no result", () => {
    open("export");
    expect(within(inspector()).getByText("#2 has no result for this case.")).toBeTruthy();
    const output = within(within(inspector()).getByRole("region", { name: "Output" }));
    expect(output.getByText("No result in this run")).toBeTruthy();
  });

  it("says why there is no baseline trace to compare with", async () => {
    // The baseline of `refund` reported no trace, so it is rebuilt; swapped, the candidate's
    // trace that can't be found is the baseline's.
    withQueries(<Page initial={{ caseToken: "id:refund", pair: [CAND.id, BASE.id] }} />);
    expect(divergence()).toBe("#2's trace has expired or isn't ingested yet");
  });

  it.each([
    ["can't be found", undefined, "#2's trace has expired or isn't ingested yet"],
    ["failed to load", new ApiError(500, "boom"), "Couldn't load #2's trace"],
  ])("checks again for a baseline's trace that %s", (_, error, reason) => {
    if (error) traces.errors.set("trace-c2", error);
    withQueries(<Page initial={{ caseToken: "id:refund", pair: [CAND.id, BASE.id] }} />);
    expect(divergence()).toBe(reason);
    fireEvent.click(within(inspector()).getByRole("button", { name: "Try again: #2's trace" }));
    expect(traces.refetch).toHaveBeenCalledTimes(1);
  });

  it("reads a failed trace whose error is a new object each time it is asked", () => {
    const useTrace = traces.useTrace.getMockImplementation()!;
    traces.useTrace.mockImplementation((...args: [string, string, boolean]) => {
      const fetched = useTrace(...args);
      return args[1] === "trace-c2" ? { ...fetched, error: new ApiError(500, "boom") } : fetched;
    });
    withQueries(<Page initial={{ caseToken: "id:refund", pair: [CAND.id, BASE.id] }} />);
    expect(divergence()).toBe("Couldn't load #2's trace");
  });

  it("says when the baseline's trace is outside the plan's retention window", () => {
    traces.errors.set("trace-c2", retentionError());
    withQueries(<Page initial={{ caseToken: "id:refund", pair: [CAND.id, BASE.id] }} />);
    expect(divergence()).toBe("#2's trace is outside your retention window");
    // Trying again can't bring it back.
    expect(within(inspector()).queryByRole("button", { name: /^Try again/ })).toBeNull();
  });

  it("says so when the baseline has no result for the case", () => {
    // `export` has no result in #2; swapped, #2 is the baseline and #1's trace the candidate's.
    withQueries(<Page initial={{ caseToken: "id:export", pair: [CAND.id, BASE.id] }} />);
    expect(divergence()).toBe("#2 has no result for this case");
  });

  it("says the baseline's trace is loading while it is fetched", async () => {
    traces.useTrace.mockImplementation((_p: string, traceId: string, enabled: boolean) => {
      const data = enabled && traceId !== "trace-b1" ? traces.byId.get(traceId) : undefined;
      return {
        data,
        isLoading: enabled && !data,
        isFetching: enabled && !data,
        isError: false,
        refetch: traces.refetch,
      };
    });
    open("sso");
    await waitFor(() => expect(divergence()).toBe("Loading #1's trace…"));
  });

  it("keeps the case's name but drops the stepping when the open case is filtered out", () => {
    open("sso");
    expect(screen.getByRole("dialog", { name: "Case sso" })).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Search cases" }), {
      target: { value: "Billing" },
    });
    expect(screen.getByRole("dialog", { name: "Case sso" })).toBeTruthy();
    expect(
      (within(inspector()).getByRole("button", { name: "Previous case" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (within(inspector()).getByRole("button", { name: "Next case" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("stays in diff mode while stepping through cases", async () => {
    open("sso");
    await traceShown();
    fireEvent.click(within(inspector()).getByRole("button", { name: "Next case" }));
    expect(screen.getByRole("dialog", { name: "Case refund" })).toBeTruthy();
    expect(
      within(inspector()).getByRole("button", { name: "Diff" }).getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("fetches the traces of the open case only", () => {
    withQueries(<Page initial={null} />);
    expect(fetched()).toEqual([]);
    cleanup();
    open("sso");
    expect(new Set(fetched())).toEqual(new Set(["trace-b1", "trace-c1"]));
  });
});

describe("A comparison case offers no Save to dataset", () => {
  // A comparison holds two runs' outputs and one merged trace tree, so it has no single
  // result to save; the traces page and run detail keep their own Add to datasets.
  const offersNoSave = () => {
    expect(within(inspector()).queryByRole("button", { name: /Save to dataset/ })).toBeNull();
    expect(within(inspector()).queryByText(/Save to dataset/)).toBeNull();
  };

  it("on the trace's root", async () => {
    open("sso");
    await usageShown();
    offersNoSave();
  });

  it("on a trace rebuilt from a result that reported none", () => {
    open("billing");
    expect(
      within(inspector()).getByText("Reconstructed — no telemetry was emitted for this result"),
    ).toBeTruthy();
    offersNoSave();
  });

  it("on a trace that can't be found, which still offers Try again on its own", () => {
    open("refund");
    fireEvent.click(within(inspector()).getByRole("button", { name: "Try again" }));
    expect(traces.refetch).toHaveBeenCalled();
    offersNoSave();
  });

  it("beside the case when the candidate's trace fails to load", async () => {
    traces.errors.set("trace-c2", new ApiError(500, "boom"));
    open("refund");
    expect(await within(inspector()).findByText("Couldn't load #2's trace")).toBeTruthy();
    offersNoSave();
  });
});

describe("Comparison case — usage", () => {
  it("shows latency, cost and the task's tokens on both runs with the change", async () => {
    open("sso");
    await usageShown();
    expect(metric("Latency")).toBe("1.0s → 1.2s+200ms");
    expect(metric("Cost")).toBe("$0.0100 → $0.0200+$0.0100");
    // The task's own tokens; the judge's are evaluation overhead, not the candidate's.
    expect(metric("Tokens")).toBe("1,200 → 1,450+250");
  });

  it("shows the task's tokens as 1,200 → 1,900 +700 when its spans used that many", async () => {
    traces.byId.set("trace-c1", evaluation("trace-c1", "c", [1500, 400], false));
    open("sso");
    await usageShown();
    expect(metric("Tokens")).toBe("1,200 → 1,900+700");
  });

  it("reads — for anything unknown, never 0", () => {
    open("refund");
    // No latency on the baseline, no cost on the candidate, no trace on the baseline and
    // the candidate's still being ingested.
    expect(metric("Latency")).toBe("— → 1.0s");
    expect(metric("Cost")).toBe("$0.0100 → —");
    expect(metric("Tokens")).toBe("—");
  });

  it("reads the task's tokens — in the chip and the breakdown alike when only the judge reported usage", async () => {
    // The candidate's task made no instrumented model call; its judge still reported usage.
    traces.byId.set(
      "trace-c1",
      traceOf("trace-c1", [
        ["cr", null, "evaluation-item", SpanKind.EVALUATION, 0, 1000],
        ["ct", "cr", "task", SpanKind.TASK, 10, 600],
        ["cj0", "cr", "faithfulness", SpanKind.SCORER, 610, 990],
        [
          "cj",
          "cj0",
          "judge",
          SpanKind.LLM,
          620,
          980,
          { ...llm(300, 0, 0.001), model_name: "judge-model" },
        ],
      ]),
    );
    open("sso");
    await usageShown();
    expect(metric("Tokens")).toBe("1,200 → —");

    fireEvent.click(within(inspector()).getByRole("button", { name: "Usage breakdown" }));
    const usage = within(inspector()).getByRole("region", { name: "Usage breakdown" });
    const tokens = within(usage)
      .getAllByText("Tokens")
      .map((label) => label.parentElement?.textContent);
    expect(tokens).toEqual(["Tokens1,200 total · 1,000 in · 200 out", "Tokens—"]);
  });

  it("says the tokens are loading while the traces load, apart from unknown", async () => {
    traces.useTrace.mockImplementation((_p: string, _traceId: string, enabled: boolean) => ({
      data: undefined,
      isLoading: enabled,
      isFetching: enabled,
      isError: false,
      refetch: traces.refetch,
    }));
    open("sso");
    await usageShown();
    expect(metric("Tokens")).toBe("Loading");
  });

  it("breaks each side's usage down into the task and the evaluation, folded away at first", async () => {
    open("sso");
    await usageShown();
    const toggle = within(inspector()).getByRole("button", { name: "Usage breakdown" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    const usage = within(inspector()).getByRole("region", { name: "Usage breakdown" });
    // Under "Baseline · #1", the baseline's own execution is not "Candidate execution".
    expect(within(usage).getAllByText("Task execution")).toHaveLength(2);
    expect(within(usage).queryByText("Candidate execution")).toBeNull();
    expect(within(usage).getAllByText("judge-model")).toHaveLength(2);
    const taskCosts = within(usage)
      .getAllByText("Task cost")
      .map((label) => label.parentElement?.textContent);
    expect(taskCosts).toEqual(["Task cost$0.0100", "Task cost$0.0200"]);
  });

  it.each([
    ["can't be found", () => traces.notFound],
    ["is outside the retention window", retentionError],
    ["failed to load", () => new ApiError(500, "Internal error")],
  ])("reads — in the breakdown when the trace %s, as its chip does", async (_why, error) => {
    traces.errors.set("trace-c2", error());
    open("refund");
    fireEvent.click(await within(inspector()).findByRole("button", { name: "Usage breakdown" }));
    const usage = within(inspector()).getByRole("region", { name: "Usage breakdown" });
    expect(within(usage).queryByText("Loading")).toBeNull();
    const tokens = within(usage)
      .getAllByText("Tokens")
      .map((label) => label.parentElement?.textContent);
    expect(tokens).toContain("Tokens—");
  });
});
