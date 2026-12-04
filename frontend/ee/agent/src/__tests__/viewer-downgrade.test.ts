import { AUTH } from "./internal-auth-support.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { Executor } from "../executors/interface.js";
import type { AgentEventHandler } from "../agent.js";
import { pendingDecisions } from "../pending-decisions.js";

const WRITE_TOKEN = "ghs_write_token_00000000000000000000";
const READ_TOKEN = "ghs_readonly_token_00000000000000000";

interface SandboxState {
  id: number;
  destroyed: boolean;
  ghAuthenticated: boolean;
  commands: string[];
  files: Map<string, string>;
}

const state = vi.hoisted(() => ({
  role: "MEMBER" as string,
  isDemoViewer: false,
  sandboxes: [] as SandboxState[],
  tokenCalls: [] as Array<{ url: string; readOnlyHeader: string | null }>,
  lastTools: [] as AgentTool[],
  abortCalls: 0,
}));

vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: {},
  syncStandardPrices: vi.fn(async () => {}),
  calculateCost: vi.fn(async () => 0),
}));

const getSessionMock = vi.fn();
vi.mock("../session.js", () => ({
  createSession: vi.fn(),
  getSession: (...args: unknown[]) => getSessionMock(...args),
  getSessionMessages: vi.fn(),
  listSessions: vi.fn(),
  deleteSession: vi.fn(),
  updateSessionTitle: vi.fn(),
  executionBelongsToProject: vi.fn(),
  projectWorkspaceId: vi.fn(),
}));

const runAgentMock = vi.fn();
vi.mock("../agent.js", () => ({
  getOrCreateAgent: vi.fn(async (cfg: { tools: AgentTool[] }) => {
    state.lastTools = cfg.tools;
    return {
      agent: {},
      sessionManager: { appendMessage: vi.fn(async () => ({ id: "row-1" })) },
    };
  }),
  runAgent: (...args: unknown[]) => runAgentMock(...args),
  removeAgent: vi.fn(),
  abortSessionRun: vi.fn(() => {
    state.abortCalls += 1;
  }),
  invalidateProviderCache: vi.fn(),
}));

vi.mock("../prompts/system.js", () => ({
  getSystemPrompt: vi.fn(() => "system prompt"),
}));

vi.mock("../executors/index.js", () => ({
  sandboxProvider: () => "docker",
  createExecutor: vi.fn(() => {
    const sb: SandboxState = {
      id: state.sandboxes.length + 1,
      destroyed: false,
      ghAuthenticated: false,
      commands: [],
      files: new Map(),
    };
    state.sandboxes.push(sb);
    let ready = false;
    const executor: Executor = {
      init: vi.fn(async () => {
        ready = true;
      }),
      isReady: () => ready && !sb.destroyed,
      getWorkspacePath: () => "/workspace",
      exec: vi.fn(async (cmd: string) => {
        if (sb.destroyed) throw new Error("sandbox destroyed");
        sb.commands.push(cmd);
        if (cmd.includes("gh auth login")) {
          sb.ghAuthenticated = true;
        }
        return { stdout: "ok", stderr: "", code: 0 };
      }),
      writeFile: vi.fn(async (path: string, content: string) => {
        if (sb.destroyed) throw new Error("sandbox destroyed");
        sb.files.set(path, content);
      }),
      readFile: vi.fn(async (path: string) => sb.files.get(path) ?? ""),
      cloneRepo: vi.fn(async () => {
        if (sb.destroyed) throw new Error("sandbox destroyed");
      }),
      destroy: vi.fn(async () => {
        sb.destroyed = true;
      }),
      hasNativeGit: () => true,
    };
    return executor;
  }),
}));

import { app } from "../index.js";

