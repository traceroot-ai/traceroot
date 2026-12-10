// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const getTracesMock = vi.fn();
vi.mock("@/lib/api/traces", () => ({
  getTraces: (...args: unknown[]) => getTracesMock(...args),
}));

import { DetectorBackfillDialog } from "./detector-backfill-dialog";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

function renderWithClient(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
}

function traces(ids: string[]) {
  return {
    data: ids.map((trace_id) => ({ trace_id })),
    meta: { page: 0, limit: 200, total: ids.length },
  };
}

beforeEach(() => {
  getTracesMock.mockReset();
  fetchMock.mockReset();
});

afterEach(cleanup);

describe("DetectorBackfillDialog", () => {
  it("queues the ids from the current range", async () => {
    getTracesMock.mockResolvedValue(traces(["t1", "t2"]));
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ queued: 2 }) });

    renderWithClient(
      <DetectorBackfillDialog
        projectId="proj-1"
        detectorId="det-1"
        startAfter="2026-05-01T00:00:00Z"
        endBefore="2026-05-02T00:00:00Z"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Run on existing traces" }));
    fireEvent.click(screen.getByRole("button", { name: "Queue runs" }));

    await waitFor(() => {
      expect(screen.getByText(/Queued 2 of 2 traces/)).toBeTruthy();
    });

    expect(getTracesMock).toHaveBeenCalledWith("proj-1", "", {
      limit: 200,
      start_after: "2026-05-01T00:00:00Z",
      end_before: "2026-05-02T00:00:00Z",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/projects/proj-1/detectors/det-1/backfill",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: expect.stringContaining('"traceIds":["t1","t2"]'),
      }),
    );
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.traceIds).toEqual(["t1", "t2"]);
    expect(typeof body.batchId).toBe("string");
    expect(body.batchId.length).toBeGreaterThan(0);
  });

  it("says so when the range is empty", async () => {
    getTracesMock.mockResolvedValue(traces([]));

    renderWithClient(<DetectorBackfillDialog projectId="proj-1" detectorId="det-1" />);

    fireEvent.click(screen.getByRole("button", { name: "Run on existing traces" }));
    fireEvent.click(screen.getByRole("button", { name: "Queue runs" }));

    await waitFor(() => {
      expect(screen.getByText("No traces in this range.")).toBeTruthy();
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows a stale-detector message when the route 404s", async () => {
    getTracesMock.mockResolvedValue(traces(["t1"]));
    fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });

    renderWithClient(<DetectorBackfillDialog projectId="proj-1" detectorId="det-1" />);

    fireEvent.click(screen.getByRole("button", { name: "Run on existing traces" }));
    fireEvent.click(screen.getByRole("button", { name: "Queue runs" }));

    await waitFor(() => {
      expect(screen.getByText(/no longer available/)).toBeTruthy();
    });
  });
});
