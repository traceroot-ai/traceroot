import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/env", () => ({ env: { INTERNAL_API_SECRET: "ui-test-secret-0123456789abcdef" } }));

import { checkRepairSource, checkStartWithAgent } from "./start";
import { readyCheck } from "./__tests__/fixtures";

const CAPS = {
  repair: {
    protocol: 1,
    operations: ["check", "reproduce", "verify", "publish", "ci_status"],
    harnessVersions: ["1"],
    toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
    sandboxNode: "24.23.0",
  },
};
const params = {
  projectId: "proj-1",
  userId: "user-1",
  workspaceId: "ws-1",
  request: {
    repository: { owner: "acme", name: "support-agent", baseRef: "main" },
    baseSha: null,
    expect: null,
  },
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("INTERNAL_API_SECRET", "ui-test-secret-0123456789abcdef");
  vi.stubEnv("AGENT_SERVICE_URL", "http://agent.test");
  vi.stubEnv("BACKEND_INTERNAL_URL", "http://rest.test");
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the agent's start check, from the web app", () => {
  it("checks capabilities, then forwards the member's check", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json(CAPS))
      .mockResolvedValueOnce(Response.json(readyCheck()));
    expect(await checkStartWithAgent(params)).toEqual({ kind: "check", check: readyCheck() });
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("http://agent.test/api/v1/projects/proj-1/repair/check");
    expect(JSON.parse(init.body)).toEqual(params.request);
    expect(init.headers["x-user-id"]).toBe("user-1");
    expect(init.headers["X-Internal-Secret"]).toBe("ui-test-secret-0123456789abcdef");
  });

  it.each([
    ["an agent with no repair route", () => Response.json({ error: "not found" }, { status: 404 })],
    [
      "an agent at another protocol",
      () => Response.json({ repair: { ...CAPS.repair, protocol: 2 } }),
    ],
  ])("is unavailable for %s, and never calls the check", async (_label, caps) => {
    fetchMock.mockResolvedValueOnce(caps());
    expect(await checkStartWithAgent(params)).toMatchObject({
      kind: "unavailable",
      reason: "agent_unsupported",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["check", "reproduce", "verify", "publish", "ci_status"])(
    "is unsupported when the agent lacks %s, which a started attempt needs",
    async (missing) => {
      const operations = CAPS.repair.operations.filter((op) => op !== missing);
      fetchMock.mockResolvedValueOnce(Response.json({ repair: { ...CAPS.repair, operations } }));
      expect(await checkStartWithAgent(params)).toEqual({
        kind: "unavailable",
        reason: "agent_unsupported",
        detail: `The agent service does not support repair ${missing}`,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it("reports an outage or an unreadable answer apart from an agent without repairs", async () => {
    const outage = { kind: "unavailable", reason: "agent_unavailable" };
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await checkStartWithAgent(params)).toMatchObject(outage);
    for (const caps of [
      Response.json({ error: "down" }, { status: 503 }),
      new Response("<html>"),
    ]) {
      fetchMock.mockResolvedValueOnce(caps);
      expect(await checkStartWithAgent(params)).toMatchObject(outage);
    }
    for (const check of [Response.json({ status: "ready" }), new Response("", { status: 500 })]) {
      fetchMock.mockResolvedValueOnce(Response.json(CAPS)).mockResolvedValueOnce(check);
      expect(await checkStartWithAgent(params)).toMatchObject(outage);
    }
  });
});

describe("the repaired failure's existence", () => {
  const source = { traceId: "trace 1", spanId: null, findingId: "finding-1", signalId: null };
  const traceOnly = { ...source, findingId: null };
  const started = () => Response.json({ trace_start_time: "2026-11-02T08:30:00.125000+00:00" });

  it("reads the trace's start with one bounded read, and records when it started", async () => {
    fetchMock.mockResolvedValueOnce(started());
    expect(await checkRepairSource("proj-1", traceOnly)).toEqual({
      ok: true,
      traceStartTime: new Date("2026-11-02T08:30:00.125Z"),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "http://rest.test/api/v1/internal/traces/trace%201/start-time?project_id=proj-1",
    );
  });

  it("needs the named finding on the trace in this project", async () => {
    fetchMock
      .mockResolvedValueOnce(started())
      .mockResolvedValueOnce(Response.json({ findings: [{ finding_id: "finding-1" }] }));
    expect(await checkRepairSource("proj-1", source)).toMatchObject({ ok: true });
    expect(fetchMock.mock.calls[1][0]).toBe(
      "http://rest.test/api/v1/internal/traces/trace%201/findings?project_id=proj-1",
    );
    fetchMock
      .mockResolvedValueOnce(started())
      .mockResolvedValueOnce(Response.json({ findings: [{ finding_id: "other" }] }));
    expect(await checkRepairSource("proj-1", source)).toMatchObject({ ok: false, status: 404 });
  });

  it("is not found without the trace, and unchecked when the backend fails", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ detail: "Trace not found" }, { status: 404 }));
    expect(await checkRepairSource("proj-1", traceOnly)).toMatchObject({ ok: false, status: 404 });
    fetchMock.mockResolvedValueOnce(new Response("error", { status: 500 }));
    expect(await checkRepairSource("proj-1", traceOnly)).toMatchObject({ ok: false, status: 502 });
    fetchMock.mockResolvedValueOnce(Response.json({ trace_start_time: "yesterday" }));
    expect(await checkRepairSource("proj-1", traceOnly)).toMatchObject({ ok: false, status: 502 });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await checkRepairSource("proj-1", traceOnly)).toMatchObject({ ok: false, status: 502 });
  });
});
