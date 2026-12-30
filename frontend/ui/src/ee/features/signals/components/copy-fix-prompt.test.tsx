// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SignalDetail } from "../hooks";
import { COPY_FIX_PROMPT_LABEL } from "../fix-prompt";
import { CopyFixPrompt } from "./copy-fix-prompt";

function makeDetail(withRca = true): SignalDetail {
  return {
    merged: false,
    grouping: true,
    signal: {
      id: "sig_1",
      detectorId: "det_1",
      detectorName: "Timeout Detector",
      source: { kind: "detector" },
      title: "Repeated tool timeouts",
      status: "open",
      hitCount: 5,
      firstSeenAt: "2026-12-20T00:00:00Z",
      lastSeenAt: "2026-12-29T00:00:00Z",
      createTime: "2026-12-20T00:00:00Z",
      criteriaCovers: "Tool calls timing out",
      criteriaExcludes: "",
      criteriaValidated: true,
      reopenSeq: 0,
      rca: { currentState: withRca ? "completed" : null, canonicalFindingId: null },
      canonicalRca: withRca
        ? {
            findingId: "find_1",
            reopenSeq: 0,
            traceId: "tr_1",
            sessionId: null,
            result: "Retry transient 504 errors with backoff.",
          }
        : null,
      rcaHistory: [],
    },
    hits: [],
    window: { from: "2026-12-22T00:00:00Z", to: "2026-12-29T00:00:00Z", granularity: "day" },
    hitSeries: [],
    statusEvents: [],
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CopyFixPrompt", () => {
  it("renders nothing when no RCA result exists", () => {
    const { container } = render(<CopyFixPrompt detail={makeDetail(false)} projectId="proj_1" />);
    expect(container.firstChild).toBeNull();
  });

  it("toggles preview and copies the exact prompt text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    render(<CopyFixPrompt detail={makeDetail(true)} projectId="proj_1" />);

    fireEvent.click(screen.getByRole("button", { name: "Preview prompt" }));
    const preview = screen.getByLabelText("Fix prompt preview");
    expect(preview.textContent).toContain("Retry transient 504 errors with backoff.");

    fireEvent.click(screen.getByRole("button", { name: COPY_FIX_PROMPT_LABEL }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(preview.textContent));
    expect(await screen.findByRole("button", { name: "Copied" })).toBeDefined();
  });

  it("reveals the preview and explains manual copy when clipboard access is denied", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("Permission denied"));
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    render(<CopyFixPrompt detail={makeDetail(true)} projectId="proj_1" />);
    fireEvent.click(screen.getByRole("button", { name: COPY_FIX_PROMPT_LABEL }));

    expect(await screen.findByRole("alert")).toBeDefined();
    expect(screen.getByLabelText("Fix prompt preview").textContent).toContain(
      "Retry transient 504 errors with backoff.",
    );
  });
});
