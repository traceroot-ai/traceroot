// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent, within } from "@testing-library/react";
import type { Loop } from "@/features/loops/hooks/use-loops";
import { loopSignalsHref } from "@/features/loops/signals-href";
import type { LoopRunDto } from "@traceroot/core/loops/pure";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  list: { data: undefined as unknown, isLoading: false, error: null as Error | null },
  // The project's unfiltered count, which the loop limit is read from.
  unfiltered: { data: undefined as unknown, isLoading: false, error: null as Error | null },
  keyword: "",
  updateKeyword: vi.fn(),
  setStatus: vi.fn(),
  deleteLoop: vi.fn(),
  deleteError: null as Error | null,
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ projectId: "proj-1" }),
  useRouter: () => ({ push: mocks.push }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/features/projects/components", () => ({ ProjectBreadcrumb: () => null }));
vi.mock("@/lib/hooks/use-list-return", () => ({ useRememberListQuery: () => {} }));
vi.mock("@/lib/hooks/use-scroll-to-top-on-change", () => ({ useScrollToTopOnChange: () => {} }));
vi.mock("@/lib/hooks/use-list-page-state", () => ({
  useListPageState: () => ({
    state: { page: 0, limit: 50, keyword: mocks.keyword },
    queryOptions: { page: 0, limit: 50, search_query: mocks.keyword || undefined },
    updateKeyword: mocks.updateKeyword,
    updateLimit: () => {},
    goToPage: () => {},
  }),
}));
// The splash has its own test; here it only has to show up.
vi.mock("@/features/loops/components/loops-empty", () => ({
  LoopsEmpty: () => <p>No loops yet</p>,
}));
vi.mock("@/features/loops/hooks/use-loops", () => ({
  useLoopList: (_projectId: string, query: { search_query?: string; limit?: number }) =>
    query.limit === 1 && !query.search_query ? mocks.unfiltered : mocks.list,
  useSetLoopStatus: () => ({ mutate: mocks.setStatus, isPending: false, error: null }),
  useDeleteLoop: () => ({
    mutate: mocks.deleteLoop,
    reset: () => {
      mocks.deleteError = null;
    },
    isPending: false,
    error: mocks.deleteError,
  }),
}));

import LoopsPage from "./page";

const run = (status: string, over: Record<string, unknown> = {}): LoopRunDto =>
  ({
    id: `r-${status}`,
    status,
    findingKeys: [],
    startedAt: "2026-11-11T09:00:00Z",
    createTime: "2026-11-11T09:00:00Z",
    error: null,
    summary: null,
    ...over,
  }) as unknown as LoopRunDto;

const loop = (over: Partial<Loop> = {}): Loop =>
  ({
    id: "l1",
    detectorId: "d1",
    name: "Coding agents",
    status: "active",
    failureStreak: 0,
    dryRun: false,
    schedule: { kind: "daily", hour: 9, timezone: "Europe/Berlin" },
    nextRunAt: "2026-11-12T08:00:00Z",
    lastRun: run("succeeded", { findingKeys: ["a", "b"] }),
    runCount: 5,
    avgCostUsd: 0.3332,
    signalCount: 3,
    ...over,
  }) as Loop;

const withLoops = (loops: Loop[], total = loops.length) => {
  mocks.list = {
    data: { data: loops, meta: { page: 0, limit: 50, total } },
    isLoading: false,
    error: null,
  };
  mocks.unfiltered = {
    data: { data: loops.slice(0, 1), meta: { page: 0, limit: 1, total } },
    isLoading: false,
    error: null,
  };
};

beforeEach(() => {
  // Fix the clock three hours before the fixture's next run, so relative times are stable.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-12T05:00:00Z"));
  vi.clearAllMocks();
  mocks.keyword = "";
  mocks.deleteError = null;
  mocks.list = { data: undefined, isLoading: false, error: null };
  mocks.unfiltered = { data: undefined, isLoading: false, error: null };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Loops list", () => {
  it("shows the empty state for a project with no loops, keeping the header action as Detectors does", () => {
    withLoops([]);
    render(<LoopsPage />);
    expect(screen.getByText("No loops yet")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect((screen.getByRole("button", { name: "New loop" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("lists each loop with its status, schedule, next run in its zone, last outcome, cost and signals", () => {
    withLoops([
      loop(),
      loop({
        id: "l2",
        name: "Flaky sweep",
        status: "paused",
        nextRunAt: null,
        lastRun: null,
        runCount: 0,
        avgCostUsd: null,
        signalCount: 0,
      }),
    ]);
    const { container } = render(<LoopsPage />);
    // An interactive row is a button to assistive tech, so rows are read from the table body.
    const rows = [...container.querySelectorAll<HTMLTableRowElement>("tbody tr")];
    expect(rows).toHaveLength(2);
    const first = within(rows[0]);
    expect(first.getByText("Active")).toBeTruthy();
    expect(first.getByText("Daily at 09:00 (CET)")).toBeTruthy();
    expect(first.getByTitle(/^Thu 12 Nov, 09:00 CET/).textContent).toBe("in 3h");
    // Last run as the Alerts list's "Last evaluated": the time, how long ago in its title.
    const lastCell = rows[0].querySelectorAll("td")[4];
    expect(lastCell.textContent).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(lastCell.getAttribute("title")).toBe("20 hours ago");
    expect(first.getByText("Succeeded · 2 findings")).toBeTruthy();
    expect(first.getByText("$0.3332")).toBeTruthy();
    const signals = first.getByRole("link", { name: "View signals found by Coding agents" });
    // Filtered by the loop's name (resolved to its hidden detector by the list route).
    const href = new URL(signals.getAttribute("href")!, "http://x");
    expect(href.pathname).toBe("/projects/proj-1/signals");
    expect(JSON.parse(href.searchParams.get("filters")!)).toEqual([
      { field: "loop", op: "in", value: ["Coding agents"] },
    ]);
    const second = within(rows[1]);
    expect(second.getByText("Paused")).toBeTruthy();
    expect(second.getByText("Never")).toBeTruthy();
    // A paused loop has no next run, and one never run no result: each cell is a dash,
    // and the row is dimmed.
    const cells = rows[1].querySelectorAll("td");
    expect(cells[3].textContent).toBe("—");
    expect(cells[5].textContent).toBe("—");
    expect(rows[1].className).toContain("opacity-50");
    expect(rows[0].className).not.toContain("opacity-50");
  });

  it("marks a dry-run loop and opens the reason of a system pause", () => {
    withLoops([
      loop({ dryRun: true }),
      loop({
        id: "l3",
        name: "Regressions",
        status: "paused_by_system",
        failureStreak: 5,
      }),
    ]);
    render(<LoopsPage />);
    expect(screen.getByText("Dry run")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Paused by system" }));
    expect(screen.getByText(/5 scheduled runs in a row failed/)).toBeTruthy();
  });

  it("reads each last-run outcome the Runs tab will show", () => {
    withLoops([
      loop({ id: "a", name: "A", lastRun: run("quiet") }),
      loop({
        id: "b",
        name: "B",
        lastRun: run("failed", { error: "BYOK gone" }),
      }),
      loop({ id: "c", name: "C", lastRun: run("skipped_blocked") }),
      loop({ id: "d", name: "D", lastRun: run("pending", { startedAt: null }) }),
    ]);
    render(<LoopsPage />);
    for (const text of ["Nothing new", "Failed", "Skipped (plan limit)", "Queued"]) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(screen.getByText("Failed").getAttribute("title")).toBe("BYOK gone");
  });

  it("pauses an active loop and resumes a stopped one from the row menu", () => {
    withLoops([loop(), loop({ id: "l2", name: "Stopped", status: "paused_by_system" })]);
    render(<LoopsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Coding agents" }));
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(mocks.setStatus).toHaveBeenCalledWith({ loopId: "l1", action: "pause" });
    fireEvent.click(screen.getByRole("button", { name: "Actions for Stopped" }));
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(mocks.setStatus).toHaveBeenLastCalledWith({ loopId: "l2", action: "resume" });
  });

  it("deletes only after the name is typed", () => {
    withLoops([loop()]);
    render(<LoopsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Coding agents" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const confirm = screen.getByRole("button", { name: "Delete" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText("Coding agents"), {
      target: { value: "Coding agents" },
    });
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    expect(mocks.deleteLoop).toHaveBeenCalledWith("l1", expect.any(Object));
  });

  it("clears a failed delete's error when the dialog closes", () => {
    withLoops([loop(), loop({ id: "l2", name: "Other" })]);
    mocks.deleteError = new Error("Delete failed");
    render(<LoopsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Coding agents" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.getByText("Delete failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getByRole("button", { name: "Actions for Other" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(screen.queryByText("Delete failed")).toBeNull();
  });

  it("opens the loop's signals from the row menu, as the detail menu does", () => {
    withLoops([loop()]);
    render(<LoopsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Coding agents" }));
    const view = screen.getByRole("link", { name: "View signals" });
    expect(view.getAttribute("href")).toBe(loopSignalsHref("proj-1", "Coding agents"));
    fireEvent.click(view);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("opens a row on click, but not when its signal count or menu is clicked", () => {
    withLoops([loop()]);
    render(<LoopsPage />);
    fireEvent.click(screen.getByRole("link", { name: /View signals found by/ }));
    fireEvent.click(screen.getByRole("button", { name: "Actions for Coding agents" }));
    expect(mocks.push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Daily at 09:00 (CET)"));
    expect(mocks.push).toHaveBeenCalledWith("/projects/proj-1/loops/l1");
  });

  it("opens a row from the keyboard, but not on Enter from a control inside it", () => {
    withLoops([loop()]);
    const { container } = render(<LoopsPage />);
    const row = container.querySelector<HTMLTableRowElement>("tbody tr")!;
    expect(row.tabIndex).toBe(0);
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions for Coding agents" }), {
      key: "Enter",
    });
    expect(mocks.push).not.toHaveBeenCalled();
    fireEvent.keyDown(row, { key: "Enter" });
    expect(mocks.push).toHaveBeenCalledWith("/projects/proj-1/loops/l1");
  });

  it("truncates a long name, with the whole name in the cell's title", () => {
    const long = "A very long loop name that would otherwise push the other columns off the screen";
    withLoops([loop({ name: long, dryRun: true })]);
    render(<LoopsPage />);
    const name = screen.getByText(long);
    expect(name.className).toContain("truncate");
    expect(name.closest("td")!.getAttribute("title")).toBe(long);
    expect(screen.getByText("Dry run").className).toContain("shrink-0");
  });

  it("does not open the row on a click inside its menu, between the actions", () => {
    withLoops([loop()]);
    render(<LoopsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Actions for Coding agents" }));
    fireEvent.click(screen.getByRole("button", { name: "Pause" }).parentElement!);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("keeps New loop disabled at the limit while a search shows fewer loops", () => {
    mocks.keyword = "Loop 1";
    withLoops([loop({ id: "l1", name: "Loop 1" })]);
    mocks.unfiltered = {
      data: { data: [loop()], meta: { page: 0, limit: 1, total: 5 } },
      isLoading: false,
      error: null,
    };
    render(<LoopsPage />);
    expect((screen.getByRole("button", { name: "New loop" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText("5 of 5 loops used")).toBeTruthy();
  });

  it("keeps New loop disabled until the project's loop count has loaded", () => {
    mocks.keyword = "inventory";
    withLoops([loop({ id: "l1", name: "Inventory check" })]);
    mocks.unfiltered = { data: undefined, isLoading: true, error: null };
    render(<LoopsPage />);
    expect((screen.getByRole("button", { name: "New loop" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.queryByText(/loops used/)).toBeNull();
  });

  it("disables New loop at five loops and says why", () => {
    withLoops(Array.from({ length: 5 }, (_, i) => loop({ id: `l${i}`, name: `Loop ${i}` })));
    render(<LoopsPage />);
    expect((screen.getByRole("button", { name: "New loop" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    expect(screen.getByText("5 of 5 loops used")).toBeTruthy();
  });

  it("offers New loop below the limit", () => {
    withLoops([loop()]);
    render(<LoopsPage />);
    const button = screen.getByRole("button", { name: "New loop" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(mocks.push).toHaveBeenCalledWith("/projects/proj-1/loops/new");
  });

  it("handles a search with no match and a load error", () => {
    mocks.keyword = "zzz";
    withLoops([], 0);
    const { unmount } = render(<LoopsPage />);
    expect(screen.getByText(/No loops match/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(mocks.updateKeyword).toHaveBeenCalledWith("");
    unmount();
    mocks.keyword = "";
    mocks.list = { data: undefined, isLoading: false, error: new Error("boom") };
    render(<LoopsPage />);
    expect(screen.getByText("Error loading loops")).toBeTruthy();
    expect(screen.getByText("boom")).toBeTruthy();
  });
});
