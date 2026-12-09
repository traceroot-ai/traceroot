// @vitest-environment jsdom
/**
 * A result whose trace is missing, with the REAL trace viewer mounted. The smoke test
 * next door records the panel's props instead, so it can't see the panel's own trace
 * query subscribing to (and refetching) the result's trace when the page hands the
 * panel over to the real trace. Only the panel's heavy children are stubbed here; the
 * page's probe and the panel's query share one real React Query cache entry, against
 * a stubbed trace endpoint.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { ToastProvider } from "@/components/ui/toast";

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1", runId: "run1" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/projects/p1/evaluations",
}));
vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));
vi.mock("@/lib/auth-client", async (importOriginal) => {
  const session = { user: { id: "u1", email: "u1@example.com" } };
  return {
    ...(await importOriginal<typeof import("@/lib/auth-client")>()),
    useSession: () => ({ data: session, isPending: false }),
    // The panel's own trace fetch passes no user and reads the session itself.
    authClient: { getSession: async () => ({ data: session }) },
  };
});
vi.mock("@/components/layout/layout-context", () => ({
  useLayout: () => ({
    aiPanelOpen: false,
    setAiPanelOpen: vi.fn(),
    setAiContext: vi.fn(),
    setAiInitialSessionId: vi.fn(),
    registerAiHost: () => () => {},
  }),
}));
vi.mock("@/features/traces/hooks/use-trace-stream", () => ({ useTraceStream: vi.fn() }));
vi.mock("@/features/detectors/hooks/use-findings", () => ({
  useTraceFindings: () => ({ data: undefined }),
  useRca: () => ({ data: undefined }),
  useTraceDetectorRuns: () => ({ data: undefined, isLoading: false, error: null }),
}));
// The real panel, without the rest of the components barrel.
vi.mock("@/features/traces/components", async () => ({
  TraceViewerPanel: (await import("@/features/traces/components/TraceViewerPanel"))
    .TraceViewerPanel,
}));
// The panel's heavy children. The span detail renders the page's header action and tag.
vi.mock("@/features/traces/components/SpanTreeView", () => ({ SpanTreeView: () => null }));
vi.mock("@/features/traces/components/SpanTimelineView", () => ({ SpanTimelineView: () => null }));
vi.mock("@/features/traces/components/TraceDetectorsTab", () => ({
  TraceDetectorsTab: () => null,
}));
vi.mock("@/features/traces/components/SpanInfoPanel", () => ({
  SpanInfoPanel: (props: { headerAction?: React.ReactNode; extraTags?: React.ReactNode }) => (
    <div data-testid="span-info">
      {props.headerAction}
      {props.extraTags}
    </div>
  ),
}));
vi.mock("@/features/ai-assistant/components/ai-assistant-panel", () => ({
  AiAssistantPanel: () => null,
}));
vi.mock("@/components/RetentionGateBanner", () => ({
  RetentionGateBanner: () => <div data-testid="retention-banner" />,
}));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => null,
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

const RESULT = {
  id: "res1",
  runId: "run1",
  evaluationId: "eval1",
  testCaseId: "case-1",
  traceId: "tr_1",
  input: "I was charged twice for my July invoice",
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

/** The trace endpoint's next answer: a status and body, or a network failure. */
let traceAnswer: { status: number; body: unknown } | "network" = {
  status: 404,
  body: { detail: "Trace not found" },
};
let traceRequests = 0;
/** While set, trace requests wait for it before answering. */
let traceGate: Promise<void> | null = null;

function stubFetch() {
  global.fetch = vi.fn(async (url: RequestInfo | URL) => {
    const u = String(url);
    if (/\/traces\/tr_1$/.test(u)) {
      traceRequests += 1;
      if (traceGate) await traceGate;
      if (traceAnswer === "network") throw new TypeError("Failed to fetch");
      const { status, body } = traceAnswer;
      return { ok: status < 400, status, json: async () => body } as Response;
    }
    const body = u.includes("/evaluations/runs/run1")
      ? { run: RUN, results: [RESULT] }
      : { data: [], meta: { page: 0, limit: 50, total: 0 } };
    return { ok: true, status: 200, json: async () => body } as Response;
  }) as unknown as typeof fetch;
}

