// @vitest-environment jsdom
/**
 * The run page tells "not found", "no access" and a temporary failure apart.
 * `useEvaluationRun` is mocked; the view reads the status off the `ApiError` that
 * getJson throws. The last group runs the real hook against a stubbed backend instead,
 * for what one refetch after another leaves on screen.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, cleanup, screen, fireEvent, waitFor } from "@testing-library/react";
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
vi.mock("@/features/traces/hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/features/traces/hooks")>();
  return {
    ...actual,
    useTrace: () => ({ data: undefined, isFetching: false, isError: false, refetch: vi.fn() }),
  };
});
vi.mock("@/features/traces/components", () => ({
  TraceViewerPanel: () => <div data-testid="trace-panel" />,
}));

const runState: {
  real: boolean;
  data: unknown;
  isLoading: boolean;
  error: unknown;
  refetch: () => void;
} = { real: false, data: undefined, isLoading: false, error: null, refetch: vi.fn() };
vi.mock("../hooks", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../hooks")>();
  return {
    ...actual,
    useEvaluationRun: (projectId: string, runId: string) =>
      runState.real ? actual.useEvaluationRun(projectId, runId) : runState,
  };
});

import { RunDetailView } from "./run-detail-view";

const requestFailed = (status: number) => new ApiError(status, `Request failed: ${status}`);

let qc: QueryClient;
const tree = () => (
  <QueryClientProvider client={qc}>
    <ToastProvider>
      <RunDetailView projectId="p1" runId="run1" />
    </ToastProvider>
  </QueryClientProvider>
);
function mount() {
  return render(tree());
}

beforeEach(() => {
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  runState.real = false;
  runState.data = undefined;
  runState.isLoading = false;
  runState.error = null;
  runState.refetch = vi.fn();
});
afterEach(cleanup);

describe("run detail error states", () => {
  it("shows not-found with a back link on a 404", () => {
    runState.error = requestFailed(404);
    mount();
    expect(screen.getByText("Evaluation run not found")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to evaluations" })).toBeTruthy();
  });

  it.each([401, 403])("shows the access copy on a %i", (status) => {
    runState.error = requestFailed(status);
    mount();
    expect(screen.getByText("You don't have access to this run")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to evaluations" })).toBeTruthy();
    expect(screen.queryByText("Evaluation run not found")).toBeNull();
  });

  it("shows a retry on a 500 and calls refetch once", () => {
    runState.error = requestFailed(500);
    mount();
    expect(screen.getByText("Couldn't load this run")).toBeTruthy();
    expect(screen.queryByText("Evaluation run not found")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(runState.refetch).toHaveBeenCalledTimes(1);
  });

  it("treats a network failure as a temporary failure", () => {
    runState.error = new TypeError("Failed to fetch");
    mount();
    expect(screen.getByText("Couldn't load this run")).toBeTruthy();
  });

  it("doesn't read a status out of an error's text", () => {
    runState.error = new Error("upstream at 10.0.0.1:404 reset the connection");
    mount();
    expect(screen.getByText("Couldn't load this run")).toBeTruthy();
    expect(screen.queryByText("Evaluation run not found")).toBeNull();
  });

  it("renders the page, not the error, when data is present", () => {
    runState.error = requestFailed(500);
    runState.data = { run: { evaluationName: "Billing routing", scorers: [] }, results: [] };
    mount();
    expect(screen.queryByText("Couldn't load this run")).toBeNull();
    expect(screen.queryByText("Evaluation run not found")).toBeNull();
    expect(screen.getByText("Billing routing")).toBeTruthy();
  });

  describe("with a cached run", () => {
    beforeEach(() => {
      runState.data = { run: { evaluationName: "Billing routing", scorers: [] }, results: [] };
    });

    it.each([
      [401, "You don't have access to this run"],
      [403, "You don't have access to this run"],
      [404, "Evaluation run not found"],
    ])("replaces the data on a %i", (status, message) => {
      runState.error = requestFailed(status);
      mount();
      expect(screen.getByText(message)).toBeTruthy();
      expect(screen.queryByText("Billing routing")).toBeNull();
    });

    it("keeps the data on screen on a 500", () => {
      runState.error = requestFailed(500);
      mount();
      expect(screen.queryByText("Couldn't load this run")).toBeNull();
      expect(screen.getByText("Billing routing")).toBeTruthy();
    });
  });

  describe("with a result open in the trace panel", () => {
    const result = {
      id: "res1",
      runId: "run1",
      testCaseId: "case-1",
      traceId: null,
      input: "I was charged twice for my July invoice",
      expectedOutput: "billing",
      candidateOutput: "billing",
      status: "passed",
      taskError: null,
      durationMs: 2400,
      cost: 0.012,
      createTime: "2026-07-17T10:24:00Z",
      scores: [],
    };

    function openPanel() {
      runState.data = {
        run: { evaluationName: "Billing routing", scorers: [] },
        results: [result],
      };
      const view = mount();
      fireEvent.click(screen.getByText(/charged twice/));
      expect(screen.getByTestId("trace-panel")).toBeTruthy();
      return view;
    }

    it.each([
      [401, "You don't have access to this run"],
      [403, "You don't have access to this run"],
      [404, "Evaluation run not found"],
    ])("closes the panel when a refetch answers %i", (status, message) => {
      const view = openPanel();
      runState.error = requestFailed(status);
      view.rerender(tree());
      expect(screen.queryByTestId("trace-panel")).toBeNull();
      expect(screen.getByText(message)).toBeTruthy();
    });

    it("keeps the panel when a refetch answers 500", () => {
      const view = openPanel();
      runState.error = requestFailed(500);
      view.rerender(tree());
      expect(screen.getByTestId("trace-panel")).toBeTruthy();
    });
  });
});

describe("run detail, one refetch after another", () => {
  type Answer = number | "network";

  function answer(next: Answer) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        if (next === "network") throw new TypeError("Failed to fetch");
        const body = { run: { evaluationName: "Billing routing", scorers: [] }, results: [] };
        return { ok: next < 400, status: next, json: async () => body } as Response;
      }),
    );
  }
  async function refetch(next: Answer) {
    answer(next);
    await act(async () => {
      await qc.refetchQueries();
      // React Query tells the page on the next tick.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  beforeEach(() => {
    runState.real = true;
  });
  async function openWithCachedRun() {
    answer(200);
    mount();
    expect(await screen.findByText("Billing routing")).toBeTruthy();
  }
  afterEach(() => vi.unstubAllGlobals());

  const refusals: [number, Answer, string][] = [
    [404, 500, "Evaluation run not found"],
    [403, 503, "You don't have access to this run"],
    [401, "network", "You don't have access to this run"],
  ];

  it.each(refusals)("preserves an initial %i through a %s", async (refusal, temporary, message) => {
    answer(refusal);
    mount();
    expect(await screen.findByText(message)).toBeTruthy();
    await refetch(temporary);
    expect(screen.getByText(message)).toBeTruthy();
    await refetch(200);
    await refetch(temporary);
    expect(screen.getByText("Billing routing")).toBeTruthy();
  });

  it.each(refusals)(
    "keeps a run hidden by a %i hidden after a %s",
    async (refusal, temporary, message) => {
      await openWithCachedRun();
      await refetch(refusal);
      expect(screen.getByText(message)).toBeTruthy();

      await refetch(temporary);
      await refetch(temporary);
      expect(screen.getByText(message)).toBeTruthy();
      expect(screen.queryByText("Billing routing")).toBeNull();

      // Opening the page again reads the same cache.
      cleanup();
      mount();
      expect(screen.queryByText("Billing routing")).toBeNull();

      // The newest refusal is the one shown, and a load that succeeds brings the run back.
      await refetch(refusal === 404 ? 403 : 404);
      expect(screen.queryByText(message)).toBeNull();
      await refetch(200);
      expect(screen.getByText("Billing routing")).toBeTruthy();
    },
  );

  it("keeps a run on screen through temporary failures only", async () => {
    await openWithCachedRun();
    await refetch(500);
    await refetch("network");
    expect(screen.getByText("Billing routing")).toBeTruthy();
  });
});

describe("run detail with the app's one retry", () => {
  type Reply = number | "pending";
  const runUrl = "/api/projects/p1/evaluations/runs/run1";
  const body = { run: { evaluationName: "Billing routing", scorers: [] }, results: [] };
  let replies: Reply[];
  let runRequests: number;

  beforeEach(() => {
    // One retry, as the app's client has (providers.tsx), with a shorter delay. Every
    // query is stale at once, as a run left open for over a minute is.
    qc = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 50 } } });
    runState.real = true;
    replies = [];
    runRequests = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url !== runUrl) return { ok: true, status: 200, json: async () => body } as Response;
        runRequests += 1;
        const next = replies.shift() ?? 200;
        if (next === "pending") return new Promise<Response>(() => {});
        return { ok: next < 400, status: next, json: async () => body } as Response;
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  async function openWithCachedRun() {
    mount();
    expect(await screen.findByText("Billing routing")).toBeTruthy();
  }
  async function refetch(...next: Reply[]) {
    replies = next;
    await act(async () => {
      await qc.refetchQueries();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("keeps a refused run hidden when the page is left before a retry", async () => {
    await openWithCachedRun();
    replies = [403];
    void qc.refetchQueries();
    await waitFor(() => expect(runRequests).toBe(2));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Leave within the retry delay, then come back once it has passed, while the
    // page's next load is still on its way.
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 100));
    replies = ["pending"];
    mount();
    await waitFor(() => expect(runRequests).toBe(3));
    expect(screen.getByText("You don't have access to this run")).toBeTruthy();
    expect(screen.queryByText("Billing routing")).toBeNull();
  });

  it.each([
    [401, "You don't have access to this run"],
    [403, "You don't have access to this run"],
    [404, "Evaluation run not found"],
  ])("shows a %i without retrying it", async (status, message) => {
    await openWithCachedRun();
    await refetch(status, 500);
    expect(runRequests).toBe(2);
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText("Billing routing")).toBeNull();
  });

  it("retries a temporary failure once", async () => {
    await openWithCachedRun();
    await refetch(500, 200);
    expect(runRequests).toBe(3);
    await refetch(503, 500);
    expect(runRequests).toBe(5);
    expect(screen.getByText("Billing routing")).toBeTruthy();
    expect(screen.queryByText("Couldn't load this run")).toBeNull();
  });
});
