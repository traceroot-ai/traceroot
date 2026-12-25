// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen } from "@testing-library/react";
import { mockRetention } from "@/test/retention-mock";

const mocks = vi.hoisted(() => ({
  sessionsData: { data: [], meta: { total: 0 } } as unknown,
  sessionsPending: false,
  sessionsFetching: false,
  clampToTotal: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "proj-1" }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/components/layout/layout-context", () => ({
  useLayout: () => ({ setHideAiButton: vi.fn() }),
}));

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ isPending: false }),
}));

vi.mock("@/lib/hooks/use-list-page-state", () => ({
  useListPageState: () => ({
    state: { dateFilter: { id: "7d" }, customStartDate: null, customEndDate: null, keyword: "" },
    queryOptions: { page: 1, limit: 50 },
    updateDateFilter: vi.fn(),
    updateCustomRange: vi.fn(),
    updateKeyword: vi.fn(),
    updateLimit: vi.fn(),
    goToPage: vi.fn(),
    clampToTotal: mocks.clampToTotal,
  }),
}));

vi.mock("@/features/traces/hooks", () => ({
  useSessions: () => ({
    data: mocks.sessionsData,
    isPending: mocks.sessionsPending,
    isFetching: mocks.sessionsFetching,
    error: null,
  }),
}));

vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));
vi.mock("@/lib/hooks/use-retention", () => ({
  useRetention: () => mockRetention(),
}));
vi.mock("@/ee/features/billing/PricingDialog", () => ({ PricingDialog: () => null }));
vi.mock("@/components/search-filter-bar", () => ({ SearchFilterBar: () => null }));
vi.mock("@/components/list-pagination", () => ({ ListPagination: () => null }));
vi.mock("@/features/traces/components/SessionDetailPanel", () => ({
  SessionDetailPanel: () => null,
}));

import SessionsPage from "./page";

afterEach(() => {
  cleanup();
  mocks.sessionsData = { data: [], meta: { total: 0 } };
  mocks.sessionsPending = false;
  mocks.sessionsFetching = false;
  mocks.clampToTotal.mockReset();
});

describe("SessionsPage", () => {
  it("shows the nav tabs and the no-sessions empty state", () => {
    render(<SessionsPage />);

    expect(screen.getByText("Traces")).toBeTruthy();
    expect(screen.getByText("Users")).toBeTruthy();
    expect(screen.getByText("Sessions")).toBeTruthy();
    expect(screen.getByText("No sessions found")).toBeTruthy();
  });

  it("clamps a page past the end of the list once the data has loaded", () => {
    // e.g. a bookmarked ?page_index=4 when only 30 sessions remain: the page has no
    // rows but the total says the list is not empty, so the page must be pulled back.
    mocks.sessionsData = { data: [], meta: { total: 30 } };
    render(<SessionsPage />);
    expect(mocks.clampToTotal).toHaveBeenCalledWith(30);
  });

  it("does not clamp while the sessions are still loading", () => {
    mocks.sessionsData = undefined;
    mocks.sessionsPending = true;
    render(<SessionsPage />);
    expect(mocks.clampToTotal).not.toHaveBeenCalled();
  });

  it("does not clamp on cached data while a refetch is in flight", () => {
    // A revisited page shows its cached response first; its total may be stale.
    mocks.sessionsData = { data: [], meta: { total: 30 } };
    mocks.sessionsFetching = true;
    render(<SessionsPage />);
    expect(mocks.clampToTotal).not.toHaveBeenCalled();
  });
});