const UNAVAILABLE = /this result's trace has expired or isn't ingested yet/i;
let qc: QueryClient;
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  traceAnswer = { status: 404, body: { detail: "Trace not found" } };
  traceRequests = 0;
  traceGate = null;
  stubFetch();
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <RunDetailView projectId="p1" runId="run1" />
      </ToastProvider>
    </QueryClientProvider>,
  );
});
afterEach(() => cleanup());

async function openMissingResult() {
  fireEvent.click(await screen.findByText(/charged twice/));
  expect(await screen.findByText(UNAVAILABLE)).toBeTruthy();
}

describe("a result whose trace is missing, with the real trace viewer", () => {
  it.each([
    [
      "a server error",
      { status: 500, body: { detail: "Internal Server Error" } },
      "Error loading trace",
    ],
    ["a network failure", "network" as const, "Error loading trace"],
    [
      "the plan's retention gate",
      { status: 403, body: { detail: { retention_days: 7, plan: "free" } } },
      "retention-banner",
    ],
  ])("settles on the viewer's own state when a check answers %s", async (_name, answer, shown) => {
    await openMissingResult();
    traceAnswer = answer;
    const before = traceRequests;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    const settled = () =>
      shown === "retention-banner"
        ? screen.getByTestId("retention-banner")
        : screen.getByText(shown);
    await waitFor(() => expect(settled()).toBeTruthy());
    // The check, plus the viewer's own query refetching the failed trace once it
    // takes over. Then it stays put: no flipping back to the saved result.
    const after = traceRequests;
    expect(after - before).toBeLessThanOrEqual(2);
    await tick(150);
    expect(traceRequests).toBe(after);
    expect(settled()).toBeTruthy();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });

  it("keeps the saved result when Try again runs offline", async () => {
    await openMissingResult();
    const before = traceRequests;
    onlineManager.setOnline(false);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await tick(50);
      // Offline, React Query pauses the check instead of sending it.
      expect(traceRequests).toBe(before);
      expect(screen.getByText(UNAVAILABLE)).toBeTruthy();
      expect(screen.queryByText("Error loading trace")).toBeNull();
    } finally {
      onlineManager.setOnline(true);
    }
    // Back online, the paused check runs and, still a 404, keeps the saved result.
    await waitFor(() => expect(traceRequests).toBeGreaterThan(before));
    expect(await screen.findByText(UNAVAILABLE)).toBeTruthy();
    expect(screen.queryByText("Error loading trace")).toBeNull();
  });

  it("opens the trace in place once a check finds it", async () => {
    await openMissingResult();
    traceAnswer = { status: 200, body: { trace_id: "tr_1", spans: [] } };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /add to datasets/i })).toBeTruthy();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });

  it("doesn't call a trace found earlier missing when it loads again", async () => {
    await openMissingResult();
    traceAnswer = { status: 200, body: { trace_id: "tr_1", spans: [] } };
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /add to datasets/i })).toBeTruthy();

    // Close it; the cache drops the trace (as gcTime does once nothing observes it).
    fireEvent.keyDown(document, { key: "Escape" });
    qc.removeQueries({ queryKey: traceQueryKey("p1", "tr_1") });
    let release!: () => void;
    traceGate = new Promise((resolve) => (release = resolve));
    fireEvent.click(screen.getByText(/charged twice/));
    expect(await screen.findByText("Loading trace...")).toBeTruthy();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    traceGate = null;
    release();
    expect(await screen.findByRole("button", { name: /add to datasets/i })).toBeTruthy();
  });
});
