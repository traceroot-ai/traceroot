import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mock the auth client so fetchTraceApi never hits a real session lookup.
vi.mock("@/lib/auth-client", () => ({
  authClient: { getSession: vi.fn().mockResolvedValue({ data: null }) },
}));

import { getSpanIO, getTraces, getTracesByIds, tracesExist } from "./traces";
import type { Predicate } from "@/types/api";

describe("getSpanIO", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the per-span /io endpoint and returns the parsed body", async () => {
    const body = {
      span_id: "span-1",
      trace_id: "trace-9",
      input: "in",
      output: "out",
      metadata: "{}",
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => body,
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await getSpanIO("proj-1", "trace-9", "span-1", {
      id: "user-1",
      email: "u@example.com",
    });

    expect(result).toEqual(body);
    // URL is built from the path params, in order.
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("/projects/proj-1/traces/trace-9/spans/span-1/io");
    // User identity is forwarded as headers.
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = init.headers as Record<string, string>;
    expect(headers["x-user-id"]).toBe("user-1");
    expect(headers["x-user-email"]).toBe("u@example.com");
  });

  it("throws on a non-ok response (e.g. 404 unknown span)", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ detail: "Span not found" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getSpanIO("proj-1", "trace-9", "missing", { id: "user-1" })).rejects.toThrow(
      "Span not found",
    );
  });
});

describe("getTraces filters serialization", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  it("serializes filters as one URL-encoded JSON param that round-trips", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [], meta: { page: 0, limit: 50, total: 0 } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const filters: Predicate[] = [
      { field: "model_name", op: "in", value: ["claude-opus-4.8"] },
      { field: "cost", op: "gte", value: 0.5 },
    ];
    await getTraces("proj-1", "", { filters }, { id: "user-1" });

    const url = new URL(fetchMock.mock.calls[0][0] as string, "http://x");
    const raw = url.searchParams.get("filters");
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw as string)).toEqual(filters);
  });

  it("forwards the alert end-time window basis when present", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [], meta: { page: 0, limit: 50, total: 0 } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await getTraces(
      "proj-1",
      "",
      {
        start_after: "2026-07-01T12:00:00.000Z",
        end_before: "2026-07-01T12:01:00.000Z",
        span_time_basis: "span_end",
      },
      { id: "user-1" },
    );

    const url = new URL(fetchMock.mock.calls[0][0] as string, "http://x");
    expect(url.searchParams.get("span_time_basis")).toBe("span_end");
    expect(url.searchParams.get("start_after")).toBe("2026-07-01T12:00:00.000Z");
    expect(url.searchParams.get("end_before")).toBe("2026-07-01T12:01:00.000Z");
  });

  it("omits the filters param entirely when there are no filters", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [], meta: { page: 0, limit: 50, total: 0 } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await getTraces("proj-1", "", { filters: [] }, { id: "user-1" });

    const url = new URL(fetchMock.mock.calls[0][0] as string, "http://x");
    expect(url.searchParams.has("filters")).toBe(false);
  });
});

describe("getTracesByIds", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  it("returns an empty result without calling fetch for an empty id list", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await getTracesByIds("proj-1", [], { id: "user-1" });

    expect(result).toEqual({ data: [], meta: { page: 0, limit: 0, total: 0 } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("caps the id list at the documented 100-id limit", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ data: [], meta: { page: 0, limit: 100, total: 0 } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const traceIds = Array.from({ length: 150 }, (_, i) => `trace-${i}`);
    await getTracesByIds("proj-1", traceIds, { id: "user-1" });

    const url = new URL(fetchMock.mock.calls[0][0] as string, "http://x");
    expect(url.searchParams.getAll("trace_ids")).toHaveLength(100);
    expect(url.searchParams.get("limit")).toBe("100");
  });
});

describe("tracesExist", () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.unstubAllGlobals());

  it("calls the /traces/exists endpoint and returns the boolean result", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ exists: true }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await tracesExist("proj-1", { id: "user-1", email: "u@example.com" });

    expect(result).toEqual({ exists: true });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain("/projects/proj-1/traces/exists");
  });

  it("returns exists: false for a project with no traces", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ exists: false }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await tracesExist("proj-2", { id: "user-1" });
    expect(result).toEqual({ exists: false });
  });
});
