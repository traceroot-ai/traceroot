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

  it.each([
    [null, true],
    [undefined, true],
    [" ", true],
    ["abc1234", false],
  ] as const)(
    "includes the trace repository and recorded ref (%s) in the download result",
    async (gitRef, versionUnknown) => {
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(Response.json({ git_repo: "acme/payments", git_ref: gitRef })),
      );
      const tool = createDownloadTracesTool("proj-1", "user-1", executor);
      const result = await tool.execute("call-1", { traceIds: ["tid-1"] });
      const text = (result.content[0] as { text: string }).text;
      expect(text.includes("deployed version unknown")).toBe(versionUnknown);
      expect(text).toContain(
        JSON.stringify({ git_repo: "acme/payments", git_ref: gitRef ?? null }),
      );
    },
  );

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

    expect(text).not.toContain("Git context");
    const pattern = text.match(/grep '([^']+)' \S+\/spans\.jsonl/)?.[1];
    expect(pattern).toBe('"span_kind":"LLM"');
    const spansWrite = vi
      .mocked(executor.writeFile)
      .mock.calls.find(([path]) => String(path).endsWith("/spans.jsonl"));
    expect(String(spansWrite?.[1])).toContain(pattern);
  });
});
