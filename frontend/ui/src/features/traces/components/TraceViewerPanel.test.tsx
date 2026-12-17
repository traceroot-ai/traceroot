// @vitest-environment jsdom
// Pin a non-UTC zone before anything reads the clock. CI runners are UTC, where
// new Date(naive) and parseAsUTC(naive) agree — so the self-trace pending-window
// tests below could not tell a local-time parse from a UTC one, and the regression
// they exist to guard would sail through.
process.env.TZ = "America/New_York";

import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, fireEvent } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  trace: {} as unknown,
  traceError: null as unknown,
  traceLoading: false,
  aiPanelOpen: false,
  detection: undefined as unknown,
  finding: undefined as unknown,
  rca: undefined as unknown,
  lastQuery: undefined as { queryKey: unknown[]; queryFn: () => unknown } | undefined,
}));

// Layout context: AI panel state only; fullscreen sizing comes from CSS variables.
vi.mock("@/components/layout/layout-context", () => ({
  useLayout: () => ({
    aiPanelOpen: mocks.aiPanelOpen,
    setAiPanelOpen: vi.fn(),
    setAiContext: vi.fn(),
    setAiInitialSessionId: vi.fn(),
    registerAiHost: () => () => {},
  }),
}));

// Trace fetch + stream — irrelevant to layout, stub them out.
vi.mock("@tanstack/react-query", () => ({
  useQuery: (opts: { queryKey: unknown[]; queryFn: () => unknown }) => {
    mocks.lastQuery = opts;
    return { data: mocks.trace, isLoading: mocks.traceLoading, error: mocks.traceError };
  },
}));
vi.mock("@/lib/api", () => ({ getTrace: vi.fn() }));
vi.mock("../hooks/use-trace-stream", () => ({ useTraceStream: vi.fn() }));
vi.mock("@/features/detectors/hooks/use-findings", () => ({
  useTraceFindings: () => ({ data: mocks.finding ? { findings: [mocks.finding] } : undefined }),
  useRca: () => ({ data: mocks.rca }),
  useTraceDetectorRuns: () => ({ data: undefined, isLoading: false, error: null }),
  useTraceDetectionState: () => ({ data: mocks.detection }),
  // Real predicate, so the test exercises the component's own gating.
  detectionInFlight: (d: { state?: string } | undefined) =>
    d?.state === "pending" || d?.state === "deciding",
}));

// Heavy children + resizable layout — replace with passthroughs so only the
// panel's own root wrapper (which carries the width class) matters.
vi.mock("./SpanTreeView", () => ({ SpanTreeView: () => null }));
vi.mock("./SpanInfoPanel", () => ({ SpanInfoPanel: () => <div data-testid="span-info" /> }));
vi.mock("./SpanTimelineView", () => ({ SpanTimelineView: () => <div data-testid="timeline" /> }));
vi.mock("./TraceDetectorsTab", () => ({
  TraceDetectorsTab: () => <div data-testid="detectors-tab" />,
}));
vi.mock("@/features/ai-assistant/components/ai-assistant-panel", () => ({
  AiAssistantPanel: () => <div data-testid="ai-panel" />,
}));
vi.mock("@/components/RetentionGateBanner", () => ({
  RetentionGateBanner: () => <div data-testid="retention-banner" />,
}));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => null,
}));

import { ApiError } from "@/lib/api/errors";
import type { TraceSource } from "@/lib/api/traces";
import { TraceViewerPanel } from "./TraceViewerPanel";

function renderPanel(
  props: {
    initialFullscreen?: boolean;
    source?: "detector" | "agent" | "user";
    runTimestamp?: string;
  } = {},
) {
  const { container } = render(
    <TraceViewerPanel
      projectId="proj-1"
      traceId="trace-1"
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      canNavigateUp={false}
      canNavigateDown={false}
      {...props}
    />,
  );
  // The slide-in wrapper is the outermost element and carries the width class.
  return container.firstElementChild as HTMLElement;
}

afterEach(() => {
  cleanup();
  mocks.trace = {};
  mocks.traceError = null;
  mocks.traceLoading = false;
  mocks.aiPanelOpen = false;
  mocks.detection = undefined;
  mocks.finding = undefined;
  mocks.rca = undefined;
});

