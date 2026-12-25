// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, within } from "@testing-library/react";

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: {
      trace_id: "t1",
      project_id: "p1",
      name: "Example",
      source: "user",
      trace_start_time: "2026-01-01T00:00:00Z",
      spans: [],
    },
    isLoading: false,
    error: null,
  }),
}));
vi.mock("@/lib/api", () => ({ getTrace: vi.fn() }));
vi.mock("../hooks/use-trace-stream", () => ({ useTraceStream: vi.fn() }));
vi.mock("@/features/detectors/hooks/use-findings", () => ({
  useTraceFindings: () => ({ data: { findings: [] } }),
  useRca: () => ({ data: { rca: null } }),
}));
vi.mock("@/components/layout/layout-context", () => ({
  useLayout: () => ({
    aiPanelOpen: false,
    setAiPanelOpen: vi.fn(),
    setAiContext: vi.fn(),
    setAiInitialSessionId: vi.fn(),
    registerAiHost: () => () => {},
    sidebarCollapsed: false,
  }),
}));
vi.mock("./SpanTreeView", () => ({ SpanTreeView: () => null }));
vi.mock("./SpanInfoPanel", () => ({ SpanInfoPanel: () => null }));
vi.mock("./SpanTimelineView", () => ({ SpanTimelineView: () => null }));
vi.mock("./TraceDetectorsTab", () => ({ TraceDetectorsTab: () => null }));
vi.mock("@/features/ai-assistant/components/ai-assistant-panel", () => ({
  AiAssistantPanel: () => null,
}));
vi.mock("@/components/RetentionGateBanner", () => ({ RetentionGateBanner: () => null }));
vi.mock("@/components/ui/resizable", () => ({
  ResizablePanelGroup: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizablePanel: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  ResizableHandle: () => null,
}));

import { TraceViewerPanel } from "./TraceViewerPanel";

afterEach(cleanup);
it("renders the real share trigger inside the user trace panel", () => {
  const { container } = render(
    <TraceViewerPanel
      projectId="p1"
      traceId="t1"
      source="user"
      onClose={vi.fn()}
      onNavigate={vi.fn()}
      canNavigateUp={false}
      canNavigateDown={false}
    />,
  );
  expect(within(container).getByRole("button", { name: "Share" })).toBeTruthy();
});
