// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

let currentParams = new URLSearchParams();
const replace = vi.fn();

vi.mock("next/navigation", () => ({
  useSearchParams: () => currentParams,
  useRouter: () => ({ replace }),
  usePathname: () => "/traces",
}));

import { useUrlPagination } from "./use-url-pagination";

beforeEach(() => {
  currentParams = new URLSearchParams();
  replace.mockClear();
});

describe("useUrlPagination", () => {
  it("goToPage writes the page to the URL and keeps the other params", () => {
    currentParams = new URLSearchParams({ search: "checkout" });
    const { result } = renderHook(() => useUrlPagination());

    act(() => result.current.goToPage(2));

    expect(result.current.page).toBe(2);
    const url = new URL(replace.mock.calls[0][0] as string, "http://x");
    expect(url.searchParams.get("page_index")).toBe("2");
    expect(url.searchParams.get("search")).toBe("checkout");
  });

  it("follows an external URL change, such as the sidebar link to the same list", () => {
    currentParams = new URLSearchParams({ page_index: "2" });
    const { result, rerender } = renderHook(() => useUrlPagination());
    expect(result.current.page).toBe(2);

    currentParams = new URLSearchParams();
    rerender();

    expect(result.current.page).toBe(0);
  });

  it("still follows the URL after the current page number is submitted again", () => {
    currentParams = new URLSearchParams({ page_index: "2" });
    const { result, rerender } = renderHook(() => useUrlPagination());

    // Blurring the page input without editing it submits the page already shown.
    act(() => result.current.goToPage(2));
    currentParams = new URLSearchParams();
    rerender();

    expect(result.current.page).toBe(0);
  });

  it("still follows the URL after the current page size is picked again", () => {
    const { result, rerender } = renderHook(() => useUrlPagination());

    act(() => result.current.setLimit(50));
    currentParams = new URLSearchParams({ page_index: "4", page_limit: "100" });
    rerender();

    expect(result.current.page).toBe(4);
    expect(result.current.limit).toBe(100);
  });

  // Until a navigation commits, useSearchParams still returns the old params, so
  // these tests leave currentParams alone between the two page changes.
  it("writes the URL when going back to the first page before the last write commits", () => {
    const { result } = renderHook(() => useUrlPagination());

    act(() => result.current.goToPage(2));
    act(() => result.current.goToPage(0));

    expect(result.current.page).toBe(0);
    expect(replace).toHaveBeenCalledTimes(2);
    const url = new URL(replace.mock.calls[1][0] as string, "http://x");
    expect(url.searchParams.get("page_index")).toBeNull();
  });

  it("still follows the URL after a write that was replaced before it committed", () => {
    const { result, rerender } = renderHook(() => useUrlPagination());

    act(() => result.current.goToPage(2));
    act(() => result.current.goToPage(0));
    currentParams = new URLSearchParams({ page_index: "4" });
    rerender();

    expect(result.current.page).toBe(4);
  });
});