describe("TraceViewerPanel layout", () => {
  it("clears the shell header and sidebar when fullscreen", () => {
    const panel = renderPanel({ initialFullscreen: true });
    expect(panel.className).toContain("top-[var(--app-header-h)]");
    expect(panel.className).toContain("w-[calc(100%-var(--app-nav-w))]");
  });

  it("uses the default 70% width when not fullscreen", () => {
    const panel = renderPanel({ initialFullscreen: false });
    expect(panel.className).toContain("w-[70%]");
    expect(panel.className).toContain("top-0");
  });
});

describe("TraceViewerPanel keyboard", () => {
  it("calls onClose when Escape is pressed", () => {
    const onClose = vi.fn();
    render(
      <TraceViewerPanel
        projectId="proj-1"
        traceId="trace-1"
        onClose={onClose}
        onNavigate={vi.fn()}
        canNavigateUp={false}
        canNavigateDown={false}
      />,
    );
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not call onClose when Escape's default was already prevented", () => {
    const onClose = vi.fn();
    render(
      <TraceViewerPanel
        projectId="proj-1"
        traceId="trace-1"
        onClose={onClose}
        onNavigate={vi.fn()}
        canNavigateUp={false}
        canNavigateDown={false}
      />,
    );
    const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    event.preventDefault();
    document.dispatchEvent(event);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("TraceViewerPanel detectors view", () => {
  it("renders a Detectors pill in the view toggle", () => {
    renderPanel();
    expect(screen.getByRole("button", { name: /detectors/i })).toBeTruthy();
  });

  it("renders the detectors tab even when the trace fetch failed", () => {
    // A failed/empty trace fetch must not hide the independently-loaded
    // detectors tab — it lives ahead of the isLoading/error/!trace guards.
    mocks.trace = undefined;
    mocks.traceError = new Error("boom");
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: /detectors/i }));
    expect(screen.getByTestId("detectors-tab")).toBeTruthy();
  });

  it("keeps the AI panel reachable on the detectors view", () => {
    // The AI panel is a top-level sibling of the main content, so switching the
    // detail panel to the Detectors view never hides it — the agent stays
    // usable on the Detectors tab.
    mocks.aiPanelOpen = true;
    renderPanel();
    expect(screen.getByTestId("ai-panel")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /detectors/i }));
    expect(screen.getByTestId("ai-panel")).toBeTruthy();
  });
});

describe("TraceViewerPanel detection indicator", () => {
  it("shows a Detecting chip while detection is queued", () => {
    // Evaluation is debounced ~1min, so without this the header sits empty for
    // that whole time and the page looks idle.
    mocks.detection = { state: "pending", detectorIds: ["d1"] };
    renderPanel();
    expect(screen.getByText("Detecting…")).toBeTruthy();
  });

  it("hides the chip once the analysis is available", () => {
    // hasRca means results have landed; the Alert badge speaks for them.
    mocks.detection = { state: "pending", detectorIds: ["d1"] };
    mocks.finding = { finding_id: "f1" };
    mocks.rca = { rca: { sessionId: "s1", status: "done" } };
    renderPanel();
    expect(screen.queryByText("Detecting…")).toBeNull();
    expect(screen.getByRole("button", { name: "Alert" })).toBeTruthy();
  });

  it("shows no chip when detection is ruled out or unknown", () => {
    mocks.detection = { state: "sampled_out", detectorIds: [] };
    renderPanel();
    expect(screen.queryByText("Detecting…")).toBeNull();
  });
});

describe("TraceViewerPanel content states", () => {
  it("renders the span detail panel in tree mode", () => {
    renderPanel();
    expect(screen.getByTestId("span-info")).toBeTruthy();
  });

  it("renders the loading state while the trace is fetching", () => {
    mocks.traceLoading = true;
    renderPanel();
    expect(screen.getByText("Loading trace...")).toBeTruthy();
  });

  it("renders the error state when the trace fetch fails", () => {
    mocks.trace = undefined;
    mocks.traceError = new Error("boom");
    renderPanel();
    expect(screen.getByText("Error loading trace")).toBeTruthy();
  });

  it("renders the retention banner when the trace fetch returns 403 retention error", () => {
    mocks.trace = undefined;
    mocks.traceError = new ApiError(403, {
      message: "Data outside retention window",
      retention_days: 15,
      cutoff: "2026-06-29T00:00:00",
      plan: "free",
    });
    renderPanel();
    expect(screen.getByTestId("retention-banner")).toBeTruthy();
  });

  it("renders the timeline view in timeline mode", () => {
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: /timeline/i }));
    expect(screen.getByTestId("timeline")).toBeTruthy();
  });

  it("renders the AI assistant panel when it is open", () => {
    mocks.aiPanelOpen = true;
    renderPanel();
    expect(screen.getByTestId("ai-panel")).toBeTruthy();
  });
});

