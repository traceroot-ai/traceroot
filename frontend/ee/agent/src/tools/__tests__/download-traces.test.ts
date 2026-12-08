import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import {
  createDownloadTracesTool,
  downloadOneTrace,
  formatTraceDigest,
} from "../download-traces.js";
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

  it("keeps raw span input and output out of the digest returned to the agent", () => {
    const digest = formatTraceDigest([
      {
        span_id: "s1",
        name: "payment",
        status: "ERROR",
        input: { apiToken: "secret-input" },
        output: "secret-output",
      },
    ]);

    expect(digest).toContain("payment");
    expect(digest).not.toContain("secret-input");
    expect(digest).not.toContain("secret-output");
    expect(digest).not.toContain("apiToken");
  });

  it("caps the first digest line and does not split a surrogate pair", () => {
    const digest = formatTraceDigest([{ span_id: "s1", name: `😀${"x".repeat(5_000)}` }]);

    expect(digest.length).toBeLessThanOrEqual(2_400);
    expect(/[\uD800-\uDBFF]$/.test(digest)).toBe(false);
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
