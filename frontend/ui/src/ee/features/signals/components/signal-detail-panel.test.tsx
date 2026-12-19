// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { FIRST_LOOK_NOTICE } from "@traceroot/core/loops/pure";
import type { SignalSource } from "@traceroot/core/signals";

const layoutMocks = vi.hoisted(() => ({
  setAiPanelOpen: vi.fn(),
  setAiContext: vi.fn(),
  setAiInitialSessionId: vi.fn(),
  release: vi.fn(),
  loopsEnabled: true,
}));

vi.mock("@/components/layout/layout-context", () => ({
  useLayout: () => ({
    aiPanelOpen: false,
    setAiPanelOpen: layoutMocks.setAiPanelOpen,
    setAiContext: layoutMocks.setAiContext,
    setAiInitialSessionId: layoutMocks.setAiInitialSessionId,
    registerAiHost: () => layoutMocks.release,
    loopsEnabled: layoutMocks.loopsEnabled,
  }),
}));

vi.mock("@/features/ai-assistant/components/ai-assistant-panel", () => ({
  AiAssistantPanel: () => null,
}));

vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => null,
}));

// Captures the chart's rows, to check the series a Loop's signal plots.
const chart = vi.hoisted(() => ({ rows: [] as unknown[][] }));
vi.mock("@/features/dashboards/components/renderers", () => ({
  QueryWidgetRenderer: ({ result }: { result: { rows: unknown[][] } }) => {
    chart.rows = result.rows;
    return null;
  },
}));

vi.mock("./run-rca", () => ({
  RunRca: ({
    state,
    available,
    showState = true,
  }: {
    state: string | null;
    available: boolean;
    showState?: boolean;
  }) => (
    <div>
      run-rca:{String(state)}
      {showState ? "" : ":quiet"}
      {available ? ":can-run" : ":cannot-run"}
    </div>
  ),
}));
vi.mock("./signal-status-control", () => ({ SignalStatusControl: () => null }));

const signalDetail = vi.hoisted(() => ({
  merged: false,
  signal: {
    id: "sig-1",
    detectorId: "det-1",
    detectorName: "Det" as string | null,
    source: { kind: "detector" } as SignalSource,
    title: "Tool times out",
    status: "open",
    hitCount: 1,
    firstSeenAt: "2026-01-01T00:00:00Z",
    lastSeenAt: "2026-01-01T00:00:00Z",
    createTime: "2026-01-01T00:00:00Z",
    criteriaCovers: "Covers X",
    criteriaExcludes: "Excludes Y",
    criteriaValidated: true as boolean | null,
    reopenSeq: 0,
    rca: { currentState: null as string | null, canonicalFindingId: null },
    canonicalRca: null as {
      findingId: string;
      reopenSeq: number;
      traceId: string | null;
      sessionId: string | null;
      result: string | null;
    } | null,
    rcaHistory: [] as {
      reopenSeq: number;
      findingId: string;
      status: string;
      createTime: string;
    }[],
  },
  grouping: false,
  hits: [
    {
      runId: "run-1",
      traceId: "trace-1",
      findingId: "finding-1",
      seenAt: "2026-01-01T00:00:00Z",
      traceStartTime: "2026-01-01T00:00:00Z",
    },
  ],
  window: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z", granularity: "day" },
  hitSeries: [] as { bucket: string; hits: number; unaffected: number | null }[],
  statusEvents: [] as { reason: string | null; gitRef: string | null; createTime: string }[],
  versions: [] as {
    gitRef: string | null;
    hits: number;
    firstSeenAt: string | null;
    lastSeenAt: string | null;
  }[],
  lastReopen: null as { gitRef: string | null; reopenedAt: string } | null,
}));

/** Set per test: true while the previous window's answer stands in for a new one. */
const signalQuery = vi.hoisted(() => ({ isPlaceholderData: false }));
const useLoopRuns = vi.hoisted(() => vi.fn(() => ({ data: undefined })));
vi.mock("@/features/loops/hooks/use-loops", () => ({ useLoopRuns }));

