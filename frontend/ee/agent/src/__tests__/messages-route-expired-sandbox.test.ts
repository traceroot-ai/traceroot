import { AUTH } from "./internal-auth-support.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";

// A follow-up turn arriving after the provider deleted the session's sandbox.
// Real registry, deleted-session fence, Daytona executor and bash tool; only
// Daytona (its SDK and its API), the database and the model are stubbed.

let remoteGone = new Set<string>();

/** Daytona's answer to "is this sandbox still there?". */
const lookup = vi.fn(async (url: string) =>
  remoteGone.has(url.split("/").at(-1)!)
    ? new Response("{}", { status: 404 })
    : new Response(JSON.stringify({ state: "started" })),
);

function makeSandbox(id: string) {
  const sandbox = {
    id,
    process: {
      executeCommand: vi.fn(async (command: string) => {
        if (remoteGone.has(id)) {
          throw new Error(`not found: sandbox ${id} not found (it has been deleted)`);
        }
        return { result: `ran ${command} in ${id}`, exitCode: 0 };
      }),
    },
    fs: { uploadFile: vi.fn(), downloadFile: vi.fn() },
    delete: vi.fn(async () => {}),
  };
  return sandbox;
}

const created: ReturnType<typeof makeSandbox>[] = [];
const mockDaytona = {
  create: vi.fn(async () => {
    const sandbox = makeSandbox(`sbx-${created.length + 1}`);
    created.push(sandbox);
    return sandbox;
  }),
};

vi.mock("@daytonaio/sdk", () => ({
  Daytona: vi.fn(function Daytona() {
    return mockDaytona;
  }),
}));
vi.mock("@traceroot/core", () => ({
  prisma: {},
  syncStandardPrices: vi.fn(async () => {}),
  calculateCost: vi.fn(async () => 0),
  ModelSource: { SYSTEM: "system", BYOK: "byok" },
}));
vi.mock("../session.js", () => ({
  createSession: vi.fn(),
  getSession: vi.fn(),
  getSessionMessages: vi.fn(),
  listSessions: vi.fn(),
  deleteSession: vi.fn(),
  updateSessionTitle: vi.fn(),
}));
vi.mock("../agent.js", () => ({
  getOrCreateAgent: vi.fn(async () => ({
    agent: {},
    sessionManager: { appendMessage: vi.fn(async () => ({})) },
  })),
  runAgent: vi.fn(),
  removeAgent: vi.fn(),
  abortSessionRun: vi.fn(),
  invalidateProviderCache: vi.fn(),
}));
// Only the sandbox tool matters here: the real bash tool on the session's executor.
vi.mock("../tools/index.js", async () => {
  const { createBashTool } =
    await vi.importActual<typeof import("../tools/sandbox.js")>("../tools/sandbox.js");
  return {
    createTools: vi.fn((params: { executor: Parameters<typeof createBashTool>[0] }) => [
      createBashTool(params.executor),
    ]),
  };
});
vi.mock("../prompts/system.js", () => ({
  getSystemPrompt: vi.fn(() => "system prompt"),
}));

const { app } = await import("../index.js");
const { getSession } = await import("../session.js");
const { runAgent, getOrCreateAgent } = await import("../agent.js");
const { createTools } = await import("../tools/index.js");
const { getSystemPrompt } = await import("../prompts/system.js");

const outputs: string[] = [];

/** One chat turn whose model makes a single bash call. */
async function turn(sessionId: string): Promise<void> {
  vi.mocked(getSession).mockResolvedValue({
    id: sessionId,
    userId: "u1",
    projectId: "p1",
    workspaceId: "w1",
    title: "t",
  } as never);
  vi.mocked(runAgent).mockImplementationOnce(async (_agent, _msg, handler) => {
    const calls = vi.mocked(createTools).mock.calls;
    const tools = vi.mocked(createTools).mock.results[calls.length - 1]!.value as AgentTool[];
    try {
      const result = await tools[0]!.execute("tc", { label: "ls", command: "ls" });
      outputs.push((result.content[0] as { text: string }).text);
    } catch (error) {
      outputs.push(`error: ${(error as Error).message}`);
    }
    handler.onDone();
  });
  const res = await app.request(`/api/v1/projects/p1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { ...AUTH, "content-type": "application/json", "x-user-id": "u1" },
    body: JSON.stringify({ message: "what failed?" }),
  });
  expect(res.status).toBe(200);
  await res.text();
}

const promptContexts = () => vi.mocked(getSystemPrompt).mock.calls.map(([ctx]) => ctx);

function post(sessionId: string) {
  return app.request(`/api/v1/projects/p1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { ...AUTH, "content-type": "application/json", "x-user-id": "u1" },
    body: JSON.stringify({ message: "what failed?" }),
  });
}

