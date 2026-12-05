import { AUTH } from "./internal-auth-support.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";

// A follow-up turn arriving after the provider deleted the session's sandbox.
// Real registry, deleted-session fence, Daytona executor and bash tool; only the
// Daytona SDK, the database and the model are stubbed.

let remoteGone = new Set<string>();

class NotFound extends Error {}

function makeSandbox(id: string) {
  const sandbox = {
    id,
    state: "started",
    process: {
      executeCommand: vi.fn(async (command: string) => {
        if (remoteGone.has(id)) {
          throw new Error(`not found: sandbox ${id} not found (it has been deleted)`);
        }
        return { result: `ran ${command} in ${id}`, exitCode: 0 };
      }),
    },
    fs: { uploadFile: vi.fn(), downloadFile: vi.fn() },
    refreshData: vi.fn(async () => {
      if (remoteGone.has(id)) throw new NotFound(`Sandbox with ID ${id} not found`);
    }),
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
  DaytonaNotFoundError: NotFound,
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
const { runAgent } = await import("../agent.js");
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

beforeEach(() => {
  vi.stubEnv("SANDBOX_PROVIDER", "daytona");
  remoteGone = new Set();
  created.length = 0;
  outputs.length = 0;
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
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

    // The note is for the turn that found the workspace gone, not every one after.
    await turn("expired-1");
    expect(outputs[2]).toBe("ran ls in sbx-2");
    expect(promptContexts()[2]?.workspaceReset).toBeFalsy();
    expect(mockDaytona.create).toHaveBeenCalledTimes(2);
  });

  it("keeps the sandbox when the provider cannot say whether it is gone", async () => {
    await turn("expired-2");
    // A lookup that fails for any reason but "not found" proves nothing.
    created[0]!.refreshData.mockRejectedValueOnce(new Error("socket hang up"));

    await turn("expired-2");
    expect(outputs).toEqual(["ran ls in sbx-1", "ran ls in sbx-1"]);
    expect(mockDaytona.create).toHaveBeenCalledTimes(1);
    expect(promptContexts()[1]?.workspaceReset).toBeFalsy();
  });
});
