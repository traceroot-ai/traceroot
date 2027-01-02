import { AUTH } from "./internal-auth-support.js";
import { once } from "node:events";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// A caller that goes away before the route has answered. It needs a real server:
// app.request() has no connection to lose.

vi.mock("@traceroot/core", () => ({
  prisma: {},
  syncStandardPrices: vi.fn(async () => {}),
  calculateCost: vi.fn(async () => 0),
  ModelSource: { SYSTEM: "system", BYOK: "byok" },
}));
vi.mock("../session.js", () => ({
  createSession: vi.fn(),
  getSession: vi.fn(async (id: string) => ({
    id,
    userId: "u1",
    projectId: "p1",
    workspaceId: "w1",
    title: "t",
  })),
  getSessionMessages: vi.fn(),
  listSessions: vi.fn(),
  deleteSession: vi.fn(),
  updateSessionTitle: vi.fn(),
}));
vi.mock("../agent.js");
vi.mock("../tools/index.js", () => ({ createTools: vi.fn(() => []) }));
vi.mock("../prompts/system.js", () => ({ getSystemPrompt: vi.fn(() => "system prompt") }));

const { app } = await import("../index.js");
const { getOrCreateAgent, runAgent } = await import("../agent.js");
const { SandboxRegistry } = await import("../executors/registry.js");

let server: Server;

beforeAll(async () => {
  // Nothing here needs the run's own trace, which would be sent to a real backend.
  vi.stubEnv("AGENT_SELF_TRACE", "0");
  server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
  await once(server, "listening");
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  vi.unstubAllEnvs();
});

function post(signal?: AbortSignal) {
  const { port } = server.address() as AddressInfo;
  return fetch(`http://127.0.0.1:${port}/api/v1/projects/p1/sessions/s1/messages`, {
    method: "POST",
    headers: { ...AUTH, "content-type": "application/json", "x-user-id": "u1" },
    body: JSON.stringify({ message: "what failed?" }),
    signal,
  });
}

it("accepts the next message after a caller left before the response started", async () => {
  const built = {
    agent: {},
    sessionManager: { appendMessage: vi.fn(async () => ({})) },
  } as unknown as Awaited<ReturnType<typeof getOrCreateAgent>>;
  let finishBuild!: () => void;
  const building = new Promise<typeof built>((resolve) => (finishBuild = () => resolve(built)));
  vi.mocked(getOrCreateAgent).mockResolvedValue(built).mockReturnValueOnce(building);
  vi.mocked(runAgent).mockImplementation(async (_agent, _message, handler) => handler.onDone());

  const giveSandboxBack = vi.fn();
  vi.spyOn(SandboxRegistry.prototype, "retain").mockReturnValueOnce(giveSandboxBack);

  const responses: ServerResponse[] = [];
  server.once("request", (_req, res: ServerResponse) => responses.push(res));
  const caller = new AbortController();
  const left = post(caller.signal).catch((error: Error) => error.name);
  await vi.waitFor(() => expect(getOrCreateAgent).toHaveBeenCalled());
  const closed = once(responses[0]!, "close");
  caller.abort();
  expect(await left).toBe("AbortError");
  await closed;

  // The run still goes ahead, and frees the session and its sandbox when it ends.
  finishBuild();
  await vi.waitFor(() => expect(runAgent).toHaveBeenCalledTimes(1));
  await vi.waitFor(async () => {
    const next = await post();
    await next.text();
    expect(next.status).toBe(200);
  });
  expect(giveSandboxBack).toHaveBeenCalledOnce();
});
