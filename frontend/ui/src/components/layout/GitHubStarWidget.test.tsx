// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { GitHubStarWidget } from "@/components/layout/GitHubStarWidget";

// React's act() warning gate; required for effects to flush synchronously
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("GitHubStarWidget", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function render() {
    act(() => {
      root.render(<GitHubStarWidget />);
    });
  }

  function stubStars(stars: number | null) {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ stars }),
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  async function renderAndFlush() {
    render();
    // flush the fetch promise chain
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("renders the card with copy and star link once mounted", async () => {
    stubStars(614);

    await renderAndFlush();

    expect(container.textContent).toContain("traceroot");
    expect(container.textContent).toContain("Star on GitHub");
    expect(container.textContent).toContain("614");

    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toContain("github.com");
  });

  it("stays hidden and skips the fetch when previously dismissed", async () => {
    localStorage.setItem("github-star-widget-dismissed", "true");
    const fetchMock = stubStars(614);

    await renderAndFlush();

    expect(container.textContent).not.toContain("Star on GitHub");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("dismisses on close click and persists the choice", async () => {
    stubStars(614);

    await renderAndFlush();

    const dismiss = container.querySelector<HTMLButtonElement>('[aria-label="Dismiss"]');
    expect(dismiss).not.toBeNull();
    act(() => {
      dismiss!.click();
    });

    expect(container.textContent).not.toContain("Star on GitHub");
    expect(localStorage.getItem("github-star-widget-dismissed")).toBe("true");
  });

  it("reads the star count from the app's own route, not GitHub", async () => {
    const fetchMock = stubStars(1500);

    await renderAndFlush();

    expect(fetchMock).toHaveBeenCalledWith("/api/github/stars");
    expect(container.textContent).toContain("1.5k");
  });

  it("shows a dash when the server has no count", async () => {
    stubStars(null);

    await renderAndFlush();

    expect(container.textContent).toContain("Star on GitHub");
    expect(container.textContent).toContain("—");
  });

  it("shows a dash when the route answers with an error, as an older server would", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 404 }));

    await renderAndFlush();

    expect(container.textContent).toContain("Star on GitHub");
    expect(container.textContent).toContain("—");
  });

  it("shows a dash when the request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));

    await renderAndFlush();

    expect(container.textContent).toContain("Star on GitHub");
    expect(container.textContent).toContain("—");
  });
});
