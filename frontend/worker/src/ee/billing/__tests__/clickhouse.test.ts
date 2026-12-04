import { afterEach, describe, expect, it, vi } from "vitest";
import { getUsageLogCounts, getWorkspaceUsageDetails } from "../clickhouse.js";

// getWorkspaceUsageDetails talks to the internal REST API over fetch; stub the
// transport to pin the request contract (path, query, auth header) and the
// response mapping.
function stubFetch(payload: unknown) {
  const fetchMock = vi.fn(async () => ({
    ok: true,
    json: async () => payload,
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const WINDOW = { start: new Date("2026-01-01T00:00:00Z"), end: new Date("2026-02-01T00:00:00Z") };

describe("getWorkspaceUsageDetails", () => {
  it("returns zeros with an all-zero breakdown for a workspace with no projects, without calling the API", async () => {
    const fetchMock = stubFetch({});

    const usage = await getWorkspaceUsageDetails({ projectIds: [], ...WINDOW });

    expect(usage).toEqual({
      traces: 0,
      spans: 0,
      detectorRuns: 0,
      bySource: {
        user: { traces: 0, spans: 0 },
        detector: { traces: 0, spans: 0 },
        agent: { traces: 0, spans: 0 },
      },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("requests /usage/details with the project ids, ISO window and internal secret, and maps the response", async () => {
    const bySource = {
      user: { traces: 10, spans: 100 },
      detector: { traces: 2, spans: 20 },
      agent: { traces: 0, spans: 0 },
    };
    const fetchMock = stubFetch({ traces: 12, spans: 120, detector_runs: 4, by_source: bySource });

    const usage = await getWorkspaceUsageDetails({ projectIds: ["p1", "p2"], ...WINDOW });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/v1/internal/usage/details");
    expect(parsed.searchParams.get("project_ids")).toBe("p1,p2");
    expect(parsed.searchParams.get("start")).toBe("2026-01-01T00:00:00.000Z");
    expect(parsed.searchParams.get("end")).toBe("2026-02-01T00:00:00.000Z");
    expect(init.headers).toMatchObject({ "X-Internal-Secret": expect.any(String) });

    expect(usage).toEqual({ traces: 12, spans: 120, detectorRuns: 4, bySource });
  });

  it("defaults detector_runs to 0 when the backend omits it", async () => {
    stubFetch({ traces: 1, spans: 2 });

    const usage = await getWorkspaceUsageDetails({ projectIds: ["p1"], ...WINDOW });

    expect(usage.detectorRuns).toBe(0);
  });

  it("aborts the request after timeoutMs when given one, and never otherwise", async () => {
    const fetchMock = stubFetch({ traces: 0, spans: 0, by_source: {} });

    await getWorkspaceUsageDetails({ projectIds: ["p1"], ...WINDOW });
    await getWorkspaceUsageDetails({ projectIds: ["p1"], ...WINDOW, timeoutMs: 1000 });

    const signals = (fetchMock.mock.calls as unknown as [string, RequestInit][]).map(
      ([, init]) => init.signal,
    );
    expect(signals[0]).toBeUndefined();
    expect(signals[1]).toBeInstanceOf(AbortSignal);
  });
});

describe("getUsageLogCounts", () => {
  const HOUR = {
    start: new Date("2026-12-03T10:00:00Z"),
    end: new Date("2026-12-03T11:00:00Z"),
  };

  it("requests /usage/log for the window, without repeats unless asked, and maps the counts", async () => {
    const fetchMock = stubFetch({
      counts: [{ project_id: "p1", source: "user", traces: 2, spans: 5 }],
      repeats: null,
    });

    const result = await getUsageLogCounts({ ...HOUR, timeoutMs: 1000 });

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe("/api/v1/internal/usage/log");
    expect(parsed.searchParams.get("start")).toBe("2026-12-03T10:00:00.000Z");
    expect(parsed.searchParams.get("end")).toBe("2026-12-03T11:00:00.000Z");
    expect(parsed.searchParams.has("repeats")).toBe(false);
    expect(init.headers).toMatchObject({ "X-Internal-Secret": expect.any(String) });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(result).toEqual({
      counts: [{ projectId: "p1", source: "user", traces: 2, spans: 5 }],
      repeats: null,
    });
  });

  it("asks for repeats with repeats=true and maps them", async () => {
    const fetchMock = stubFetch({
      counts: [],
      repeats: [{ project_id: "p1", traces: 1, spans: 3 }],
    });

    const result = await getUsageLogCounts({ ...HOUR, repeats: true });

    const [url] = fetchMock.mock.calls[0] as unknown as [string];
    expect(new URL(url).searchParams.get("repeats")).toBe("true");
    expect(result.repeats).toEqual([{ projectId: "p1", traces: 1, spans: 3 }]);
  });

  it("throws on an error status, so the ledger never mistakes a failure for no usage", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 404, text: async () => "Not Found" })),
    );

    await expect(getUsageLogCounts(HOUR)).rejects.toThrow("Backend API error: 404");
  });
});