vi.mock("../hooks", () => ({
  useSignal: () => ({
    data: signalDetail,
    isPending: false,
    error: null,
    isPlaceholderData: signalQuery.isPlaceholderData,
  }),
  useSignalTraces: () => ({ data: new Map(), isPending: false }),
  rcaInProgress: (state: string | null) => state === "pending" || state === "running",
}));

import { SignalDetailPanel } from "./signal-detail-panel";

function renderPanel(onOpenTrace = vi.fn(), versionTracesHref?: (gitRef: string) => string) {
  render(
    <SignalDetailPanel
      projectId="proj-1"
      signalId="sig-1"
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      canNavigateUp={false}
      canNavigateDown={false}
      onOpenTrace={onOpenTrace}
      range={{}}
      rangePicker={null}
      tracesHref="/projects/proj-1/traces"
      versionTracesHref={versionTracesHref}
      fullscreen={false}
      onToggleFullscreen={vi.fn()}
    />,
  );
  return onOpenTrace;
}

afterEach(() => {
  cleanup();
  signalQuery.isPlaceholderData = false;
  signalDetail.signal.criteriaValidated = true;
  signalDetail.signal.reopenSeq = 0;
  signalDetail.signal.rca = { currentState: null, canonicalFindingId: null };
  signalDetail.signal.canonicalRca = null;
  signalDetail.signal.rcaHistory = [];
  signalDetail.grouping = false;
  signalDetail.signal.detectorName = "Det";
  signalDetail.signal.source = { kind: "detector" };
  signalDetail.hitSeries = [];
  signalDetail.versions = [];
  signalDetail.statusEvents = [];
  signalDetail.lastReopen = null;
  signalDetail.signal.status = "open";
  chart.rows = [];
  useLoopRuns.mockClear();
  layoutMocks.loopsEnabled = true;
  layoutMocks.setAiPanelOpen.mockReset();
  layoutMocks.setAiContext.mockReset();
  layoutMocks.setAiInitialSessionId.mockReset();
  layoutMocks.release.mockReset();
});

describe("SignalDetailPanel header", () => {
  // Layout itself is checked in the browser; this pins the structure that keeps
  // a narrow panel's header from overlapping: the header sizes to the panel,
  // the title (shown nowhere else) stays and shortens in place, the id is the
  // first to go, and the copy button stays.
  it("keeps the title and shortens it, dropping the id first in a narrow panel", () => {
    renderPanel();
    const copy = screen.getByTitle("Copy signal ID");
    const title = screen.getByRole("heading", { level: 2 });
    expect(title.className).toContain("truncate");
    expect(title.className).toContain("min-w-0");
    expect(title.className).not.toContain("hidden");
    const id = screen.getByTitle("sig-1");
    expect(id.textContent).toBe("sig-1");
    expect(id.className).toMatch(/(^| )hidden( |$)/);
    expect(id.className).toContain("@[640px]:inline");
    expect(id.className).toContain("truncate");
    const row = title.parentElement!;
    expect(row.contains(id)).toBe(true);
    expect(row.contains(copy)).toBe(true);
    expect(row.className).toContain("overflow-hidden");
    expect(row.className).toContain("flex-1");
    expect(row.parentElement!.className).toContain("@container");
  });
});

