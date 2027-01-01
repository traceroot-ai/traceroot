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
        spans: [{ span_id: "s1", parent_span_id: null, name: "root", input: "in" }],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await downloadOneTrace(
      "tid-1",
      "/workspace/traces",
      "proj-1",
      "user-1",
      executor,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = fetchMock.mock.calls[0][0] as string;
    // The agent must opt into full fidelity so spans carry per-span I/O — the
    // internal read defaults to a lightweight skeleton otherwise (#1040).
    expect(url).toContain("/api/v1/projects/proj-1/traces/tid-1");
    expect(url).toContain("?fields=full");
    expect(result.spanCount).toBe(1);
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

  it("keeps a partial branch at the top level until its parent arrives", async () => {
    const spans = [
      { span_id: "s3", parent_span_id: "s2", name: "chat", input: "hello" },
      { span_id: "s2", parent_span_id: "s1", name: "run agent" },
    ];
    const root = { span_id: "s1", parent_span_id: null, name: "root" };
    const metadata = { name: "demo trace" };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ ...metadata, spans }))
        .mockResolvedValueOnce(Response.json({ ...metadata, spans: [...spans, root] })),
    );

    const tool = createDownloadTracesTool("proj-1", "user-1", executor);
    const params = { label: "trace", traceIds: ["tid-1"] };
    const dir = "/workspace/traces/tid-1_demo_trace";
    const branch = { s2_run_agent: { s3_chat: {} } };

    await tool.execute("call-1", params);
    const files = Object.fromEntries(vi.mocked(executor.writeFile).mock.calls);
    expect(files[`${dir}/trace.jsonl`]).toBe(JSON.stringify(metadata) + "\n");
    expect(files[`${dir}/spans.jsonl`]).toBe(spans.map((s) => JSON.stringify(s) + "\n").join(""));
    expect(JSON.parse(files[`${dir}/tree.json`])).toEqual(branch);

    await tool.execute("call-2", params);
    const updated = Object.fromEntries(vi.mocked(executor.writeFile).mock.calls);
    expect(JSON.parse(updated[`${dir}/tree.json`])).toEqual({ s1_root: branch });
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