beforeEach(() => {
  vi.stubEnv("SANDBOX_PROVIDER", "daytona");
  vi.stubGlobal("fetch", lookup);
  remoteGone = new Set();
  created.length = 0;
  outputs.length = 0;
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("POST messages after the provider deleted the session's sandbox", () => {
  it("gives the follow-up a fresh sandbox and tells the model its workspace is empty", async () => {
    await turn("expired-1");
    expect(outputs).toEqual(["ran ls in sbx-1"]);

    // The sandbox auto-stopped while the session sat idle, and an ephemeral
    // sandbox is deleted when it stops.
    remoteGone.add("sbx-1");

    await turn("expired-1");
    expect(outputs[1]).toBe("ran ls in sbx-2");
    expect(mockDaytona.create).toHaveBeenCalledTimes(2);
    expect(promptContexts()[0]?.workspaceReset).toBeFalsy();
    expect(promptContexts()[1]?.workspaceReset).toBe(true);

    // Once the new sandbox exists, the note stops.
    await turn("expired-1");
    expect(outputs[2]).toBe("ran ls in sbx-2");
    expect(promptContexts()[2]?.workspaceReset).toBeFalsy();
    expect(mockDaytona.create).toHaveBeenCalledTimes(2);
  });

  it("keeps the sandbox when the provider cannot say whether it is gone", async () => {
    await turn("expired-2");
    // A lookup that fails for any reason but "not found" proves nothing.
    lookup.mockRejectedValueOnce(new TypeError("fetch failed"));

    await turn("expired-2");
    expect(outputs).toEqual(["ran ls in sbx-1", "ran ls in sbx-1"]);
    expect(mockDaytona.create).toHaveBeenCalledTimes(1);
    expect(promptContexts()[1]?.workspaceReset).toBeFalsy();
  });

  it("still tells the model when the turn that replaced the sandbox failed before the model ran", async () => {
    await turn("expired-3");
    remoteGone.add("sbx-1");

    vi.mocked(getOrCreateAgent).mockRejectedValueOnce(new Error("provider not found"));
    const failed = await post("expired-3");
    await failed.text();
    expect(failed.status).toBe(500);

    await turn("expired-3");
    expect(outputs.at(-1)).toBe("ran ls in sbx-2");
    expect(promptContexts().at(-1)?.workspaceReset).toBe(true);
  });

  it("leaves the check to the turn that runs, not to a message refused while a run is in flight", async () => {
    await turn("expired-4");

    // A run starts on the live sandbox and waits, as one parked on a confirmation does.
    let resume!: () => void;
    const parked = new Promise<void>((resolve) => (resume = resolve));
    vi.mocked(runAgent).mockImplementationOnce(async (_agent, _msg, handler) => {
      await parked;
      handler.onDone();
    });
    const running = post("expired-4");
    await vi.waitFor(() => expect(vi.mocked(runAgent)).toHaveBeenCalledTimes(2));
    remoteGone.add("sbx-1");
    lookup.mockClear();

    const refused = await post("expired-4");
    await refused.text();
    expect(refused.status).toBe(409);
    expect(lookup).not.toHaveBeenCalled();
    resume();
    await (await running).text();

    await turn("expired-4");
    expect(outputs.at(-1)).toBe("ran ls in sbx-2");
    expect(promptContexts().at(-1)?.workspaceReset).toBe(true);
  });

  it("frees the session when its sandbox provider is unknown", async () => {
    vi.stubEnv("SANDBOX_PROVIDER", "nope");
    vi.mocked(getSession).mockResolvedValue({
      id: "expired-6",
      projectId: "p1",
      workspaceId: "w1",
    } as never);
    const failed = await post("expired-6");
    await failed.text();
    expect(failed.status).toBe(500);

    vi.stubEnv("SANDBOX_PROVIDER", "daytona");
    await turn("expired-6");
    expect(outputs).toEqual(["ran ls in sbx-1"]);
  });

  it("frees the session when a step between the sandbox check and the agent fails", async () => {
    await turn("expired-5");
    vi.mocked(getSystemPrompt).mockImplementationOnce(() => {
      throw new Error("prompt failed");
    });
    const failed = await post("expired-5");
    await failed.text();
    expect(failed.status).toBe(500);

    await turn("expired-5");
    expect(outputs).toEqual(["ran ls in sbx-1", "ran ls in sbx-1"]);
  });
});