function installFetchStub() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/internal/validate-project-access")) {
        return new Response(
          JSON.stringify({
            hasAccess: true,
            userId: "u1",
            role: state.role,
            isDemoViewer: state.isDemoViewer,
            workspaceId: "w1",
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/github/token")) {
        const headers = new Headers(init?.headers);
        const readOnlyHeader = headers.get("x-read-only");
        state.tokenCalls.push({ url, readOnlyHeader });
        const isReadOnly =
          new URL(url).searchParams.get("readOnly") === "true" || readOnlyHeader === "true";
        return new Response(
          JSON.stringify({
            token: isReadOnly ? READ_TOKEN : WRITE_TOKEN,
            github_username: "acme",
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }),
  );
}

function tool(name: string): AgentTool {
  const found = state.lastTools.find((t) => t.name === name);
  if (!found) throw new Error(`Tool ${name} not found`);
  return found;
}

async function postMessage(
  sessionId: string,
  headers: Record<string, string> = { "x-user-id": "u1" },
) {
  return app.request(`/api/v1/projects/p1/sessions/${sessionId}/messages`, {
    method: "POST",
    headers: { ...AUTH, "content-type": "application/json", ...headers },
    body: JSON.stringify({ message: "check repo" }),
  });
}

beforeEach(() => {
  state.role = "MEMBER";
  state.isDemoViewer = false;
  state.sandboxes = [];
  state.tokenCalls = [];
  state.lastTools = [];
  state.abortCalls = 0;
  vi.stubEnv("TRACEROOT_UI_URL", "http://ui.test");
  vi.stubEnv("AGENT_SELF_TRACE", "0");
  getSessionMock.mockReset();
  runAgentMock.mockReset();
  installFetchStub();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("viewer / downgrade GitHub credential isolation", () => {
  it("viewer clone requests a read-only token and does not log gh in; member and system unchanged", async () => {
    getSessionMock.mockResolvedValue({
      id: "s-roles",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });

    // VIEWER turn: clone requests readOnly=true and skips gh auth login
    state.role = "VIEWER";
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-1", { label: "clone", repo: "acme/app" });
      h.onDone();
    });
    const viewerRes = await postMessage("s-roles");
    expect(viewerRes.status).toBe(200);
    await viewerRes.text();

    expect(state.tokenCalls).toHaveLength(1);
    expect(state.tokenCalls[0].url).toContain("readOnly=true");
    expect(state.sandboxes[0].ghAuthenticated).toBe(false);
    expect(state.sandboxes[0].files.has("/tmp/.gh_token")).toBe(false);

    // MEMBER turn (fresh session): normal token, gh auth login runs
    getSessionMock.mockResolvedValue({
      id: "s-member",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });
    state.role = "MEMBER";
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-2", { label: "clone", repo: "acme/app" });
      h.onDone();
    });
    const memberRes = await postMessage("s-member");
    expect(memberRes.status).toBe(200);
    await memberRes.text();

    expect(state.tokenCalls[1].url).not.toContain("readOnly");
    expect(state.sandboxes[1].ghAuthenticated).toBe(true);

    // System/RCA session (no user): keeps current write-capable behavior
    getSessionMock.mockResolvedValue({
      id: "s-rca",
      userId: null,
      projectId: "p1",
      workspaceId: "w1",
      title: "RCA",
    });
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-3", { label: "clone", repo: "acme/app" });
      h.onDone();
    });
    const rcaRes = await postMessage("s-rca", { "x-agent-system-call": "1" });
    expect(rcaRes.status).toBe(200);
    await rcaRes.text();

    expect(state.tokenCalls[2].url).not.toContain("readOnly");
    expect(state.sandboxes[2].ghAuthenticated).toBe(true);
  });

  it("releases and recreates the sandbox when a MEMBER is downgraded to VIEWER after cloning", async () => {
    getSessionMock.mockResolvedValue({
      id: "s-downgrade",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });

    // Turn 1: MEMBER clones repo (write token + gh login inside sandbox #1)
    state.role = "MEMBER";
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-1", { label: "clone", repo: "acme/app" });
      h.onDone();
    });
    const turn1 = await postMessage("s-downgrade");
    expect(turn1.status).toBe(200);
    await turn1.text();
    expect(state.sandboxes).toHaveLength(1);
    expect(state.sandboxes[0].ghAuthenticated).toBe(true);
    expect(state.sandboxes[0].destroyed).toBe(false);

    // Downgrade user to VIEWER before Turn 2
    state.role = "VIEWER";

    // Turn 2: invokes bash WITHOUT git_clone -> must run in a brand-new sandbox, never sandbox #1
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("bash").execute("tc-2", { label: "check", command: "gh auth status" });
      h.onDone();
    });
    const turn2 = await postMessage("s-downgrade");
    expect(turn2.status).toBe(200);
    await turn2.text();

    expect(state.sandboxes).toHaveLength(2);
    expect(state.sandboxes[0].destroyed).toBe(true);
    expect(state.sandboxes[1].destroyed).toBe(false);
    expect(state.sandboxes[1].ghAuthenticated).toBe(false);
    expect(state.sandboxes[1].commands).toContain("gh auth status");
    expect(state.sandboxes[0].commands).not.toContain("gh auth status");
  });

  it("blocks a mid-turn downgrade before bash can execute on the write sandbox", async () => {
    getSessionMock.mockResolvedValue({
      id: "s-active",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });

    state.role = "MEMBER";
    let bashError: unknown = null;
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-1", { label: "clone", repo: "acme/app" });
      // Downgrade occurs while the turn is still active
      state.role = "VIEWER";
      try {
        await tool("bash").execute("tc-2", { label: "push", command: "git push origin main" });
      } catch (err) {
        bashError = err;
      }
      h.onDone();
    });

    const res = await postMessage("s-active");
    expect(res.status).toBe(200);
    await res.text();

    expect(bashError).toBeInstanceOf(Error);
    expect((bashError as Error).message).toMatch(/read-only/i);
    expect(state.abortCalls).toBeGreaterThanOrEqual(1);
    expect(state.sandboxes[0].destroyed).toBe(true);
    expect(state.sandboxes[0].commands).not.toContain("git push origin main");
  });

  it("aborts a parked active write turn and replaces the sandbox when a downgraded VIEWER sends a message", async () => {
    getSessionMock.mockResolvedValue({
      id: "s-parked",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });

    state.role = "MEMBER";
    let settled = false;
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-1", { label: "clone", repo: "acme/app" });
      const { outcome } = pendingDecisions.park({
        sessionId: "s-parked",
        toolCallId: "tc-park",
        toolName: "create_detector",
        args: {},
      });
      await outcome;
      settled = true;
      h.onDone();
    });

    const turn1 = await postMessage("s-parked");
    expect(turn1.status).toBe(200);
    await vi.waitFor(() => expect(pendingDecisions.pendingCount("s-parked")).toBe(1));
    const turn1Body = turn1.text();

    // User is downgraded to VIEWER and sends a new message while Turn 1 is still active
    state.role = "VIEWER";
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("bash").execute("tc-2", { label: "ls", command: "ls /workspace" });
      h.onDone();
    });

    const turn2 = await postMessage("s-parked");
    await turn1Body;
    expect(turn2.status).toBe(200);
    await turn2.text();

    expect(settled).toBe(true);
    expect(state.abortCalls).toBeGreaterThanOrEqual(1);
    expect(state.sandboxes).toHaveLength(2);
    expect(state.sandboxes[0].destroyed).toBe(true);
    expect(state.sandboxes[1].ghAuthenticated).toBe(false);
    expect(state.sandboxes[1].commands).toContain("ls /workspace");
  });
});