describe("source-scoped fetch", () => {
  it("threads source into the queryKey and the getTrace call", async () => {
    renderPanel({ source: "detector" });
    expect(mocks.lastQuery!.queryKey).toContain("detector");
    await mocks.lastQuery!.queryFn();
    const { getTrace } = await import("@/lib/api");
    expect(vi.mocked(getTrace)).toHaveBeenCalledWith(
      "proj-1",
      "trace-1",
      "",
      undefined,
      "detector",
    );
  });

  it("keeps detector out of the queryKey when no source is given", () => {
    renderPanel();
    expect(mocks.lastQuery!.queryKey).not.toContain("detector");
  });
});

describe("detector self-trace not-yet-ingested state", () => {
  it("shows a 'still being recorded' hint instead of an error for a missing detector trace", () => {
    mocks.trace = null;
    renderPanel({ source: "detector" });
    expect(screen.getByText(/still being recorded/i)).toBeTruthy();
    expect(screen.queryByText("Error loading trace")).toBeNull();
  });

  it("treats a 404 as not-yet-ingested for a detector trace", () => {
    mocks.trace = null;
    mocks.traceError = new ApiError(404, "Trace not found");
    renderPanel({ source: "detector" });
    expect(screen.getByText(/still being recorded/i)).toBeTruthy();
    expect(screen.queryByText("Error loading trace")).toBeNull();
  });

  it("surfaces a non-404 failure as a real error for a detector trace", () => {
    mocks.trace = null;
    mocks.traceError = new ApiError(500, "backend exploded");
    renderPanel({ source: "detector" });
    expect(screen.getByText("Error loading trace")).toBeTruthy();
    expect(screen.queryByText(/still being recorded/i)).toBeNull();
  });

  it("surfaces a network-level failure as a real error for a detector trace", () => {
    mocks.trace = null;
    mocks.traceError = new Error("fetch failed");
    renderPanel({ source: "detector" });
    expect(screen.getByText("Error loading trace")).toBeTruthy();
    expect(screen.queryByText(/still being recorded/i)).toBeNull();
  });

  it("says a customer trace that can't be found (404) has expired or isn't ingested yet, not an error", () => {
    mocks.trace = null;
    mocks.traceError = new ApiError(404, "Trace not found");
    renderPanel();
    expect(screen.getByText("This trace has expired or isn’t ingested yet.")).toBeTruthy();
    expect(screen.queryByText("Error loading trace")).toBeNull();
  });

  it("keeps a customer trace's non-404 failure a real error", () => {
    mocks.trace = null;
    mocks.traceError = new ApiError(500, "backend exploded");
    renderPanel({ source: "user" });
    expect(screen.getByText("Error loading trace")).toBeTruthy();
    expect(screen.queryByText(/this trace has expired/i)).toBeNull();
  });

  it("shows the normal error for a missing user trace", () => {
    mocks.trace = null;
    renderPanel({ source: "user" });
    expect(screen.getByText("Error loading trace")).toBeTruthy();
    expect(screen.queryByText(/still being recorded/i)).toBeNull();
  });

  it("keeps an unknown internal source on the plain error, not the detector copy", () => {
    // Stands in for an internal source added later: it is internal, so its 404 is
    // not a customer error, but without a run timestamp the detector branch would
    // report it as "still being recorded" forever.
    mocks.trace = null;
    mocks.traceError = new ApiError(404, "Trace not found");
    renderPanel({ source: "assistant" as TraceSource });
    expect(screen.getByText("Error loading trace")).toBeTruthy();
    expect(screen.queryByText(/still being recorded/i)).toBeNull();
    expect(screen.queryByText(/analysis trace has been exported/i)).toBeNull();
  });
});

