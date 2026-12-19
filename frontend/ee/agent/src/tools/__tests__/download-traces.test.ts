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

  it.each(["", ".", ".."])(
    "rejects empty or dot-segment trace ID before fetching: %s",
    async (traceId) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      await expect(
        downloadOneTrace(traceId, "/workspace/traces", "proj-1", "user-1", executor),
      ).rejects.toThrow("Invalid trace ID");
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("maps distinct trace IDs (e.g. a/b, a_b, a%2Fb) to distinct sandbox directories", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ name: "demo", spans: [] }) });
    vi.stubGlobal("fetch", fetchMock);

    const r1 = await downloadOneTrace("a/b", "/workspace/traces", "proj-1", "user-1", executor);
    const r2 = await downloadOneTrace("a_b", "/workspace/traces", "proj-1", "user-1", executor);
    const r3 = await downloadOneTrace("a%2Fb", "/workspace/traces", "proj-1", "user-1", executor);

    expect(new Set([r1.dir, r2.dir, r3.dir]).size).toBe(3);
  });

  it.each([
    "x/../../../victim-project/traces/victim-trace",
    "..\\..\\..\\victim-project\\traces\\victim-trace",
    "../../tmp/evil",
    "%2e%2e%2fvictim-project%2ftraces%2fvictim-trace",
  ])(
    "sanitizes traceId in sandbox writeFile paths so files stay strictly under targetDir: %s",
    async (traceId) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValue({ ok: true, json: async () => ({ name: "my-trace", spans: [] }) });
      vi.stubGlobal("fetch", fetchMock);

      const result = await downloadOneTrace(
        traceId,
        "/workspace/traces",
        "proj-1",
        "user-1",
        executor,
      );

      expect(result.dir.startsWith("/workspace/traces/")).toBe(true);
      expect(result.dir).not.toContain("..");
      expect(result.dir.slice("/workspace/traces/".length)).not.toContain("/");
      expect(result.dir.slice("/workspace/traces/".length)).not.toContain("\\");

      const writtenPaths = vi.mocked(executor.writeFile).mock.calls.map(([path]) => String(path));
      expect(writtenPaths).toHaveLength(3);
      for (const writtenPath of writtenPaths) {
        expect(writtenPath.startsWith("/workspace/traces/")).toBe(true);
        expect(writtenPath).not.toContain("..");
        const rel = writtenPath.slice("/workspace/traces/".length);
        // Strictly `<traceDir>/<filename>` — exactly two segments under /workspace/traces/
        expect(rel.split("/")).toHaveLength(2);
      }
    },
  );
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
