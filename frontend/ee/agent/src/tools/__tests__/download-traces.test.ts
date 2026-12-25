import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { createDownloadTracesTool, downloadOneTrace } from "../download-traces.js";
import type { Executor } from "../../executors/interface.js";

// Only writeFile and isReady are exercised here; stub the rest of Executor.
const executor = {
  writeFile: vi.fn().mockResolvedValue(undefined),
  isReady: vi.fn().mockReturnValue(true),
} as unknown as Executor;

describe("downloadOneTrace", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("requests the full projection (fields=full) on the internal trace read", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        name: "demo",
        spans: [
          { span_id: "s1", parent_span_id: null, name: "root", input: "in" },
          { span_id: "s2", parent_span_id: "s1", name: "child", input: "child input" },
        ],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();

    const result = await downloadOneTrace(
      "tid-1",
      "/workspace/traces",
      "proj-1",
      "user-1",
      executor,
      controller.signal,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [requestUrl, requestInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    const url = new URL(requestUrl);
    // The agent must opt into full fidelity so spans carry per-span I/O — the
    // internal read defaults to a lightweight skeleton otherwise (#1040).
    expect(url.pathname).toBe("/api/v1/projects/proj-1/traces/tid-1");
    expect([...url.searchParams]).toEqual([["fields", "full"]]);
    expect(requestInit.method).toBe("GET");
    expect(requestInit.headers).toMatchObject({
      "X-Internal-Secret": expect.any(String),
      "x-user-id": "user-1",
    });
    const requestSignal = requestInit.signal as AbortSignal;
    expect(requestSignal).not.toBe(controller.signal);
    expect(requestSignal.aborted).toBe(false);
    controller.abort();
    expect(requestSignal.aborted).toBe(true);
    expect(result.spanCount).toBe(2);
    const treeWrite = vi
      .mocked(executor.writeFile)
      .mock.calls.find(([path]) => String(path).endsWith("/tree.json"));
    expect(treeWrite?.[1]).toContain('"s2_child": {}');
  });

  it("uses the shared API error details for failed trace reads", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ detail: "trace not found" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      downloadOneTrace("tid-1", "/workspace/traces", "proj-1", "user-1", executor),
    ).rejects.toThrow("API error 404: trace not found");
  });

  it.each([
    "victim-trace?fields=full#",
    "x/../../../victim-project/traces/victim-trace",
    "..\\..\\..\\victim-project\\traces\\victim-trace",
    "%2e%2e%2fvictim-project%2ftraces%2fvictim-trace",
  ])("keeps a model-supplied trace ID in one path segment: %s", async (traceId) => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ spans: [] }) });
    vi.stubGlobal("fetch", fetchMock);

    await downloadOneTrace(traceId, "/workspace/traces", "proj-1", "user-1", executor);

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    const prefix = "/api/v1/projects/proj-1/traces/";
    expect(url.pathname).toBe(`${prefix}${encodeURIComponent(traceId)}`);
    expect(decodeURIComponent(url.pathname.slice(prefix.length))).toBe(traceId);
    expect(url.hash).toBe("");
    expect([...url.searchParams]).toEqual([["fields", "full"]]);
  });

  it.each([".", ".."])("rejects a dot segment trace ID before fetching: %s", async (traceId) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      downloadOneTrace(traceId, "/workspace/traces", "proj-1", "user-1", executor),
    ).rejects.toThrow("Invalid trace ID");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("createDownloadTracesTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("suggests a grep for LLM spans that matches the spans.jsonl it wrote", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          name: "demo",
          spans: [{ span_id: "s1", parent_span_id: null, name: "chat", span_kind: "LLM" }],
        }),
      }),
    );

    const tool = createDownloadTracesTool("proj-1", "user-1", executor);
    const result = await tool.execute("call-1", { traceIds: ["tid-1"] });
    const text = (result.content[0] as { text: string }).text;

    const pattern = text.match(/grep '([^']+)' \S+\/spans\.jsonl/)?.[1];
    expect(pattern).toBe('"span_kind":"LLM"');
    const spansWrite = vi
      .mocked(executor.writeFile)
      .mock.calls.find(([path]) => String(path).endsWith("/spans.jsonl"));
    expect(String(spansWrite?.[1])).toContain(pattern);
  });
});