describe("SignalDetailPanel analysis of an earlier opening", () => {
  const analysed = (reopenSeq: number) => {
    // A deployment that can run analyses, so the panel can offer one.
    signalDetail.grouping = true;
    signalDetail.signal.canonicalRca = {
      findingId: "f0",
      reopenSeq,
      traceId: null,
      sessionId: null,
      result: "Root cause: the tool times out",
    };
    signalDetail.signal.rcaHistory = [
      { reopenSeq: 0, findingId: "f0", status: "done", createTime: "2026-01-01T00:00:00Z" },
    ];
  };

  it("says the analysis is from before the signal reopened, and offers a new one", () => {
    analysed(0);
    signalDetail.signal.reopenSeq = 1;
    renderPanel();
    expect(screen.getByText(/before the signal reopened/)).toBeTruthy();
    // No analysis was asked for the reopening: the cooldown or a Manual detector.
    expect(screen.getByText(/No new analysis ran/)).toBeTruthy();
    // One paragraph: the button adds no state line of its own here.
    expect(screen.getByText("run-rca:null:quiet:can-run")).toBeTruthy();
    expect(screen.getByText("Root cause: the tool times out")).toBeTruthy();
  });

  it.each([
    ["failed", "The new analysis failed."],
    ["running", "A new analysis is running."],
  ])("says in the same paragraph that the reopening's analysis is %s", (state, sentence) => {
    analysed(0);
    signalDetail.signal.reopenSeq = 1;
    signalDetail.signal.rca = { currentState: state, canonicalFindingId: null };
    renderPanel();
    const note = screen.getByText(/before the signal reopened/);
    // One sentence about when, one about the reopening, spaced as read.
    expect(note.textContent).toMatch(
      /^This analysis is from \S.*\S, before the signal reopened\. /,
    );
    expect(note.textContent?.endsWith(sentence)).toBe(true);
    expect(note.textContent).not.toContain("No new analysis ran");
    expect(screen.getByText(`run-rca:${state}:quiet:can-run`)).toBeTruthy();
  });

  it("does not date an analysis carried over from a merged signal as before a reopening", () => {
    analysed(-1);
    signalDetail.signal.reopenSeq = 1;
    renderPanel();
    expect(screen.queryByText(/before the signal reopened/)).toBeNull();
    expect(screen.queryByText(/run-rca:/)).toBeNull();
  });

  it.each([
    ["failed", "This signal's own analysis failed."],
    ["running", "This signal's own analysis is running."],
  ])(
    "shows this signal's own %s analysis beside one carried over by a merge",
    (state, sentence) => {
      analysed(-1);
      signalDetail.signal.rca = { currentState: state, canonicalFindingId: null };
      renderPanel();
      const note = screen.getByText(/from a signal merged into this one/);
      expect(note.textContent?.endsWith(sentence)).toBe(true);
      expect(screen.queryByText(/before the signal reopened/)).toBeNull();
      // The carried-over answer stays, and the run control retries or shows the run.
      expect(screen.getByText(`run-rca:${state}:quiet:can-run`)).toBeTruthy();
      expect(screen.getByText("Root cause: the tool times out")).toBeTruthy();
    },
  );

  it("gives no cooldown reason where the deployment runs no analysis at all", () => {
    analysed(0);
    signalDetail.signal.reopenSeq = 1;
    signalDetail.grouping = false;
    renderPanel();
    const note = screen.getByText(/before the signal reopened/);
    expect(note.textContent).not.toContain("No new analysis ran");
    // The run control explains the missing key.
    expect(screen.getByText("run-rca:null:quiet:cannot-run")).toBeTruthy();
  });

  it("says nothing extra when the analysis is of the current opening", () => {
    analysed(1);
    signalDetail.signal.reopenSeq = 1;
    renderPanel();
    expect(screen.queryByText(/before the signal reopened/)).toBeNull();
    expect(screen.queryByText(/run-rca:/)).toBeNull();
    expect(screen.getByText("Root cause: the tool times out")).toBeTruthy();
  });
});

describe("SignalDetailPanel criteria check", () => {
  it("says when the criteria did not pass their check at creation", () => {
    signalDetail.signal.criteriaValidated = false;
    renderPanel();
    expect(screen.getByText(/did not pass the check when the signal was created/)).toBeTruthy();
  });

  it("says nothing when they passed, or when no check ran", () => {
    for (const value of [true, null]) {
      signalDetail.signal.criteriaValidated = value;
      renderPanel();
      expect(screen.queryByText(/did not pass the check/)).toBeNull();
      cleanup();
    }
  });
});

