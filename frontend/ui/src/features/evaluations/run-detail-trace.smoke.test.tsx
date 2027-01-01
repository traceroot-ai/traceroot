// @vitest-environment jsdom
/**
 * Result → real trace behavior (Phase F). Opening a result should:
 *  - open the REAL ingested trace directly when it's available (no synthetic override),
 *  - show the saved result, reconstructed and labeled, when its reported trace can't be
 *    found (404): expired under the project's retention, or not arrived yet,
 *  - leave every other trace error (server, network, access) to the trace panel,
 *  - fall back to a clearly-labeled reconstructed trace when none was emitted.
 *
 * TraceViewerPanel is stubbed to a prop recorder (it's a heavy component) and the
 * real-trace probe (useTrace) is controllable per trace id, so we assert the branch,
 * not the panel. The last group runs the real probe against a stubbed backend instead.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ToastProvider } from "@/components/ui/toast";
import { ApiError } from "@/lib/api/errors";

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1", runId: "run1" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/projects/p1/evaluations",
}));
vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));
vi.mock("@/lib/auth-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth-client")>()),
  useSession: () => ({ data: { user: { id: "u1", email: "u1@example.com" } }, isPending: false }),
}));

// Controllable real-trace probe (shares TraceViewerPanel's cache key in real code),
// one state per trace id. An id with no state is still loading.
type ProbeState = {
  data: unknown;
  error: unknown;
  isLoading: boolean;
  isPending: boolean;
  isFetching: boolean;
  refetch: () => void;
};
const probe: { byId: Record<string, ProbeState>; real: boolean } = { byId: {}, real: false };
const loading = (): ProbeState => ({
  data: undefined,
  error: null,
  isLoading: true,
  isPending: true,
  isFetching: true,
  refetch: vi.fn(),
});
const available = (traceId: string): ProbeState => ({
  ...loading(),
  data: { trace_id: traceId, spans: [] },
  isLoading: false,
  isPending: false,
  isFetching: false,
});
const failed = (error: unknown): ProbeState => ({
  ...loading(),
  error,
  isLoading: false,
  isPending: false,
  isFetching: false,
});
vi.mock("@/features/traces/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/traces/hooks")>();
  return {
    ...actual,
    useTrace: (projectId: string, traceId: string, enabled?: boolean) =>
      probe.real
        ? actual.useTrace(projectId, traceId, enabled)
        : (probe.byId[traceId] ?? loading()),
  };
});

// Record TraceViewerPanel props instead of mounting the real (heavy) panel.
let lastPanel: {
  traceId?: string;
  override?: boolean;
  headerId?: string;
  keepSpanSelection?: boolean;
} = {};
/** Every trace id the panel was rendered with, in order. */
let panelIds: string[] = [];
vi.mock("@/features/traces/components", () => ({
  TraceViewerPanel: (props: {
    traceId: string;
    traceOverride?: unknown;
    headerIdentity?: { label: string; value: string };
    onClose: () => void;
    onNavigate?: (dir: "up" | "down") => void;
    canNavigateUp?: boolean;
    canNavigateDown?: boolean;
    spanHeaderAction?: (selection: { type: "trace" }) => React.ReactNode;
    spanExtraTags?: (selection: { type: "trace" }) => React.ReactNode;
    keepSpanSelection?: boolean;
  }) => {
    panelIds.push(props.traceId);
    lastPanel = {
      traceId: props.traceId,
      override: !!props.traceOverride,
      headerId: props.headerIdentity?.value ?? props.traceId,
      keepSpanSelection: props.keepSpanSelection,
    };
    return (
      <div data-testid="trace-panel" data-traceid={props.traceId}>
        {props.spanHeaderAction?.({ type: "trace" })}
        {props.spanExtraTags?.({ type: "trace" })}
        <button disabled={!props.canNavigateUp} onClick={() => props.onNavigate?.("up")}>
          Previous result
        </button>
        <button disabled={!props.canNavigateDown} onClick={() => props.onNavigate?.("down")}>
          Next result
        </button>
        <button onClick={props.onClose}>Close panel</button>
      </div>
    );
  },
}));

import { traceQueryKey } from "@/features/traces/hooks";
import { RunDetailView } from "./views/run-detail-view";

