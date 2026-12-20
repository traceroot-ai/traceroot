// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React from "react";

const mocks = vi.hoisted(() => ({
  clampToTotal: vi.fn(),
  total: 3,
  isLoading: false,
  isPlaceholderData: false,
}));

vi.mock("@/features/traces/hooks", () => ({
  useTraces: () => ({
    data: { data: [], meta: { page: 5, limit: 50, total: mocks.total } },
    isLoading: mocks.isLoading,
    isPlaceholderData: mocks.isPlaceholderData,
    error: null,
  }),
  usePrefetchTraces: () => vi.fn(),
  useTracesExist: () => ({ data: { exists: true }, isPending: false }),
  useSpanIO: () => ({ data: undefined }),
}));
vi.mock("@/lib/hooks/use-list-page-state", () => ({
  useListPageState: () => ({
    state: {
      page: 5,
      limit: 50,
      dateFilter: { id: "all" },
      customStartDate: null,
      customEndDate: null,
      keyword: "",
    },
    goToPage: vi.fn(),
    clampToTotal: mocks.clampToTotal,
    updateLimit: vi.fn(),
    updateDateFilter: vi.fn(),
    updateCustomRange: vi.fn(),
    updateFilters: vi.fn(),
    queryOptions: { page: 5, limit: 50 },
  }),
}));
vi.mock("@/lib/hooks/use-local-storage", () => ({
  useLocalStorage: () => [false, vi.fn()],
}));
vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1", email: "e" } }, isPending: false }),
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
vi.mock("@/features/traces/components", () => ({
  TraceViewerPanel: () => null,
  GettingStarted: () => null,
}));
vi.mock("@/components/search-filter-bar", () => ({
  SearchFilterBar: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("@/features/traces/utils", () => ({ formatContentPreview: () => "" }));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: { children: React.ReactNode; href: string }) => (
    <a {...props}>{children}</a>
  ),
}));

import TracesPage from "./page";

function Wrapper({ children }: { children: React.ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

afterEach(() => {
  cleanup();
  mocks.clampToTotal.mockReset();
  mocks.total = 3;
  mocks.isLoading = false;
  mocks.isPlaceholderData = false;
});

describe("TracesPage page clamping", () => {
  it("clamps a page past the end of the list once the data has loaded", () => {
    // e.g. a bookmarked ?page_index=5 when only 3 traces exist.
    render(<TracesPage />, { wrapper: Wrapper });
    expect(mocks.clampToTotal).toHaveBeenCalledWith(3);
  });

  it("does not clamp on the previous query's placeholder rows", () => {
    // useTraces keeps the previous query's data while the next one loads; its total
    // belongs to that other query and would clamp a valid page.
    mocks.isPlaceholderData = true;
    mocks.total = 1;
    render(<TracesPage />, { wrapper: Wrapper });
    expect(mocks.clampToTotal).not.toHaveBeenCalled();
  });

  it("does not clamp while the traces are still loading", () => {
    mocks.isLoading = true;
    render(<TracesPage />, { wrapper: Wrapper });
    expect(mocks.clampToTotal).not.toHaveBeenCalled();
  });
});