describe("SignalDetailPanel provenance", () => {
  it("says which Loop found the signal, linking to it", () => {
    signalDetail.signal.detectorName = null;
    signalDetail.signal.source = {
      kind: "loop",
      loopId: "loop-1",
      loopName: "Coding agents",
      firstLook: false,
    };
    renderPanel();
    const link = screen.getByRole("link", { name: "Found by loop Coding agents" });
    expect(link.getAttribute("href")).toBe("/projects/proj-1/loops/loop-1");
    // Styled as the run links beside it.
    expect(link.className).toContain("text-foreground");
    // A Loop a user created carries no "By TraceRoot" pill.
    expect(screen.queryByRole("button", { name: "By TraceRoot" })).toBeNull();
    // The runs that found it are read for that Loop.
    expect(useLoopRuns).toHaveBeenCalledWith(
      "proj-1",
      "loop-1",
      { signalId: "sig-1", limit: 3 },
      { enabled: true },
    );
  });

  it("marks a Loop TraceRoot set up with a pill that explains it", () => {
    signalDetail.signal.detectorName = null;
    signalDetail.signal.source = {
      kind: "loop",
      loopId: "loop-1",
      loopName: "First look",
      firstLook: true,
    };
    renderPanel();
    fireEvent.click(screen.getByRole("button", { name: "By TraceRoot" }));
    expect(screen.getByText(FIRST_LOOK_NOTICE)).toBeTruthy();
  });

  it("names the Loop without a link, and reads none of its runs, where loops are switched off", () => {
    layoutMocks.loopsEnabled = false;
    signalDetail.signal.detectorName = null;
    signalDetail.signal.source = {
      kind: "loop",
      loopId: "loop-1",
      loopName: "Coding agents",
      firstLook: false,
    };
    useLoopRuns.mockReturnValue({
      data: { data: [{ id: "run-12", seq: 12 }], meta: { page: 0, limit: 3, total: 1 } },
    } as never);
    renderPanel();
    expect(screen.getByText("Found by loop Coding agents")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Found by loop/ })).toBeNull();
    expect(screen.queryByText(/seen in/)).toBeNull();
    expect(useLoopRuns).toHaveBeenCalledWith(
      "proj-1",
      "loop-1",
      { signalId: "sig-1", limit: 3 },
      { enabled: false },
    );
    useLoopRuns.mockReturnValue({ data: undefined });
  });

  it("says nothing about a Loop for a detector's signal", () => {
    renderPanel();
    expect(screen.queryByText(/Found by loop/)).toBeNull();
    expect(useLoopRuns).not.toHaveBeenCalled();
    // No empty provenance row pads the summary: the criteria are its only line.
    const covers = screen.getByText("Covers X");
    expect(covers.nextElementSibling).toBeNull();
  });
});

describe("SignalDetailPanel AI host cleanup", () => {
  it("clears the AI panel state when the host unmounts, not just the slot", () => {
    const { unmount } = render(
      <SignalDetailPanel
        projectId="proj-1"
        signalId="sig-1"
        onClose={vi.fn()}
        onNavigate={vi.fn()}
        canNavigateUp={false}
        canNavigateDown={false}
        onOpenTrace={vi.fn()}
        range={{}}
        rangePicker={null}
        tracesHref="/projects/proj-1/traces"
        fullscreen={false}
        onToggleFullscreen={vi.fn()}
      />,
    );
    expect(layoutMocks.setAiPanelOpen).not.toHaveBeenCalled();

    unmount();

    expect(layoutMocks.release).toHaveBeenCalledTimes(1);
    expect(layoutMocks.setAiPanelOpen).toHaveBeenCalledWith(false);
    expect(layoutMocks.setAiContext).toHaveBeenCalledWith(null);
    expect(layoutMocks.setAiInitialSessionId).toHaveBeenCalledWith(undefined);
  });
});

describe("SignalDetailPanel affected traces", () => {
  it("opens a trace on Enter, not just on click", () => {
    const onOpenTrace = renderPanel();
    const row = screen.getByText("trace-1").closest("tr")!;

    fireEvent.keyDown(row, { key: "Enter" });

    expect(onOpenTrace).toHaveBeenCalledWith("trace-1");
  });
});

describe("SignalDetailPanel time window refresh", () => {
  it("marks the affected traces busy too while a new window loads", () => {
    signalQuery.isPlaceholderData = true;
    renderPanel();

    // The rows still belong to the previous window, so they fade with the chart.
    expect(screen.getByText("trace-1").closest('[aria-busy="true"]')).not.toBeNull();
    const headline = screen.getByText(
      (_, el) => el?.tagName === "P" && /affected$/.test(el.textContent ?? ""),
    );
    expect(headline.closest('[aria-busy="true"]')).not.toBeNull();
  });

  it("does not mark anything busy once the window has loaded", () => {
    renderPanel();

    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });
});

