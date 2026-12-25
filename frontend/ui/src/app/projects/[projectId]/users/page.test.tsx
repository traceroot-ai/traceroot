// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen } from "@testing-library/react";
import { mockRetention } from "@/test/retention-mock";
const mocks = vi.hoisted(() => ({
  usersError: null as unknown,
  usersData: undefined as unknown,
  usersPending: false,
  usersFetching: false,
  clampToTotal: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "proj-1" }),
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("@/components/layout/layout-context", () => ({
  useLayout: () => ({ setHideAiButton: vi.fn() }),
}));

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({ data: { user: { id: "u1" } }, isPending: false }),
}));

vi.mock("@/features/traces/hooks", () => ({
  useUsers: () => ({
    data: mocks.usersData,
    isPending: mocks.usersPending,
    isFetching: mocks.usersFetching,
    error: mocks.usersError,
  }),
}));

vi.mock("@/lib/hooks/use-list-page-state", () => ({
  useListPageState: () => ({
    state: { dateFilter: { id: "7d" }, customStartDate: null, customEndDate: null, keyword: "" },
    queryOptions: {},
    updateDateFilter: vi.fn(),
    updateCustomRange: vi.fn(),
    updateKeyword: vi.fn(),
    updateLimit: vi.fn(),
    goToPage: vi.fn(),
    clampToTotal: mocks.clampToTotal,
  }),
}));

vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));
vi.mock("@/lib/hooks/use-retention", () => ({
  useRetention: () => mockRetention(),
}));
vi.mock("@/ee/features/billing/PricingDialog", () => ({ PricingDialog: () => null }));
vi.mock("@/components/search-filter-bar", () => ({ SearchFilterBar: () => null }));
vi.mock("@/components/list-pagination", () => ({ ListPagination: () => null }));
import UsersPage from "./page";

afterEach(() => {
  cleanup();
  mocks.usersError = null;
  mocks.usersData = undefined;
  mocks.usersPending = false;
  mocks.usersFetching = false;
  mocks.clampToTotal.mockReset();
});

describe("UsersPage", () => {
  it("renders loading state", () => {
    mocks.usersPending = true;
    render(<UsersPage />);
    expect(screen.getByText("Loading users...")).toBeTruthy();
  });

  it("shows the nav tabs and the no-users empty state", () => {
    mocks.usersData = { data: [], meta: { total: 0 } };
    render(<UsersPage />);

    expect(screen.getByText("Traces")).toBeTruthy();
    expect(screen.getByText("Users")).toBeTruthy();
    expect(screen.getByText("Sessions")).toBeTruthy();
    expect(screen.getByText("No users found")).toBeTruthy();
  });

  it("clamps a page past the end of the list once the data has loaded", () => {
    // e.g. a bookmarked ?page_index=4 when only 30 users remain: the page has no rows
    // but the total says the list is not empty, so the page must be pulled back.
    mocks.usersData = { data: [], meta: { total: 30 } };
    render(<UsersPage />);
    expect(mocks.clampToTotal).toHaveBeenCalledWith(30);
  });

  it("does not clamp while the users are still loading", () => {
    mocks.usersPending = true;
    render(<UsersPage />);
    expect(mocks.clampToTotal).not.toHaveBeenCalled();
  });

  it("does not clamp on cached data while a refetch is in flight", () => {
    // A revisited page shows its cached response first; its total may be stale.
    mocks.usersData = { data: [], meta: { total: 30 } };
    mocks.usersFetching = true;
    render(<UsersPage />);
    expect(mocks.clampToTotal).not.toHaveBeenCalled();
  });
});