const RUN = {
  id: "run1",
  evaluationId: "eval1",
  datasetId: "ds1",
  datasetVersionId: "dv1",
  runNumber: 27,
  candidateVersion: "git:4a91c02",
  environment: "evaluation",
  status: "completed",
  baselineRunId: null,
  caseCount: 1,
  scoredCount: 1,
  taskErrorCount: 0,
  scorerErrorCount: 0,
  erroredCount: 0,
  notScoredCount: 0,
  scorers: [{ name: "routing-accuracy", version: "v3" }],
  model: null,
  startedAt: "2026-07-17T10:24:00Z",
  completedAt: "2026-07-17T10:30:00Z",
  evaluationName: "Billing routing",
  datasetName: "Billing routing",
  datasetVersionLabel: "v12",
  changeFromBaseline: null,
  errorCount: 0,
  baselineComparable: false,
  elapsedMs: 360000,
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

function makeResult(
  traceId: string | null,
  id = "res1",
  input = "I was charged twice for my July invoice",
) {
  return {
    id,
    runId: "run1",
    evaluationId: "eval1",
    testCaseId: "case-1",
    traceId,
    input,
    expectedOutput: "billing",
    candidateOutput: "billing",
    baselineOutput: null,
    status: "passed",
    change: null,
    taskError: null,
    durationMs: 2400,
    cost: 0.012,
    createTime: "2026-07-17T10:24:00Z",
    scores: [],
    comparison: {
      pairing: "candidate_only",
      scorerCells: [],
      regressedCellCount: 0,
      comparableCellCount: 0,
    },
  };
}

/** The trace endpoint's answer for each trace id; one with none is not found. */
let traceResponses: Record<string, { status: number; body: unknown }> = {};
/** While set, trace requests wait for it before answering. */
let traceGate: Promise<void> | null = null;
/** Trace requests made, per trace id. */
let traceRequests: Record<string, number> = {};

/** Holds every trace request open until the returned function is called. */
function holdTraceRequests() {
  let release!: () => void;
  traceGate = new Promise((resolve) => (release = resolve));
  return () => {
    traceGate = null;
    release();
  };
}

function stubFetch(...results: ReturnType<typeof makeResult>[]) {
  global.fetch = vi.fn(async (url: RequestInfo | URL) => {
    const u = String(url);
    const traceMatch = u.match(/\/traces\/([^/?]+)$/);
    if (traceMatch) {
      traceRequests[traceMatch[1]] = (traceRequests[traceMatch[1]] ?? 0) + 1;
      if (traceGate) await traceGate;
      const answer = traceResponses[traceMatch[1]] ?? {
        status: 404,
        body: { detail: "Trace not found" },
      };
      return {
        ok: answer.status < 400,
        status: answer.status,
        json: async () => answer.body,
      } as Response;
    }
    const body = u.includes("/evaluations/runs/run1")
      ? { run: RUN, results }
      : { data: [], meta: { page: 0, limit: 50, total: 0 } };
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as unknown as typeof fetch;
}

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <RunDetailView projectId="p1" runId="run1" />
      </ToastProvider>
    </QueryClientProvider>,
  );
  return qc;
}

async function openResult(text: RegExp = /charged twice/) {
  const cell = await screen.findByText(text);
  fireEvent.click(cell);
}

const UNAVAILABLE = /this result's trace has expired or isn't ingested yet/i;
const tryAgain = () => screen.getByRole("button", { name: "Try again" });
/** Whether Try again is checking: marked disabled, so it keeps focus. */
const checking = () => tryAgain().getAttribute("aria-disabled") === "true";

beforeEach(() => {
  lastPanel = {};
  probe.byId = {};
  probe.real = false;
  traceResponses = {};
  traceGate = null;
  traceRequests = {};
  panelIds = [];
});
afterEach(() => cleanup());

describe("result → real trace", () => {
  it("opens the REAL trace directly (no synthetic override) when it is available", async () => {
    probe.byId.tr_1 = available("tr_1");
    stubFetch(makeResult("tr_1"));
    mount();
    await openResult();
    expect(await screen.findByTestId("trace-panel")).toBeDefined();
    expect(lastPanel.traceId).toBe("tr_1");
    expect(lastPanel.override).toBe(false); // real trace, not a reconstruction
    expect(lastPanel.headerId).toBe("tr_1");
    expect(screen.getByRole("button", { name: /add to datasets/i })).toBeDefined();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });

  it("shows the saved result, labeled, when the reported trace can't be found (404)", async () => {
    probe.byId.tr_1 = failed(new ApiError(404, "Trace not found"));
    stubFetch(makeResult("tr_1"));
    mount();
    await openResult();
    expect(await screen.findByTestId("trace-panel")).toBeDefined();
    // The saved result, reconstructed under its synthetic id: the real id would read
    // the cached 404 back out of the panel's own query.
    expect(lastPanel.traceId).toBe("eval-res1");
    expect(lastPanel.override).toBe(true);
    // The header still names the trace the result reported, not the synthetic id.
    expect(lastPanel.headerId).toBe("tr_1");
    expect(screen.getByText(UNAVAILABLE).textContent).toMatch(/^Reconstructed/);
    // Settled: no ingestion promise, no "no telemetry" claim, nothing to save from.
    expect(screen.queryByText(/still being ingested/i)).toBeNull();
    expect(screen.queryByText(/no telemetry was emitted/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /add to datasets/i })).toBeNull();
  });

  it("checks for the missing trace again on Try again", async () => {
    probe.byId.tr_1 = failed(new ApiError(404, "Trace not found"));
    stubFetch(makeResult("tr_1"));
    mount();
    await openResult();
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    expect(probe.byId.tr_1.refetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["a server error", new ApiError(500, "Internal Server Error")],
    ["a network failure", new TypeError("Failed to fetch")],
    ["an access refusal", new ApiError(403, "Forbidden")],
    ["the plan's retention gate", new ApiError(403, { retention_days: 7, plan: "free" })],
  ])("leaves %s to the trace panel's own error handling", async (_name, error) => {
    probe.byId.tr_1 = failed(error);
    stubFetch(makeResult("tr_1"));
    mount();
    await openResult();
    expect(await screen.findByTestId("trace-panel")).toBeDefined();
    // The real trace id and no override: the panel reads the same failed query and
    // shows its own error (or retention banner) for it.
    expect(lastPanel.traceId).toBe("tr_1");
    expect(lastPanel.override).toBe(false);
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    expect(screen.queryByText(/still being ingested/i)).toBeNull();
  });

  it("keeps the real trace panel (loading) rather than a fallback while fetching", async () => {
    stubFetch(makeResult("tr_1")); // no probe state: still loading
    mount();
    await openResult();
    // The real panel stays mounted (shows its own loading) — no swap/remount.
    expect(await screen.findByTestId("trace-panel")).toBeDefined();
    expect(lastPanel.traceId).toBe("tr_1");
    expect(lastPanel.override).toBe(false);
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });

  it("falls back to a clearly-labeled reconstructed trace when none was emitted", async () => {
    stubFetch(makeResult(null)); // no trace id → fully-local result
    mount();
    await openResult();
    expect(await screen.findByTestId("trace-panel")).toBeDefined();
    expect(lastPanel.traceId).toBe("eval-res1");
    expect(lastPanel.override).toBe(true); // synthetic override
    expect(screen.getByText(/Reconstructed — no telemetry was emitted/)).toBeDefined();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("steps between results and closes from a result whose trace is missing", async () => {
    probe.byId.tr_1 = failed(new ApiError(404, "Trace not found"));
    probe.byId.tr_2 = available("tr_2");
    stubFetch(makeResult("tr_1"), makeResult("tr_2", "res2", "Cancel my subscription"));
    mount();
    await openResult();
    expect(await screen.findByText(UNAVAILABLE)).toBeDefined();
    expect(lastPanel.traceId).toBe("eval-res1");

    fireEvent.click(screen.getByRole("button", { name: "Next result" }));
    await waitFor(() => expect(lastPanel.traceId).toBe("tr_2"));
    expect(lastPanel.override).toBe(false);
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Previous result" }));
    await waitFor(() => expect(lastPanel.traceId).toBe("eval-res1"));
    expect(screen.getByText(UNAVAILABLE)).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Close panel" }));
    expect(screen.queryByTestId("trace-panel")).toBeNull();
  });

  it("keeps the selected span from result to result, in the same panel", async () => {
    probe.byId.tr_1 = available("tr_1");
    probe.byId.tr_2 = available("tr_2");
    stubFetch(makeResult("tr_1"), makeResult("tr_2", "res2", "Cancel my subscription"));
    mount();
    await openResult();
    const panel = await screen.findByTestId("trace-panel");
    expect(lastPanel.keepSpanSelection).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Next result" }));
    await waitFor(() => expect(lastPanel.traceId).toBe("tr_2"));
    // Moved in place, so the panel still has the span it is keeping.
    expect(screen.getByTestId("trace-panel")).toBe(panel);
    expect(lastPanel.keepSpanSelection).toBe(true);
  });
});

describe("result → real trace, against the trace endpoint", () => {
  it("labels a 404 from the backend as unavailable, and shows the trace once Try again finds it", async () => {
    probe.real = true;
    stubFetch(makeResult("tr_1")); // the trace endpoint answers 404 at first
    mount();
    await openResult();
    expect(await screen.findByText(UNAVAILABLE)).toBeDefined();
    expect(lastPanel.traceId).toBe("eval-res1");

    // The telemetry lands; checking again opens the real trace in place.
    traceResponses.tr_1 = { status: 200, body: { trace_id: "tr_1", spans: [] } };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(lastPanel.traceId).toBe("tr_1"));
    expect(lastPanel.override).toBe(false);
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });

  it("keeps the saved result, with Try again disabled, while a check is in flight", async () => {
    probe.real = true;
    stubFetch(makeResult("tr_1"));
    mount();
    await openResult();
    expect(await screen.findByText(UNAVAILABLE)).toBeDefined();
    expect(checking()).toBe(false);

    const release = holdTraceRequests();
    const settledAt = panelIds.length;
    fireEvent.click(tryAgain());
    await waitFor(() => expect(checking()).toBe(true));
    expect(screen.getByText(UNAVAILABLE)).toBeDefined();

    // Still not found: back to the same state, ready to check again.
    release();
    await waitFor(() => expect(checking()).toBe(false));
    expect(screen.getByText(UNAVAILABLE)).toBeDefined();
    // At no point did the panel drop to the real trace's loading state.
    expect(new Set(panelIds.slice(settledAt))).toEqual(new Set(["eval-res1"]));
  });

  it("keeps the saved result while stepping back to a result whose trace is missing", async () => {
    probe.real = true;
    stubFetch(makeResult("tr_1"), makeResult("tr_2", "res2", "Refund my second order"));
    mount();
    await openResult();
    expect(await screen.findByText(UNAVAILABLE)).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Next result" }));
    await waitFor(() => expect(lastPanel.traceId).toBe("eval-res2"));

    // Stepping back fetches the first trace again; hold that request open.
    const release = holdTraceRequests();
    const requestsBefore = traceRequests.tr_1;
    const steppedAt = panelIds.length;
    fireEvent.click(screen.getByRole("button", { name: "Previous result" }));
    await waitFor(() => expect(traceRequests.tr_1).toBe(requestsBefore + 1));
    expect(screen.getByText(UNAVAILABLE)).toBeDefined();
    expect(checking()).toBe(true);
    release();
    await waitFor(() => expect(checking()).toBe(false));
    expect(new Set(panelIds.slice(steppedAt))).toEqual(new Set(["eval-res1"]));
  });

  it("leaves a server error from a check to the trace panel", async () => {
    probe.real = true;
    stubFetch(makeResult("tr_1"));
    const qc = mount();
    await openResult();
    expect(await screen.findByText(UNAVAILABLE)).toBeDefined();

    traceResponses.tr_1 = { status: 500, body: { detail: "Internal Server Error" } };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(
        (
          qc.getQueryCache().find({ queryKey: traceQueryKey("p1", "tr_1") })?.state
            .error as ApiError
        )?.status,
      ).toBe(500),
    );
    await waitFor(() => expect(lastPanel.traceId).toBe("tr_1"));
    expect(lastPanel.override).toBe(false);
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });

  it("leaves a server error from the backend to the trace panel", async () => {
    probe.real = true;
    traceResponses.tr_1 = { status: 500, body: { detail: "Internal Server Error" } };
    stubFetch(makeResult("tr_1"));
    const qc = mount();
    await openResult();
    await waitFor(() =>
      expect(qc.getQueryCache().find({ queryKey: traceQueryKey("p1", "tr_1") })?.state.status).toBe(
        "error",
      ),
    );
    expect(screen.getByTestId("trace-panel")).toBeDefined();
    expect(lastPanel.traceId).toBe("tr_1");
    expect(lastPanel.override).toBe(false);
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    expect(screen.queryByText(/still being ingested/i)).toBeNull();
  });
});