describe("SignalDetailPanel for a Loop's signal", () => {
  const loopSignal = () => {
    signalDetail.signal.detectorName = null;
    signalDetail.signal.source = {
      kind: "loop",
      loopId: "loop-1",
      loopName: "Coding agents",
      firstLook: false,
    };
    // A Loop's detector checks no traces, so the route sends no unaffected count.
    signalDetail.hitSeries = [
      { bucket: "2026-01-01", hits: 2, unaffected: null },
      { bucket: "2026-01-02", hits: 1, unaffected: null },
    ];
  };

  it("counts example traces, never a share of affected traces", () => {
    loopSignal();
    renderPanel();
    expect(screen.getByRole("heading", { name: "Examples over time" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Example traces" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Count over time" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Affected traces" })).toBeNull();
    const summary = screen.getByText(
      (_, el) => el?.tagName === "P" && /^3 example traces/.test(el.textContent ?? ""),
    );
    // The cap is the count's title, not a line of its own.
    expect(summary.textContent).not.toContain("A loop cites");
    expect(within(summary).getByText("3").getAttribute("title")).toBe(
      "A loop cites up to 20 example traces per finding.",
    );
    expect(screen.queryByText(/affected/)).toBeNull();
    expect(screen.queryByText(/%/)).toBeNull();
    expect(chart.rows).toEqual([
      ["2026-01-01", "Examples", 2],
      ["2026-01-02", "Examples", 1],
    ]);
  });

  it("says a deleted Loop found it, and still counts example traces", () => {
    loopSignal();
    signalDetail.signal.source = { kind: "deleted_loop" };
    renderPanel();
    expect(screen.getByText("Found by a deleted loop")).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Found by loop/ })).toBeNull();
    expect(useLoopRuns).not.toHaveBeenCalled();
    expect(screen.getByRole("heading", { name: "Example traces" })).toBeTruthy();
    expect(screen.queryByText(/affected/)).toBeNull();
    // A deleted Loop's signal keeps its analysis.
    expect(screen.getByRole("heading", { name: "Root Cause Analysis" })).toBeTruthy();
  });

  it("offers root cause analysis, as a detector's signal does", () => {
    loopSignal();
    renderPanel();
    expect(screen.getByRole("heading", { name: "Root Cause Analysis" })).toBeTruthy();
    expect(screen.getByText(/^run-rca:null/)).toBeTruthy();
  });

  it("keeps the affected share for a detector's signal", () => {
    signalDetail.hitSeries = [{ bucket: "2026-01-01", hits: 1, unaffected: 3 }];
    renderPanel();
    expect(screen.getByRole("heading", { name: "Count over time" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Affected traces" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Root Cause Analysis" })).toBeTruthy();
    expect(screen.getByText(/1 of 4 traces affected/)).toBeTruthy();
    expect(chart.rows).toEqual([
      ["2026-01-01", "Affected", 1],
      ["2026-01-01", "Unaffected", 3],
    ]);
  });
});