describe("agent trace not-yet-ingested state", () => {
  it("reads a 404 as ingest lag with analysis wording, not detector copy", () => {
    mocks.trace = null;
    mocks.traceError = new ApiError(404, "Trace not found");
    renderPanel({ source: "agent" });
    expect(screen.getByText(/analysis trace has been exported/i)).toBeTruthy();
    expect(screen.queryByText(/detector run/i)).toBeNull();
    expect(screen.queryByText("Error loading trace")).toBeNull();
  });

  it("never reads a stale detector-run timestamp as a failed analysis export", () => {
    // The detectors page used to pass the run's timestamp for a finding's
    // agent trace too; the RCA starts after the run and takes minutes, so an
    // available-but-not-yet-ingested trace read as "didn't reach the backend".
    mocks.trace = null;
    mocks.traceError = new ApiError(404, "Trace not found");
    const tenMinutesAgo = new Date(Date.now() - 10 * 60_000).toISOString().replace("Z", "");
    renderPanel({ source: "agent", runTimestamp: tenMinutesAgo });
    expect(screen.getByText(/analysis trace has been exported/i)).toBeTruthy();
    expect(screen.queryByText(/didn’t reach the backend/i)).toBeNull();
  });

  it("surfaces a non-404 failure as a real error for an agent trace", () => {
    mocks.trace = null;
    mocks.traceError = new ApiError(500, "backend exploded");
    renderPanel({ source: "agent" });
    expect(screen.getByText("Error loading trace")).toBeTruthy();
    expect(screen.queryByText(/analysis trace has been exported/i)).toBeNull();
  });
});

describe("detector self-trace pending window", () => {
  // Mirrors the wire format: the runs endpoint serializes a ClickHouse DateTime64 via
  // datetime.isoformat() on a naive value, so there is NO trailing "Z". Building these
  // with toISOString() would hide a local-vs-UTC parsing bug, since only the naive
  // shape is misread as local time.
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString().replace("Z", "");

  it("keeps the pending hint for a run inside the export window", () => {
    mocks.trace = null;
    mocks.traceError = new ApiError(404, "Trace not found");
    renderPanel({ source: "detector", runTimestamp: ago(5_000) });
    expect(screen.getByText(/still being recorded/i)).toBeTruthy();
    expect(screen.queryByText(/didn’t reach the backend/i)).toBeNull();
  });

  it("reports a permanently failed export once the window has passed", () => {
    mocks.trace = null;
    mocks.traceError = new ApiError(404, "Trace not found");
    renderPanel({ source: "detector", runTimestamp: ago(10 * 60_000) });
    expect(screen.getByText(/didn’t reach the backend/i)).toBeTruthy();
    expect(screen.queryByText(/still being recorded/i)).toBeNull();
  });

  it("stays pending when the run timestamp is unparseable", () => {
    // An unknown run time is not evidence that the export failed.
    mocks.trace = null;
    mocks.traceError = new ApiError(404, "Trace not found");
    renderPanel({ source: "detector", runTimestamp: "not-a-date" });
    expect(screen.getByText(/still being recorded/i)).toBeTruthy();
    expect(screen.queryByText(/didn’t reach the backend/i)).toBeNull();
  });

  it("still surfaces a non-404 failure as a real error for an old run", () => {
    mocks.trace = null;
    mocks.traceError = new ApiError(500, "backend exploded");
    renderPanel({ source: "detector", runTimestamp: ago(10 * 60_000) });
    expect(screen.getByText("Error loading trace")).toBeTruthy();
    expect(screen.queryByText(/didn’t reach the backend/i)).toBeNull();
    expect(screen.queryByText(/still being recorded/i)).toBeNull();
  });
});

describe("open in new tab", () => {
  it("carries source=detector in the popout URL for a self-trace", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    renderPanel({ source: "detector" });
    fireEvent.click(screen.getByTitle("Open in new tab"));
    const url = open.mock.calls[0][0] as string;
    expect(url).toContain("traceId=trace-1");
    expect(url).toContain("source=detector");
    open.mockRestore();
  });

  it("leaves source out of the popout URL for an original trace", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    renderPanel({ source: "user" });
    fireEvent.click(screen.getByTitle("Open in new tab"));
    const url = open.mock.calls[0][0] as string;
    expect(url).toContain("traceId=trace-1");
    expect(url).not.toContain("source=");
    open.mockRestore();
  });
});
