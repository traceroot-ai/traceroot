import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentUnavailableResponse,
  checkAgentOperations,
  REPAIR_APPROVE_OPERATIONS,
  REPAIR_START_OPERATIONS,
} from "./agent";

const CAPS = {
  repair: {
    protocol: 1,
    operations: ["check", "reproduce", "verify", "publish", "ci_status"],
    harnessVersions: ["1"],
    toolchain: { cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" },
    sandboxNode: "24.23.0",
  },
};
const identity = { userId: "user-1", workspaceId: "ws-1" };
const withOperations = (operations: string[]) =>
  Response.json({ repair: { ...CAPS.repair, operations } });

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("INTERNAL_API_SECRET", "ui-test-secret-0123456789abcdef");
  vi.stubEnv("AGENT_SERVICE_URL", "http://agent.test");
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the agent's repair operations", () => {
  it("names every stage a started attempt waits on, and publication for an approval", () => {
    expect(REPAIR_START_OPERATIONS).toEqual([
      "check",
      "reproduce",
      "verify",
      "publish",
      "ci_status",
    ]);
    expect(REPAIR_APPROVE_OPERATIONS).toEqual(["publish"]);
  });

  it("asks the capability route as the member, and passes when every operation is offered", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPS));
    expect(await checkAgentOperations(identity, REPAIR_START_OPERATIONS)).toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://agent.test/api/v1/repair/capabilities");
    expect(init.headers["x-user-id"]).toBe("user-1");
    expect(init.headers["x-workspace-id"]).toBe("ws-1");
    expect(init.headers["X-Internal-Secret"]).toBe("ui-test-secret-0123456789abcdef");
  });

  it("names the missing operations of an older agent", async () => {
    fetchMock.mockResolvedValueOnce(withOperations(["check", "reproduce"]));
    expect(await checkAgentOperations(identity, REPAIR_START_OPERATIONS)).toEqual({
      ok: false,
      reason: "agent_unsupported",
      detail: "The agent service does not support repair verify, publish, ci_status",
    });
    fetchMock.mockResolvedValueOnce(withOperations(["check", "reproduce", "verify"]));
    expect(await checkAgentOperations(identity, REPAIR_APPROVE_OPERATIONS)).toMatchObject({
      ok: false,
      reason: "agent_unsupported",
    });
  });

  it.each([
    ["no capability route", () => Response.json({ error: "not found" }, { status: 404 })],
    ["another protocol", () => Response.json({ repair: { ...CAPS.repair, protocol: 2 } })],
    ["a capability answer of another shape", () => Response.json({ repair: { operations: [] } })],
  ])("is unsupported for an agent with %s", async (_label, answer) => {
    fetchMock.mockResolvedValueOnce(answer());
    expect(await checkAgentOperations(identity, ["publish"])).toMatchObject({
      ok: false,
      reason: "agent_unsupported",
    });
  });

  it("calls an outage or an unreadable answer unavailable, which a retry may pass", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    expect(await checkAgentOperations(identity, ["publish"])).toMatchObject({
      ok: false,
      reason: "agent_unavailable",
    });
    for (const answer of [new Response("down", { status: 503 }), new Response("<html>")]) {
      fetchMock.mockResolvedValueOnce(answer);
      expect(await checkAgentOperations(identity, ["publish"])).toMatchObject({
        ok: false,
        reason: "agent_unavailable",
      });
    }
  });

  it("answers an unavailable agent with 503 and its reason", async () => {
    const res = agentUnavailableResponse({
      ok: false,
      reason: "agent_unsupported",
      detail: "The agent service does not support repair publish",
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      status: "unavailable",
      reason: "agent_unsupported",
      detail: "The agent service does not support repair publish",
    });
  });
});
