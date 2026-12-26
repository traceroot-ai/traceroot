// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { render, cleanup } from "@testing-library/react";

const trace = {
  trace_id: "f".repeat(32),
  name: "rca: Failure detector",
  source: "agent",
  trace_start_time: "2026-01-01T00:00:00Z",
  metadata: JSON.stringify({
    kind: "rca",
    finding_id: "3817f98c-1876-6de9-30a2-66452c8e1e9f",
    attempt: 1,
  }),
  spans: [
    {
      span_id: "s1",
      parent_span_id: null,
      name: "rca: Failure detector",
      span_kind: "AGENT",
      status: "OK",
      span_start_time: "2026-01-01T00:00:00Z",
      span_end_time: "2026-01-01T00:00:01Z",
    },
  ],
};

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: trace, isLoading: false, error: null }),
}));
vi.mock("@/lib/api", () => ({ getTrace: vi.fn() }));
vi.mock("../../hooks/use-trace-stream", () => ({ useTraceStream: vi.fn() }));
vi.mock("@/features/detectors/hooks/use-findings", () => ({
  useTraceFindings: () => ({ data: { findings: [] } }),
  useRca: () => ({ data: { rca: null } }),
}));
const layoutMocks = vi.hoisted(() => ({ registerAiHost: vi.fn(() => () => {}) }));
vi.mock("@/components/layout/layout-context", () => ({
  useLayout: () => ({
    // Deliberately true: the state a real host page is in while the sheet is open.
    aiPanelOpen: true,
    setAiPanelOpen: vi.fn(),
    setAiContext: vi.fn(),
    setAiInitialSessionId: vi.fn(),
    registerAiHost: layoutMocks.registerAiHost,
    sidebarCollapsed: false,
  }),
}));
vi.mock("../SpanTreeView", () => ({ SpanTreeView: () => null }));
vi.mock("../SpanInfoPanel", () => ({ SpanInfoPanel: () => <div data-testid="span-info" /> }));
vi.mock("../SpanTimelineView", () => ({ SpanTimelineView: () => <div data-testid="timeline" /> }));
vi.mock("../TraceDetectorsTab", () => ({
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

import { TraceViewerPanel } from "../TraceViewerPanel";

it("renders an agent trace with the plain trace header — no badge, no finding label", async () => {
  const { findAllByText, queryByText } = render(
    <TraceViewerPanel
      projectId="p1"
      traceId={"f".repeat(32)}
      onClose={() => {}}
      onNavigate={() => {}}
      canNavigateUp={false}
      canNavigateDown={false}
      source="agent"
    />,
  );
  expect((await findAllByText("Trace")).length).toBeGreaterThan(0);
  expect(queryByText("Agent")).toBeNull();
  expect(queryByText(/Analysis for finding/)).toBeNull();
});

it("embedded: never claims the AI slot, never mounts a nested assistant, hides the AI button", async () => {
  cleanup();
  layoutMocks.registerAiHost.mockClear();
  const { findAllByText, queryByTestId, queryByTitle } = render(
    <TraceViewerPanel
      projectId="p1"
      traceId={"f".repeat(32)}
      onClose={() => {}}
      onNavigate={() => {}}
      canNavigateUp={false}
      canNavigateDown={false}
      source="agent"
      embedded
    />,
  );
  await findAllByText("Trace");
  expect(layoutMocks.registerAiHost).not.toHaveBeenCalled();
  expect(queryByTestId("ai-panel")).toBeNull();
  expect(queryByTitle("AI Assistant")).toBeNull();
});

// Recorded before the viewer took its optional diff and host-framing props. With none of
// them set, an agent trace's panel, header first, must stay byte for byte as committed,
// both as the overlay and embedded in the assistant's sheet. Never re-generate these
// snapshots (`-u`): a diff here means one of those props leaked into the plain path.
it("matches the committed snapshot of an agent trace", async () => {
  cleanup();
  const { container, findAllByText } = render(
    <TraceViewerPanel
      projectId="p1"
      traceId={"f".repeat(32)}
      onClose={() => {}}
      onNavigate={() => {}}
      canNavigateUp={false}
      canNavigateDown
      source="agent"
    />,
  );
  await findAllByText("Trace");
  expect(container.innerHTML).toMatchSnapshot();
});

it("matches the committed snapshot of an agent trace embedded in the assistant's sheet", async () => {
  cleanup();
  const { container, findAllByText } = render(
    <TraceViewerPanel
      projectId="p1"
      traceId={"f".repeat(32)}
      onClose={() => {}}
      onNavigate={() => {}}
      canNavigateUp={false}
      canNavigateDown={false}
      source="agent"
      embedded
      initialSpanId="s1"
    />,
  );
  await findAllByText("Trace");
  expect(container.innerHTML).toMatchSnapshot();
});
