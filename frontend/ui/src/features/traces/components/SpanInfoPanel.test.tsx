// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, cleanup, screen, within } from "@testing-library/react";
import React from "react";
import { SpanStatus } from "@traceroot/core";
import { SpanInfoPanel } from "./SpanInfoPanel";
import type { TraceDetail } from "@/types/api";
import type { TraceSelection } from "../types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
}));

vi.mock("../hooks", () => ({
  useSpanIO: () => ({ data: null, isLoading: false }),
}));

vi.mock("@/components/ui/copy-button", () => ({
  CopyButton: () => <button data-testid="copy-button" />,
}));

vi.mock("@/components/ui/expandable-section", () => ({
  ExpandableSection: ({ children, title }: { children: React.ReactNode; title: string }) => (
    <div data-testid={`expandable-${title.toLowerCase()}`}>{children}</div>
  ),
}));

vi.mock("./ContentRenderer", () => ({
  ContentRenderer: ({ content }: { content: string | null }) => (
    <div data-testid="content-renderer">{content}</div>
  ),
}));

vi.mock("./SpanKindIcon", () => ({
  SpanKindIcon: () => <div data-testid="span-kind-icon" />,
}));

afterEach(() => {
  cleanup();
});

describe("SpanInfoPanel - Error box source location badges", () => {
  const mockTrace: TraceDetail = {
    trace_id: "trace-123",
    project_id: "proj-123",
    name: "test-trace",
    trace_start_time: "2026-07-12T12:00:00Z",
    user_id: null,
    session_id: null,
    git_ref: "a1b2c3d4e5f6g7h8i9j0",
    git_repo: "github.com/org-name/a-very-long-monorepo-name-example",
    environment: "production",
    release: null,
    input: null,
    output: null,
    metadata: null,
    spans: [],
  };

  const mockSelection: TraceSelection = {
    type: "span",
    span: {
      span_id: "span-456",
      trace_id: "trace-123",
      parent_span_id: null,
      name: "test-span",
      span_kind: "LLM",
      span_start_time: "2026-07-12T12:00:00Z",
      span_end_time: "2026-07-12T12:00:01Z",
      status: SpanStatus.ERROR,
      status_message: "Traceback (most recent call last): ...",
      error_type: "TimeoutError",
      model_name: "gpt-4o",
      cost: 0.005,
      input_tokens: 150,
      output_tokens: 250,
      total_tokens: 400,
      git_source_file:
        "/opt/homebrew/Cellar/python@3.14/3.14.6/Frameworks/Python.framework/Versions/3.14/lib/python3.14/asyncio/events.py",
      git_source_line: 123,
      git_source_function: "run",
    },
  };

  it("renders Error box with git_repo, git_source_file, and git_ref badges", () => {
    render(<SpanInfoPanel projectId="proj-123" trace={mockTrace} selection={mockSelection} />);

    // 1. Verify git_repo badge wrapping styles
    const repoSpan = screen.getByText("github.com/org-name/a-very-long-monorepo-name-example");
    expect(repoSpan).toBeTruthy();
    expect(repoSpan.className).toContain("min-w-0");
    expect(repoSpan.className).toContain("break-all");

    const repoParentDiv = repoSpan.parentElement;
    expect(repoParentDiv).toBeTruthy();
    expect(repoParentDiv?.className).toContain("inline-flex");
    expect(repoParentDiv?.className).toContain("min-w-0");

    const repoIcon = repoParentDiv?.querySelector("svg");
    expect(repoIcon).toBeTruthy();
    expect(repoIcon?.getAttribute("class")).toContain("shrink-0");

    // 2. Verify git_source_file badge wrapping styles
    const expectedFilePath =
      "/opt/homebrew/Cellar/python@3.14/3.14.6/Frameworks/Python.framework/Versions/3.14/lib/python3.14/asyncio/events.py:123";
    const fileSpan = screen.getByText((content, element) => {
      const text = element?.textContent || "";
      return (
        text.replace(/\s+/g, "") === expectedFilePath.replace(/\s+/g, "") &&
        element?.tagName.toLowerCase() === "span"
      );
    });
    expect(fileSpan).toBeTruthy();
    expect(fileSpan.className).toContain("min-w-0");
    expect(fileSpan.className).toContain("break-all");

    const fileParentDiv = fileSpan.parentElement;
    expect(fileParentDiv).toBeTruthy();
    expect(fileParentDiv?.className).toContain("inline-flex");
    expect(fileParentDiv?.className).toContain("min-w-0");

    const fileIcon = fileParentDiv?.querySelector("svg");
    expect(fileIcon).toBeTruthy();
    expect(fileIcon?.getAttribute("class")).toContain("shrink-0");

    // 3. Verify git_ref badge is NOT affected (no min-w-0, no break-all on span or parent)
    const refSpan = screen.getByText("a1b2c3d");
    expect(refSpan).toBeTruthy();
    expect(refSpan.className).not.toContain("min-w-0");
    expect(refSpan.className).not.toContain("break-all");

    const refParentDiv = refSpan.parentElement;
    expect(refParentDiv).toBeTruthy();
    expect(refParentDiv?.className).toContain("inline-flex");
    expect(refParentDiv?.className).not.toContain("min-w-0");

    const refIcon = refParentDiv?.querySelector("svg");
    expect(refIcon).toBeTruthy();
    expect(refIcon?.getAttribute("class")).toContain("shrink-0");

    // 4. Verify the sibling error message text is rendered
    const errorMessage = screen.getByText("Traceback (most recent call last): ...");
    expect(errorMessage).toBeTruthy();
    expect(errorMessage.className).toContain("whitespace-pre-wrap");
    expect(errorMessage.className).toContain("break-all");
  });

  it("shows the exception origin, not the call site, when the span carries one (#3909)", () => {
    const originSelection: TraceSelection = {
      type: "span",
      span: {
        ...mockSelection.span,
        // Call site recorded by @observe: handler() invoked fail_step here.
        git_source_file: "repro.py",
        git_source_line: 12,
        git_source_function: "handler",
        // Raise site extracted from the exception stacktrace at ingest.
        exception_source_file: "repro.py",
        exception_source_line: 7,
        exception_source_function: "fail_step",
      },
    };
    render(<SpanInfoPanel projectId="proj-123" trace={mockTrace} selection={originSelection} />);

    expect(screen.getByText("Raised at:")).toBeTruthy();
    // The file and :line render in nested spans, so match on joined text
    // the way the git_source_file badge test above does.
    const originBadge = screen.getByText((content, element) => {
      const text = element?.textContent || "";
      return text.replace(/\s+/g, "") === "repro.py:7" && element?.tagName.toLowerCase() === "span";
    });
    expect(originBadge).toBeTruthy();
    // The call site must not be presented as the failure location.
    expect(screen.queryByText("Called from:")).toBeNull();
    expect(document.body.textContent).not.toContain("repro.py:12");
  });

  it("labels the git source as the call site when no exception origin was stored", () => {
    render(<SpanInfoPanel projectId="proj-123" trace={mockTrace} selection={mockSelection} />);

    expect(screen.getByText("Called from:")).toBeTruthy();
    expect(screen.queryByText("Raised at:")).toBeNull();
  });

  it("renders the error_type chip first in the badge row", () => {
    render(<SpanInfoPanel projectId="proj-123" trace={mockTrace} selection={mockSelection} />);

    const typeSpan = screen.getByText("TimeoutError");
    expect(typeSpan.className).toContain("font-mono");
    const chip = typeSpan.parentElement;
    expect(chip?.className).toContain("inline-flex");
    expect(chip?.querySelector("svg")).toBeTruthy();
    // First chip in the row, ahead of the git badges.
    expect(chip?.parentElement?.firstElementChild).toBe(chip);
  });

  it("renders the Error box and chip for an ERROR span with no status message", () => {
    const selection: TraceSelection = {
      type: "span",
      span: { ...mockSelection.span, status_message: null },
    };
    render(<SpanInfoPanel projectId="proj-123" trace={mockTrace} selection={selection} />);

    expect(screen.getByText("Error")).toBeTruthy();
    expect(screen.getByText("TimeoutError")).toBeTruthy();
    expect(screen.queryByText("Traceback (most recent call last): ...")).toBeNull();
  });

  it("renders no Error box for an OK span", () => {
    const selection: TraceSelection = {
      type: "span",
      span: { ...mockSelection.span, status: SpanStatus.OK, status_message: null, error_type: "" },
    };
    render(<SpanInfoPanel projectId="proj-123" trace={mockTrace} selection={selection} />);

    expect(screen.queryByText("Error")).toBeNull();
    expect(screen.queryByText("TimeoutError")).toBeNull();
  });

  it("renders the model_name pill with its icon", () => {
    render(<SpanInfoPanel projectId="proj-123" trace={mockTrace} selection={mockSelection} />);

    const modelPill = screen.getByText("gpt-4o");
    expect(modelPill).toBeTruthy();

    const modelIcon = modelPill.querySelector("svg");
    expect(modelIcon).toBeTruthy();
  });

  it("renders Trace header with git_repo and git_ref badges with correct wrapping styles", () => {
    const mockTraceSelection: TraceSelection = {
      type: "trace",
    };

    render(<SpanInfoPanel projectId="proj-123" trace={mockTrace} selection={mockTraceSelection} />);

    // Verify header git_repo badge wrapping styles
    const repoSpan = screen.getByText("github.com/org-name/a-very-long-monorepo-name-example");
    expect(repoSpan).toBeTruthy();
    expect(repoSpan.className).toContain("min-w-0");
    expect(repoSpan.className).toContain("break-all");

    const repoParentLink = repoSpan.parentElement;
    expect(repoParentLink).toBeTruthy();
    expect(repoParentLink?.tagName.toLowerCase()).toBe("a");
    expect(repoParentLink?.className).toContain("inline-flex");
    expect(repoParentLink?.className).toContain("min-w-0");

    const headerRepoIcon = repoParentLink?.querySelector("svg");
    expect(headerRepoIcon).toBeTruthy();
    expect(headerRepoIcon?.getAttribute("class")).toContain("shrink-0");

    const headerRepoLabel = screen.getByText("Repo:");
    expect(headerRepoLabel).toBeTruthy();
    expect(headerRepoLabel.className).toContain("shrink-0");

    // Verify header git_ref badge is NOT affected (no min-w-0, no break-all on span or parent)
    const refSpan = screen.getByText("a1b2c3d");
    expect(refSpan).toBeTruthy();
    expect(refSpan.className).not.toContain("min-w-0");
    expect(refSpan.className).not.toContain("break-all");

    const refParentLink = refSpan.parentElement;
    expect(refParentLink).toBeTruthy();
    expect(refParentLink?.tagName.toLowerCase()).toBe("a");
    expect(refParentLink?.className).toContain("inline-flex");
    expect(refParentLink?.className).not.toContain("min-w-0");

    const headerRefIcon = refParentLink?.querySelector("svg");
    expect(headerRefIcon).toBeTruthy();
    expect(headerRefIcon?.getAttribute("class")).toContain("shrink-0");

    const headerRefLabel = screen.getByText("Ref:");
    expect(headerRefLabel).toBeTruthy();
    expect(headerRefLabel.className).toContain("shrink-0");
  });

  it("renders User and Session link badges when the trace has both ids", () => {
    const traceWithIds: TraceDetail = { ...mockTrace, user_id: "user-42", session_id: "session-7" };
    const mockTraceSelection: TraceSelection = { type: "trace" };

    render(
      <SpanInfoPanel projectId="proj-123" trace={traceWithIds} selection={mockTraceSelection} />,
    );

    expect(screen.getByText("User:")).toBeTruthy();
    expect(screen.getByText("user-42")).toBeTruthy();
    expect(screen.getByText("Session:")).toBeTruthy();
    expect(screen.getByText("session-7")).toBeTruthy();
  });

  const withMetadata = (metadata: Record<string, unknown>): TraceSelection => ({
    type: "span",
    span: { ...mockSelection.span, metadata: JSON.stringify(metadata) },
  });

  it("renders the redacted chip and hides the marker from the Metadata panel", () => {
    render(
      <SpanInfoPanel
        projectId="proj-123"
        trace={mockTrace}
        selection={withMetadata({ "traceroot.redacted": true, feature: "chat" })}
      />,
    );

    expect(screen.getByText("Redacted by your app")).toBeTruthy();
    const metadataPanel = within(screen.getByTestId("expandable-metadata")).getByTestId(
      "content-renderer",
    );
    expect(metadataPanel.textContent).toBe(JSON.stringify({ feature: "chat" }));
  });

  it.each([
    ["missing", {}],
    ["the string 'true'", { "traceroot.redacted": "true" }],
    ["false", { "traceroot.redacted": false }],
  ])("renders no redacted chip when the marker is %s", (_, metadata) => {
    render(
      <SpanInfoPanel projectId="proj-123" trace={mockTrace} selection={withMetadata(metadata)} />,
    );

    expect(screen.queryByText("Redacted by your app")).toBeNull();
  });
});
