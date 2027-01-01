import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { firstLookStats, loopWindowStart, windowHasTraces } from "../window-traces.js";

const NOW = new Date("2026-11-24T12:00:00.000Z");
const fetchMock = vi.fn();

describe("loopWindowStart", () => {
  it("starts the window lookbackHours before now", () => {
    expect(loopWindowStart(24, NOW).toISOString()).toBe("2026-11-23T12:00:00.000Z");
  });

  it("spans the shortest and longest lookback a Loop can be saved with", () => {
    expect(loopWindowStart(1, NOW).toISOString()).toBe("2026-11-24T11:00:00.000Z");
    expect(loopWindowStart(168, NOW).toISOString()).toBe("2026-11-17T12:00:00.000Z");
  });
});

describe("windowHasTraces", () => {
  beforeEach(() => {
    vi.stubEnv("INTERNAL_API_SECRET", "unit-test-secret");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("asks the trace list the agent reads for one trace since the window's start", async () => {
    fetchMock.mockResolvedValue(Response.json({ data: [{ trace_id: "t1" }], meta: { total: 1 } }));
    expect(await windowHasTraces("p/1", 6, NOW)).toBe(true);

    const [target, init] = fetchMock.mock.calls[0]!;
    const url = new URL(target);
    expect(url.pathname).toBe("/api/v1/projects/p%2F1/traces");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: "1",
      start_after: "2026-11-24T06:00:00.000Z",
    });
    // No source or evaluation param: the route's defaults are the agent's
    // (customer traffic only, offline evaluations left out).
    expect(init.headers).toEqual({ "X-Internal-Secret": "unit-test-secret" });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends an empty secret when INTERNAL_API_SECRET is unset", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", undefined);
    fetchMock.mockResolvedValue(Response.json({ data: [] }));
    await windowHasTraces("p1", 24, NOW);
    expect(fetchMock.mock.calls[0]![1].headers).toEqual({ "X-Internal-Secret": "" });
  });

  it("says no for an empty window", async () => {
    fetchMock.mockResolvedValue(Response.json({ data: [], meta: { total: 0 } }));
    expect(await windowHasTraces("p1", 24, NOW)).toBe(false);
  });

  it("throws on a non-2xx answer or one without data", async () => {
    fetchMock.mockResolvedValueOnce(new Response("boom", { status: 503 }));
    await expect(windowHasTraces("p1", 24, NOW)).rejects.toThrow("HTTP 503");
    fetchMock.mockResolvedValueOnce(Response.json({ detail: "x" }));
    await expect(windowHasTraces("p1", 24, NOW)).rejects.toThrow("without data");
  });
});

describe("firstLookStats", () => {
  beforeEach(() => {
    vi.stubEnv("INTERNAL_API_SECRET", "unit-test-secret");
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reads the trace list's totals: all traces, and those with a model or tool span", async () => {
    fetchMock.mockImplementation(async (target: string) =>
      Response.json({
        data: [],
        meta: { total: new URL(target).searchParams.has("filters") ? 29 : 42 },
      }),
    );
    const start = new Date("2026-11-01T00:00:00.000Z");
    expect(await firstLookStats("p/1", start)).toEqual({ traces: 42, modelOrToolTraces: 29 });

    const urls = fetchMock.mock.calls.map(([target]) => new URL(target));
    for (const url of urls) {
      expect(url.pathname).toBe("/api/v1/projects/p%2F1/traces");
      expect(url.searchParams.get("limit")).toBe("1");
      expect(url.searchParams.get("start_after")).toBe(start.toISOString());
    }
    expect(urls.map((u) => u.searchParams.get("filters"))).toEqual([
      null,
      JSON.stringify([{ field: "span_kind", op: "in", value: ["LLM", "DECISION", "TOOL"] }]),
    ]);
    expect(fetchMock.mock.calls[0]![1].headers).toEqual({
      "X-Internal-Secret": "unit-test-secret",
    });
  });

  it("throws on a non-2xx answer or one without a total, and stops when aborted", async () => {
    fetchMock.mockImplementation(async () => new Response("boom", { status: 503 }));
    await expect(firstLookStats("p1", NOW)).rejects.toThrow("HTTP 503");
    fetchMock.mockImplementation(async () => Response.json({ data: [] }));
    await expect(firstLookStats("p1", NOW)).rejects.toThrow("without a total");

    const shutdown = new AbortController();
    shutdown.abort();
    fetchMock.mockImplementation(async (_target: string, init: RequestInit) => {
      init.signal?.throwIfAborted();
      return Response.json({ data: [], meta: { total: 1 } });
    });
    await expect(firstLookStats("p1", NOW, shutdown.signal)).rejects.toThrow();
  });
});
