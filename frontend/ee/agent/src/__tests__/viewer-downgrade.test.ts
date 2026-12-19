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
  userRoles: new Map<string, string>(),
  isDemoViewer: false,
  validateAccessFailure: null as null | { status: number } | { throwError: Error },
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

const getOrCreateAgentMock = vi.fn(async (cfg: { tools: AgentTool[] }) => {
  state.lastTools = cfg.tools;
  return {
    agent: {},
    sessionManager: { appendMessage: vi.fn(async () => ({ id: "row-1" })) },
  };
});
const runAgentMock = vi.fn();
vi.mock("../agent.js", () => ({
  getOrCreateAgent: (...args: unknown[]) =>
    getOrCreateAgentMock(...(args as [{ tools: AgentTool[] }])),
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
        if (state.validateAccessFailure) {
          if ("throwError" in state.validateAccessFailure) {
            throw state.validateAccessFailure.throwError;
          }
          return new Response("error", { status: state.validateAccessFailure.status });
        }
        const body = init?.body ? (JSON.parse(String(init.body)) as { userId?: string }) : {};
        const role = (body.userId && state.userRoles.get(body.userId)) ?? state.role;
        return new Response(
          JSON.stringify({
            hasAccess: true,
            userId: body.userId ?? "u1",
            role,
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
  state.userRoles.clear();
  state.isDemoViewer = false;
  state.validateAccessFailure = null;
  state.sandboxes = [];
  state.tokenCalls = [];
  state.lastTools = [];
  state.abortCalls = 0;
  vi.stubEnv("TRACEROOT_UI_URL", "http://ui.test");
  vi.stubEnv("AGENT_SELF_TRACE", "0");
  getSessionMock.mockReset();
  getOrCreateAgentMock.mockClear();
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

  it("returns 409 without aborting or destroying the write sandbox when a VIEWER posts during an active write turn on a shared session", async () => {
    // Shared system/RCA session (userId: null) is accessible to every project member.
    getSessionMock.mockResolvedValue({
      id: "s-shared-active",
      userId: null,
      projectId: "p1",
      workspaceId: "w1",
      title: "RCA",
    });

    state.userRoles.set("u-member", "MEMBER");
    state.userRoles.set("u-viewer", "VIEWER");

    let releaseMember!: () => void;
    const memberGate = new Promise<void>((resolve) => {
      releaseMember = resolve;
    });
    let memberContinuedInWriteSandbox = false;

    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-1", { label: "clone", repo: "acme/app" });
      const { outcome } = pendingDecisions.park({
        sessionId: "s-shared-active",
        toolCallId: "tc-park",
        toolName: "create_detector",
        args: {},
      });
      await memberGate;
      pendingDecisions.releaseSession("s-shared-active", "test continue");
      await outcome;
      // Member turn continues in the same intact write sandbox.
      await tool("bash").execute("tc-2", { label: "check", command: "gh auth status" });
      memberContinuedInWriteSandbox =
        !state.sandboxes[0].destroyed && state.sandboxes[0].ghAuthenticated;
      h.onDone();
    });

    const memberTurn = await postMessage("s-shared-active", { "x-user-id": "u-member" });
    expect(memberTurn.status).toBe(200);
    await vi.waitFor(() => expect(pendingDecisions.pendingCount("s-shared-active")).toBe(1));
    const memberBody = memberTurn.text();

    // A VIEWER posts to the same shared session while MEMBER's turn is active.
    const viewerTurn = await postMessage("s-shared-active", { "x-user-id": "u-viewer" });
    expect(viewerTurn.status).toBe(409);
    expect(state.abortCalls).toBe(0);
    expect(pendingDecisions.pendingCount("s-shared-active")).toBe(1);
    expect(state.sandboxes).toHaveLength(1);
    expect(state.sandboxes[0].destroyed).toBe(false);
    expect(state.sandboxes[0].ghAuthenticated).toBe(true);

    // Let MEMBER finish cleanly; write sandbox remained intact and mode unchanged.
    releaseMember();
    expect(await memberBody).toContain("event: done");
    expect(memberContinuedInWriteSandbox).toBe(true);
    expect(state.sandboxes).toHaveLength(1);
    expect(state.sandboxes[0].destroyed).toBe(false);

    // After MEMBER finishes, a subsequent VIEWER turn replaces the write sandbox with a read-only one.
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("bash").execute("tc-3", { label: "ls", command: "ls /workspace" });
      h.onDone();
    });
    const viewerTurnAfter = await postMessage("s-shared-active", { "x-user-id": "u-viewer" });
    expect(viewerTurnAfter.status).toBe(200);
    await viewerTurnAfter.text();

    expect(state.sandboxes).toHaveLength(2);
    expect(state.sandboxes[0].destroyed).toBe(true);
    expect(state.sandboxes[1].ghAuthenticated).toBe(false);
    expect(state.sandboxes[1].commands).toContain("ls /workspace");
  });

  it("releases the run claim when setup throws between claimRun and streamSSE", async () => {
    getSessionMock.mockResolvedValue({
      id: "s-early-fail",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });

    getOrCreateAgentMock.mockRejectedValueOnce(new Error("provider lookup failed"));
    const failedRes = await postMessage("s-early-fail");
    expect(failedRes.status).toBe(500);

    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      h.onDone();
    });
    const retryRes = await postMessage("s-early-fail");
    expect(retryRes.status).toBe(200);
    await retryRes.text();
  });

  it("destroys and recreates the sandbox with write credentials when a VIEWER session is upgraded to MEMBER", async () => {
    getSessionMock.mockResolvedValue({
      id: "s-upgrade",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });

    // Turn 1: VIEWER clones repo into read-only sandbox #1 (no gh auth).
    state.role = "VIEWER";
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-1", { label: "clone", repo: "acme/app" });
      h.onDone();
    });
    const turn1 = await postMessage("s-upgrade");
    expect(turn1.status).toBe(200);
    await turn1.text();
    expect(state.sandboxes).toHaveLength(1);
    expect(state.sandboxes[0].ghAuthenticated).toBe(false);
    expect(state.sandboxes[0].destroyed).toBe(false);

    // Upgrade to MEMBER before Turn 2.
    state.role = "MEMBER";
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-2", { label: "clone", repo: "acme/app" });
      h.onDone();
    });
    const turn2 = await postMessage("s-upgrade");
    expect(turn2.status).toBe(200);
    await turn2.text();

    expect(state.sandboxes).toHaveLength(2);
    expect(state.sandboxes[0].destroyed).toBe(true);
    expect(state.sandboxes[1].destroyed).toBe(false);
    expect(state.sandboxes[1].ghAuthenticated).toBe(true);
    expect(state.tokenCalls[1].url).not.toContain("readOnly");
  });

  it("blocks only the failing tool call without destroying or aborting when mid-turn access check is unconfirmed, then recovers", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    getSessionMock.mockResolvedValue({
      id: "s-mid-transient",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });

    state.role = "MEMBER";
    let blockedErr: unknown = null;
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-1", { label: "clone", repo: "acme/app" });
      await tool("bash").execute("tc-2", { label: "step1", command: "echo step1" });

      // Transient 500 during active turn -> next tool call must fail closed, keeping sandbox & run intact.
      state.validateAccessFailure = { status: 500 };
      try {
        await tool("bash").execute("tc-3", { label: "blocked", command: "echo blocked" });
      } catch (err) {
        blockedErr = err;
      }

      // Check recovers -> subsequent tool call runs normally in the same write sandbox.
      state.validateAccessFailure = null;
      await tool("bash").execute("tc-4", { label: "step2", command: "echo step2" });
      h.onDone();
    });

    const res = await postMessage("s-mid-transient");
    expect(res.status).toBe(200);
    await res.text();

    expect(blockedErr).toBeInstanceOf(Error);
    expect((blockedErr as Error).message).toContain("Could not verify your workspace permissions");
    expect(state.abortCalls).toBe(0);
    expect(state.sandboxes).toHaveLength(1);
    expect(state.sandboxes[0].destroyed).toBe(false);
    expect(state.sandboxes[0].ghAuthenticated).toBe(true);
    expect(state.sandboxes[0].commands).toContain("echo step1");
    expect(state.sandboxes[0].commands).not.toContain("echo blocked");
    expect(state.sandboxes[0].commands).toContain("echo step2");
  });

  it("returns 503 without destroying the existing write sandbox or leaking run claims when turn start check is unconfirmed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    getSessionMock.mockResolvedValue({
      id: "s-start-transient",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });

    // Turn 1: establish write sandbox.
    state.role = "MEMBER";
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-1", { label: "clone", repo: "acme/app" });
      h.onDone();
    });
    const turn1 = await postMessage("s-start-transient");
    expect(turn1.status).toBe(200);
    await turn1.text();
    expect(state.sandboxes).toHaveLength(1);
    expect(state.sandboxes[0].destroyed).toBe(false);

    // Turn 2: validate-project-access returns 500 -> 503, sandbox kept, no side effects, claim released.
    state.validateAccessFailure = { status: 500 };
    const agentCallsBefore = getOrCreateAgentMock.mock.calls.length;
    const turn2 = await postMessage("s-start-transient");
    expect(turn2.status).toBe(503);
    const body2 = (await turn2.json()) as { error: string };
    expect(body2.error).toContain("Could not verify your workspace permissions");
    expect(state.sandboxes).toHaveLength(1);
    expect(state.sandboxes[0].destroyed).toBe(false);
    expect(state.sandboxes[0].ghAuthenticated).toBe(true);
    expect(getOrCreateAgentMock.mock.calls.length).toBe(agentCallsBefore);
    expect(runAgentMock).toHaveBeenCalledTimes(1);

    // Turn 3 after recovery: claim was released and same write sandbox is reused.
    state.validateAccessFailure = null;
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("bash").execute("tc-2", { label: "step2", command: "echo recovered" });
      h.onDone();
    });
    const turn3 = await postMessage("s-start-transient");
    expect(turn3.status).toBe(200);
    await turn3.text();
    expect(state.sandboxes).toHaveLength(1);
    expect(state.sandboxes[0].destroyed).toBe(false);
    expect(state.sandboxes[0].commands).toContain("echo recovered");
  });

  it("starts a new session read-only when turn start check is unconfirmed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    getSessionMock.mockResolvedValue({
      id: "s-new-transient",
      userId: "u1",
      projectId: "p1",
      workspaceId: "w1",
      title: "t",
    });

    state.validateAccessFailure = { status: 500 };
    runAgentMock.mockImplementationOnce(async (_a: unknown, _m: unknown, h: AgentEventHandler) => {
      await tool("git_clone").execute("tc-1", { label: "clone", repo: "acme/app" });
      h.onDone();
    });

    const res = await postMessage("s-new-transient");
    expect(res.status).toBe(200);
    await res.text();

    expect(state.sandboxes).toHaveLength(1);
    expect(state.tokenCalls).toHaveLength(1);
    expect(state.tokenCalls[0].url).toContain("readOnly=true");
    expect(state.sandboxes[0].ghAuthenticated).toBe(false);
  });
});
