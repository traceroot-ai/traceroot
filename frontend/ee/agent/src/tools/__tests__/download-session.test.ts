import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

import { createDownloadSessionTool } from "../download-session.js";
import type { Executor } from "../../executors/interface.js";

// Only writeFile and isReady are exercised here; stub the rest of Executor.
const executor = {
  writeFile: vi.fn().mockResolvedValue(undefined),
  isReady: vi.fn().mockReturnValue(true),
} as unknown as Executor;

describe("createDownloadSessionTool", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    "normal-session",
    "victim-session?x=1#",
    "../../victim-project/sessions/victim-session",
    "..\\..\\victim-project\\sessions\\victim-session",
    "%2e%2e%2fvictim-project%2fsessions%2fvictim-session",
  ])("keeps a model-supplied session ID in one path segment: %s", async (sessionId) => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ traces: [] }) });
    vi.stubGlobal("fetch", fetchMock);

    const tool = createDownloadSessionTool("proj-1", "user-1", executor);
    await tool.execute("call-1", { label: "session", sessionId });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    const prefix = "/api/v1/projects/proj-1/sessions/";
    expect(url.pathname).toBe(`${prefix}${encodeURIComponent(sessionId)}`);
    expect(decodeURIComponent(url.pathname.slice(prefix.length))).toBe(sessionId);
    expect(url.search).toBe("");
    expect(url.hash).toBe("");
  });

  it.each(["", ".", ".."])(
    "rejects empty or dot-segment session ID before fetching: %s",
    async (sessionId) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      const tool = createDownloadSessionTool("proj-1", "user-1", executor);
      const result = await tool.execute("call-1", { label: "session", sessionId });

      expect((result.content[0] as { text: string }).text).toContain("Invalid session ID");
      expect(fetchMock).not.toHaveBeenCalled();
      expect(executor.writeFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    "../../tmp/evil",
    "x/../../../victim-project/sessions/victim-session",
    "..\\..\\tmp\\evil",
  ])(
    "sanitizes sessionId and trace_id in sandbox writeFile paths under /workspace/sessions/: %s",
    async (sessionId) => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            traces: [{ trace_id: "t/../../escape", name: "demo" }],
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ name: "demo", spans: [] }),
        });
      vi.stubGlobal("fetch", fetchMock);

      const tool = createDownloadSessionTool("proj-1", "user-1", executor);
      await tool.execute("call-1", { label: "session", sessionId });

      const writtenPaths = vi.mocked(executor.writeFile).mock.calls.map(([path]) => String(path));
      // 1 session.json + 3 trace files (trace.jsonl, tree.json, spans.jsonl)
      expect(writtenPaths).toHaveLength(4);
      for (const writtenPath of writtenPaths) {
        expect(writtenPath.startsWith("/workspace/sessions/")).toBe(true);
        expect(writtenPath).not.toContain("..");
        expect(writtenPath).not.toContain("\\");
      }
      expect(writtenPaths[0]).toMatch(/^\/workspace\/sessions\/[a-zA-Z0-9_%-]+\/session\.json$/);
    },
  );

  it("maps distinct session IDs (e.g. a/b, a_b, a%2Fb) to distinct sandbox directories", async () => {
    const dirs: string[] = [];
    for (const sessionId of ["a/b", "a_b", "a%2Fb"]) {
      vi.clearAllMocks();
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ traces: [{ trace_id: "tid-1", name: "demo" }] }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ name: "demo", spans: [] }),
        });
      vi.stubGlobal("fetch", fetchMock);

      const tool = createDownloadSessionTool("proj-1", "user-1", executor);
      await tool.execute("call-1", { label: "session", sessionId });

      const sessionJsonPath = String(vi.mocked(executor.writeFile).mock.calls[0]?.[0]);
      dirs.push(sessionJsonPath);
    }

    expect(new Set(dirs).size).toBe(3);
  });
});
