// @vitest-environment jsdom
// What the traces page does when the trace API refuses the project. The trace
// hooks, the API client and React Query are the real ones, and `fetch` is stubbed.
// Auth, navigation, list state, local storage and child components are mocked.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import { mockRetention } from "@/test/retention-mock";

vi.mock("@/lib/hooks/use-list-page-state", () => ({
  useListPageState: () => ({
    state: { dateFilter: "all", customStartDate: null, customEndDate: null, keyword: "" },
    goToPage: vi.fn(),
    updateLimit: vi.fn(),
    updateDateFilter: vi.fn(),
    updateCustomRange: vi.fn(),
    updateFilters: vi.fn(),
    updateKeyword: vi.fn(),
    queryOptions: { page: 1, limit: 50 },
  }),
}));
// The page's Live switch is read through this hook, and so are the trace list's
// columns, which stay at their defaults.
const live = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/hooks/use-local-storage", () => ({
  useLocalStorage: (key: string) => [key.startsWith("traceroot:traces:live") && live.on, vi.fn()],
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1", email: "e" } }, isPending: false }),
  authClient: { getSession: async () => ({ data: null }) },
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "p1" }),
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock("@/components/layout/layout-context", () => ({
  useLayout: () => ({ setHideAiButton: vi.fn() }),
}));
vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));
vi.mock("@/lib/hooks/use-retention", () => ({
  useRetention: () => mockRetention(),
}));
vi.mock("@/ee/features/billing/PricingDialog", () => ({ PricingDialog: () => null }));
vi.mock("@/features/traces/components", () => ({
  TraceViewerPanel: () => null,
  GettingStarted: () => <div data-testid="getting-started" />,
}));
vi.mock("@/components/search-filter-bar", () => ({
  SearchFilterBar: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => (
    <a {...props}>{children}</a>
  ),
}));

import TracesPage from "./page";

/** How long each stubbed response takes, so a request in flight is visible on the page. */
const LATENCY_MS = 200;
/** React Query's delay before its first retry. */
const RETRY_DELAY_MS = 1_000;
/** Long enough for a request and its one retry to fail, so the error is on screen. */
const SETTLE_MS = 2 * LATENCY_MS + RETRY_DELAY_MS + 50;
const EXISTS_PATH = "/projects/p1/traces/exists";

type Answer = { status: number; body: unknown };
let answers: { exists: Answer; list: Answer };
const fetchMock = vi.fn((input: RequestInfo | URL) => {
  const url = String(input);
  const answer = url.includes(EXISTS_PATH)
    ? answers.exists
    : url.includes("/projects/p1/traces")
      ? answers.list
      : { status: 404, body: { detail: "Not found" } };
  return new Promise<Response>((resolve) =>
    setTimeout(
      () =>
        resolve(
          new Response(JSON.stringify(answer.body), {
            status: answer.status,
            headers: { "content-type": "application/json" },
          }),
        ),
      LATENCY_MS,
    ),
  );
});
const existsCalls = () =>
  fetchMock.mock.calls.filter(([input]) => String(input).includes(EXISTS_PATH)).length;
const listCalls = () =>
  fetchMock.mock.calls.filter(([input]) => String(input).includes("/projects/p1/traces?")).length;

function renderPage() {
  // One retry, as in the app's QueryClient (providers.tsx).
  const client = new QueryClient({ defaultOptions: { queries: { retry: 1 } } });
  return render(
    <QueryClientProvider client={client}>
      <TracesPage />
    </QueryClientProvider>,
  );
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fetchMock.mockClear();
  live.on = false;
});

describe.each([
  [403, "No access to this project", "You don't have access to this project."],
  [404, "Project not found", "This project doesn't exist or has been deleted."],
])("the traces page of a project the API refuses with %i", (status, detail, text) => {
  beforeEach(() => {
    const refused = { status, body: { detail } };
    answers = { exists: refused, list: refused };
  });

  it("stays on the error instead of going back to loading every few seconds", async () => {
    renderPage();
    await advance(SETTLE_MS);
    expect(screen.getByText("Error loading traces")).toBeTruthy();
    const asked = existsCalls();

    // Look twice a second, across several of the 3 s polls a project with no
    // traces gets.
    for (let t = 500; t <= 12_000; t += 500) {
      await advance(500);
      expect(screen.queryByText("Loading traces..."), `at ${t} ms`).toBeNull();
      expect(screen.getByText("Error loading traces"), `at ${t} ms`).toBeTruthy();
    }
    expect(existsCalls()).toBe(asked);
  });

  it("stays on the error with Live refresh on, too", async () => {
    live.on = true;
    renderPage();
    await advance(SETTLE_MS);
    expect(screen.getByText("Error loading traces")).toBeTruthy();
    const listed = listCalls();

    // Across several of Live's 5 s refreshes.
    for (let t = 500; t <= 12_000; t += 500) {
      await advance(500);
      expect(screen.queryByText("Loading traces..."), `at ${t} ms`).toBeNull();
    }
    expect(listCalls()).toBe(listed);
  });

  it("says the project can't be opened, not that the API server is down", async () => {
    renderPage();
    await advance(SETTLE_MS);

    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByText(/make sure the api server/i)).toBeNull();
  });
});

describe("a 404 that isn't the access check's", () => {
  it("keeps the generic error, since a wrong API URL also answers 404", async () => {
    const missing = { status: 404, body: { detail: "Not Found" } };
    answers = { exists: missing, list: missing };
    renderPage();
    await advance(SETTLE_MS);

    expect(screen.getByText(/make sure the api server/i)).toBeTruthy();
    expect(screen.queryByText("This project doesn't exist or has been deleted.")).toBeNull();
  });
});

describe("the traces page of a project with no traces yet", () => {
  it("keeps asking every 3 s, so the page moves on when the first trace arrives", async () => {
    answers = {
      exists: { status: 200, body: { exists: false } },
      list: { status: 200, body: { data: [], meta: { page: 1, limit: 50, total: 0 } } },
    };
    renderPage();
    await advance(SETTLE_MS);
    expect(screen.getByTestId("getting-started")).toBeTruthy();
    const asked = existsCalls();

    await advance(3_000 + LATENCY_MS);
    expect(existsCalls()).toBe(asked + 1);
    expect(screen.getByTestId("getting-started")).toBeTruthy();
  });

  it("keeps asking after a server error, which can clear on its own", async () => {
    const down = { status: 503, body: { detail: "Authentication service unavailable" } };
    answers = { exists: down, list: down };
    renderPage();
    await advance(SETTLE_MS);
    expect(screen.getByText(/make sure the api server/i)).toBeTruthy();
    const asked = existsCalls();

    await advance(3_000 + LATENCY_MS);
    expect(existsCalls()).toBeGreaterThan(asked);
  });
});

describe("the traces page of a project with traces, with Live on", () => {
  it("refreshes the list every 5 s", async () => {
    live.on = true;
    const row = { trace_id: "t1", name: "n", trace_start_time: 0, error_count: 0, span_count: 1 };
    answers = {
      exists: { status: 200, body: { exists: true } },
      list: { status: 200, body: { data: [row], meta: { page: 1, limit: 50, total: 1 } } },
    };
    renderPage();
    await advance(SETTLE_MS);
    expect(screen.queryByText("Error loading traces")).toBeNull();
    const listed = listCalls();

    await advance(5_000 + LATENCY_MS);
    expect(listCalls()).toBe(listed + 1);
  });
});