describe("SignalDetailPanel versions", () => {
  const SHA = "c58b0e4a1f2e3d4c5b6a79880f1e2d3c4b5a6978";
  const OLD = "a3f9c21e8b7d6054f1e2d3c4b5a69788f0e1d2c3";
  const reopenedBy = (gitRef: string | null) => {
    signalDetail.signal.status = "open";
    signalDetail.statusEvents = [{ reason: "new_hit", gitRef, createTime: "2026-01-02T00:00:00Z" }];
    signalDetail.lastReopen = { gitRef, reopenedAt: "2026-01-02T00:00:00Z" };
  };

  it("shows no Versions block when no trace reported a git ref", () => {
    signalDetail.versions = [
      { gitRef: null, hits: 4, firstSeenAt: "2026-01-01T00:00:00Z", lastSeenAt: null },
    ];
    renderPanel();
    expect(screen.queryByRole("region", { name: "Versions" })).toBeNull();
  });

  it("lists each version's hits, newest first, linking each to its traces", () => {
    signalDetail.versions = [
      {
        gitRef: SHA,
        hits: 2,
        firstSeenAt: "2026-01-02T00:00:00Z",
        lastSeenAt: "2026-01-02T01:00:00Z",
      },
      {
        gitRef: "v1.4.2",
        hits: 1200,
        firstSeenAt: "2026-01-01T00:00:00Z",
        lastSeenAt: "2026-01-01T09:00:00Z",
      },
      {
        gitRef: null,
        hits: 1,
        firstSeenAt: "2026-01-01T00:00:00Z",
        lastSeenAt: "2026-01-01T00:00:00Z",
      },
    ];
    renderPanel(vi.fn(), (ref) => `/traces?git_ref=${ref}`);

    const block = screen.getByRole("region", { name: "Versions" });
    const rows = within(block).getAllByRole("row").slice(1);
    expect(rows.map((r) => within(r).getAllByRole("cell")[0].textContent)).toEqual([
      "c58b0e4latest hit",
      "v1.4.2",
    ]);
    expect(within(rows[1]).getAllByRole("cell")[1].textContent).toBe((1200).toLocaleString());
    // A full SHA shows short, links to its traces and keeps the full ref in its title.
    const link = within(rows[0]).getByRole("link", { name: "c58b0e4" });
    expect(link.getAttribute("href")).toBe(`/traces?git_ref=${SHA}`);
    expect(link.getAttribute("title")).toContain(SHA);
    expect(block.textContent).toContain("1 hit came from traces that reported no git ref.");
  });

  it("does not link versions when the page gives no link for them", () => {
    signalDetail.versions = [{ gitRef: "v2.0.0", hits: 1, firstSeenAt: null, lastSeenAt: null }];
    renderPanel();
    const block = screen.getByRole("region", { name: "Versions" });
    expect(within(block).queryByRole("link")).toBeNull();
    expect(block.textContent).toContain("v2.0.0");
  });

  it("names the build behind the reopen in Status and marks it in Versions", () => {
    signalDetail.versions = [
      {
        gitRef: OLD,
        hits: 7,
        firstSeenAt: "2026-01-01T00:00:00Z",
        lastSeenAt: "2026-01-02T03:00:00Z",
      },
      {
        gitRef: SHA,
        hits: 1,
        firstSeenAt: "2026-01-02T00:00:00Z",
        lastSeenAt: "2026-01-02T00:00:00Z",
      },
    ];
    reopenedBy(SHA);
    renderPanel(vi.fn(), (ref) => `/traces?git_ref=${ref}`);

    const status = screen.getByRole("region", { name: "Status" });
    expect(status.textContent).toMatch(/Reopened .* by a finding from c58b0e4\./);
    const link = within(status).getByRole("link", { name: "c58b0e4" });
    expect(link.getAttribute("href")).toBe(`/traces?git_ref=${SHA}`);
    // A later hit from another build is the latest hit, but the reopen stays with SHA.
    const rows = within(screen.getByRole("region", { name: "Versions" })).getAllByRole("row");
    expect(rows.slice(1).map((r) => within(r).getAllByRole("cell")[0].textContent)).toEqual([
      "a3f9c21latest hit",
      "c58b0e4reopened the signal",
    ]);
  });

  it("says so when the reopening trace reported no git ref", () => {
    reopenedBy(null);
    renderPanel();
    expect(screen.getByRole("region", { name: "Status" }).textContent).toMatch(
      /Reopened .* by a new finding; its trace reported no git ref\./,
    );
  });

  it("names no build once the signal is resolved again or was reopened by a person", () => {
    reopenedBy(SHA);
    signalDetail.signal.status = "resolved";
    renderPanel();
    expect(screen.getByRole("region", { name: "Status" }).textContent).not.toContain("Reopened");
    cleanup();

    reopenedBy(SHA);
    signalDetail.statusEvents = [
      { reason: null, gitRef: null, createTime: "2026-01-03T00:00:00Z" },
    ];
    renderPanel();
    expect(screen.getByRole("region", { name: "Status" }).textContent).not.toContain("Reopened");
  });
});
