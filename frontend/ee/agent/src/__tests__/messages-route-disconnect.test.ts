import { AUTH, TEST_SECRET } from "./internal-auth-support.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What the messages route does with a turn when its client goes away: the
// worker's RCA execution stops (its retry runs in a new session), a person's
// chat keeps running.

vi.mock("@hono/node-server", () => ({ serve: vi.fn() }));
vi.mock("@traceroot-ai/traceroot", () => ({
  TraceRoot: { initialize: vi.fn(), flush: vi.fn(async () => {}), isTracingActive: () => false },
  observe: vi.fn(async (_opts: unknown, fn: () => unknown) => fn()),
  instrumentPiAgentCore: vi.fn(),
}));
vi.mock("@traceroot/core", async (orig) => ({
  ...(await orig<any>()),
  prisma: {
    project: { count: async () => 0 },
    detectorRcaExecution: { findUnique: async () => null },
  },
  syncStandardPrices: async () => {},
}));

const getSession = vi.fn();
vi.mock("../session.js", () => ({
  createSession: vi.fn(),
  getSession: (...a: unknown[]) => getSession(...a),
  stampTraceStatus: vi.fn(async () => {}),
  getSessionMessages: vi.fn(),
  listSessions: vi.fn(),
  deleteSession: vi.fn(),
  updateSessionTitle: vi.fn(),
  executionBelongsToProject: vi.fn(),
}));

// The run stays open until a test ends it, like a turn still calling tools.
let finishRun: (() => void) | undefined;
const agent = { abort: vi.fn(() => finishRun?.()) };
vi.mock("../agent.js", () => ({
  getOrCreateAgent: vi.fn(async () => ({
    agent,
    sessionManager: { appendMessage: vi.fn(async (role: string) => ({ id: `${role}-row` })) },
  })),
  runAgent: vi.fn((_agent: unknown, _message: string, handler: { onDone: () => void }) => {
    finishRun = () => handler.onDone();
  }),
  removeAgent: vi.fn(),
  invalidateProviderCache: vi.fn(),
}));

vi.mock("../prompts/system.js", () => ({ getSystemPrompt: () => "system prompt" }));
vi.mock("../executors/index.js", () => ({ createExecutor: () => ({ destroy: vi.fn() }) }));
vi.mock("../tools/index.js", () => ({ createTools: () => [] }));

const userSession = {
  id: "s1",
  projectId: "p1",
  workspaceId: "w1",
  userId: "u1",
  executionId: null,
  title: "existing title",
};
const systemSession = { ...userSession, userId: null, executionId: "exec-1" };

async function startTurn(headers: Record<string, string>) {
  const { app } = await import("../index.js");
  const res = await app.request("/api/v1/projects/p1/sessions/s1/messages", {
    method: "POST",
    headers: { ...AUTH, "Content-Type": "application/json", "x-workspace-id": "w1", ...headers },
    body: JSON.stringify({ message: "analyse" }),
  });
  expect(res.status).toBe(200);
  await vi.waitFor(() => expect(finishRun).toBeDefined());
  return res;
}

beforeEach(() => {
  vi.resetModules();
  process.env.AGENT_SELF_TRACE = "0";
  process.env.INTERNAL_API_SECRET = TEST_SECRET;
  finishRun = undefined;
  agent.abort.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  delete process.env.AGENT_SELF_TRACE;
  vi.restoreAllMocks();
});

describe("POST .../messages — client disconnect", () => {
  it("stops an RCA execution turn when the worker disconnects", async () => {
    getSession.mockResolvedValue(systemSession);
    const res = await startTurn({ "x-agent-system-call": "1" });

    expect(agent.abort).not.toHaveBeenCalled();
    await res.body!.cancel();
    await vi.waitFor(() => expect(agent.abort).toHaveBeenCalledTimes(1));
  });

  it("keeps a chat turn running when the person's browser disconnects", async () => {
    getSession.mockResolvedValue(userSession);
    const res = await startTurn({ "x-user-id": "u1" });

    await res.body!.cancel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(agent.abort).not.toHaveBeenCalled();
    finishRun!();
  });
});
