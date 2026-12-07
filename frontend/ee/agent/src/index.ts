import { randomUUID } from "crypto";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { prisma, syncStandardPrices, ModelSource } from "@traceroot/core";
import { publicErrorMessage } from "@traceroot/core/public-error";
import {
  createSession,
  getSession,
  getSessionMessages,
  listSessions,
  deleteSession,
  updateSessionTitle,
  executionBelongsToProject,
  projectWorkspaceId,
} from "./session.js";
import {
  getOrCreateAgent,
  removeAgent,
  abortSessionRun,
  invalidateProviderCache,
} from "./agent.js";
import { decisionsRoute } from "./decisions-route.js";
import {
  assertInternalSecretConfigured,
  callerIdentity,
  requireInternalSecret,
} from "./internal-auth.js";
import { pendingDecisions, SESSION_DELETED_SKIP_REASON } from "./pending-decisions.js";
import { claimRun, releaseRun, runAgentStream, waitForRunToSettle } from "./run-stream.js";
import {
  isAgentTraceEnabled,
  turnTraceId,
  ROOT_SPAN_NAME,
  type AgentTraceMeta,
} from "./self-trace.js";
import { messageTurnAttribution, TRACE_KIND } from "./turn-attribution.js";
import { loopRunRoute } from "./loop-run-route.js";
import { getSystemPrompt } from "./prompts/system.js";
import { createExecutor, sandboxProvider } from "./executors/index.js";
import { reclaimOrphanedSandboxes } from "./executors/docker.js";
import {
  SandboxRegistry,
  idleTtlMsFromEnv,
  reclaimOnStartFromEnv,
  startSandboxHousekeeping,
} from "./executors/registry.js";
import {
  clearSessionDeleted,
  fenceExecutorToSession,
  markSessionDeleted,
} from "./executors/deleted-session-fence.js";
import { createTools } from "./tools/index.js";
import { createSearchToolsTool } from "./tools/bm25-search.js";
import { compactToolForChat } from "./tools/compact-schema.js";
import { checkUserInputGuardrail } from "./guardrails.js";
import { routeTurnTools } from "./intent-router.js";
import {
  closePreviousListener,
  registerSignalHandlers,
  rememberExecutors,
  rememberListener,
} from "./hot-reload.js";
import { parseQueryWindow } from "./tools/query-window.js";
import type { Agent, AgentTool } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "./session.js";

const app = new Hono();

// Every route but the health check requires the internal credential.
app.use("*", requireInternalSecret());

const AGENT_SERVICE_URL = process.env.AGENT_SERVICE_URL || "http://localhost:8100";
const PORT = parseInt(new URL(AGENT_SERVICE_URL).port || "8100", 10);

// Identifies this process to its sandbox containers. Startup reconciliation
// removes every sandbox that does not carry it, so it must be fresh per process,
// and agents sharing a Docker host must turn reconciliation off.
const INSTANCE_ID = randomUUID();

// Per-session executor cache. Sandboxes are also labelled with INSTANCE_ID so a
// restart can reclaim them without any in-memory state, and the registry expires
// them on an idle TTL so a session nobody deletes cannot hold one forever.
const sessionExecutors = new SandboxRegistry({
  create: (sessionId) =>
    fenceExecutorToSession(createExecutor({ sessionId, ownerId: INSTANCE_ID }), sessionId),
  idleTtlMs: idleTtlMsFromEnv(),
});

// When this module was (re-)executed. Reported by /health so a caller can tell
// whether the running process predates the sources it is being graded against
// — the eval harness refuses to score a service older than its own code.
const BOOT_TIME = new Date().toISOString();

// Health check
app.get("/health", (c) => {
  return c.json({ status: "ok", service: "traceroot-agent", startedAt: BOOT_TIME });
});

// Cache invalidation — called by Next.js API when a model provider is updated/deleted
app.post("/api/v1/cache/invalidate-provider", async (c) => {
  const { workspaceId, providerName } = await c.req.json<{
    workspaceId: string;
    providerName: string;
  }>();
  if (!workspaceId || !providerName) {
    return c.json({ error: "workspaceId and providerName required" }, 400);
  }
  invalidateProviderCache(workspaceId, providerName);
  console.log(
    `[Agent] Cache invalidated for provider "${providerName}" in workspace ${workspaceId}`,
  );
  return c.json({ ok: true });
});

// Session CRUD routes
app.post("/api/v1/projects/:projectId/sessions", async (c) => {
  const projectId = c.req.param("projectId");
  const caller = callerIdentity(c, { allowSystem: true });
  if (!caller) return c.json({ error: "x-user-id header required" }, 400);
  const userId = caller.system ? undefined : caller.userId; // undefined → stored as null for system/RCA sessions
  const claimedWorkspaceId = c.req.header("x-workspace-id") || "";
  const body = await c.req.json<{ title?: string; executionId?: unknown }>();

  // The session's workspace is the project's own.
  const workspaceId = await projectWorkspaceId(projectId);
  if (!workspaceId) return c.json({ error: "project not found" }, 404);
  if (claimedWorkspaceId && claimedWorkspaceId !== workspaceId) {
    return c.json({ error: "workspace does not match this project" }, 400);
  }

  // Every message in this session reaches its execution through the session's
  // executionId, so an id from another project would attribute this project's
  // turns to that one. The caller is trusted to reach the route, not to name
  // an execution: confirm it exists under this project before storing it. A
  // malformed id is rejected here rather than surfacing later as an FK error
  // on the session's first message — and rather than being dropped: a caller
  // that sends an execution id of the wrong shape (a number, "") has a bug,
  // and silently creating an unattributed session would hide it.
  const { executionId } = body;
  if (executionId !== undefined && (typeof executionId !== "string" || executionId.trim() === "")) {
    return c.json({ error: "executionId must be a non-empty string" }, 400);
  }
  if (executionId && !(await executionBelongsToProject(prisma, executionId, projectId))) {
    return c.json({ error: "executionId does not belong to this project" }, 400);
  }

  const session = await createSession({
    projectId,
    workspaceId,
    userId,
    title: body.title,
    executionId,
  });
  return c.json(session, 201);
});

app.get("/api/v1/projects/:projectId/sessions", async (c) => {
  const projectId = c.req.param("projectId");
  const userId = callerIdentity(c, { allowSystem: false })?.userId;
  if (!userId) {
    return c.json({ error: "x-user-id header required" }, 400);
  }
  const sessions = await listSessions({ projectId, userId });
  return c.json({ sessions });
});

app.get("/api/v1/projects/:projectId/sessions/:sessionId", async (c) => {
  const userId = callerIdentity(c, { allowSystem: false })?.userId;
  if (!userId) return c.json({ error: "x-user-id header required" }, 400);
  const projectId = c.req.param("projectId");
  const session = await getSession(c.req.param("sessionId"), userId, projectId);
  if (!session) return c.json({ error: "not found" }, 404);
  return c.json(session);
});

// GET messages for a session (for loading history in UI)
app.get("/api/v1/projects/:projectId/sessions/:sessionId/messages", async (c) => {
  const userId = callerIdentity(c, { allowSystem: false })?.userId;
  if (!userId) return c.json({ error: "x-user-id header required" }, 400);
  const projectId = c.req.param("projectId");
  const messages = await getSessionMessages(c.req.param("sessionId"), userId, projectId);
  if (!messages) return c.json({ error: "not found" }, 404);
  return c.json({ messages });
});

app.delete("/api/v1/projects/:projectId/sessions/:sessionId", async (c) => {
  const sessionId = c.req.param("sessionId");
  const userId = callerIdentity(c, { allowSystem: false })?.userId;
  if (!userId) return c.json({ error: "x-user-id header required" }, 400);

  // Authorize first: deleteSession only removes a session the caller owns
  // in this project. Tearing down the executor and agent before that check
  // would let any project member holding a session id destroy another
  // user's sandbox by way of a 404.
  const result = await deleteSession(sessionId, userId, c.req.param("projectId"));
  if (!result) return c.json({ error: "not found" }, 404);

  // Mark BEFORE anything resumes the run: releasing a parked decision below
  // hands control back to the turn in a microtask, and the mark is what stops
  // its next sandbox tool call from re-creating a container (see the fence).
  markSessionDeleted(sessionId);
  // The turn has nobody left to narrate to and would keep spending tokens.
  abortSessionRun(sessionId);
  // The session is gone — any tool call still parked on a confirmation for
  // it can never receive a decision, so release it as a skip.
  pendingDecisions.releaseSession(sessionId, SESSION_DELETED_SKIP_REASON);

  // Only now is the executor safe to tear down: destroying it while the
  // resumed run is still executing tools would leave the sandbox that run
  // re-creates untracked, and leaked for the life of the process.
  const settled = await waitForRunToSettle(sessionId);

  try {
    // Untracked before destroy: a teardown that throws must not leave a dead
    // executor in the registry for a later request to hand out.
    await sessionExecutors.release(sessionId);
    removeAgent(sessionId);
  } finally {
    // The fence must never outlive the request that raised it, even when the
    // teardown throws: a stale mark refuses every later run's sandbox. The one
    // case it must outlive the request is a run that outlived the wait — it is
    // still live, and its next sandbox call would create a container nothing
    // tracks. That run drops its own mark when it settles.
    if (settled) clearSessionDeleted(sessionId);
  }
  return c.json({ ok: true });
});

// Confirmation decisions for parked confirm-class tool calls
app.route("/", decisionsRoute);

// One Loop run's agent turn, called by the worker that owns the run
app.route("/", loopRunRoute);

// Message route — SSE streaming via agent runner
app.post("/api/v1/projects/:projectId/sessions/:sessionId/messages", async (c) => {
  const projectId = c.req.param("projectId");
  const sessionId = c.req.param("sessionId");
  const caller = callerIdentity(c, { allowSystem: true });
  if (!caller) return c.json({ error: "x-user-id header required" }, 400);
  const userId = caller.userId;
  const body = await c.req.json<{
    message: string;
    model?: string;
    traceId?: string;
    traceSessionId?: string;
    providerName?: string;
    source?: ModelSource;
    agentTrace?: { traceId: string; kind: "rca"; metadata: Record<string, unknown> };
    /** The page's selected time range: a preset id, or custom bounds. */
    range?: string;
    start_time?: string;
    end_time?: string;
  }>();

  // The window the page is showing rides with each message and becomes the
  // default for the dashboard reads. Malformed is a 400, never a silent
  // default: the caller asked for a window and would get another one's numbers.
  const window = parseQueryWindow({
    range: body.range,
    start_time: body.start_time,
    end_time: body.end_time,
  });
  if (window instanceof Error) {
    return c.json({ error: `invalid window: ${window.message}` }, 400);
  }

  // Authorize first: caller must own the session in THIS project (user-bound)
  // or have projectId scope on a system session — getSession treats a
  // session/project mismatch exactly like a missing session. Without this
  // check, any caller who can reach the proxy could append messages and run
  // the LLM in another user's session by guessing/known sessionIds.
  const ownedSession = await getSession(sessionId, userId, projectId);
  if (!ownedSession) {
    return c.json({ error: "session not found" }, 404);
  }

  const guardrail = checkUserInputGuardrail(body.message);
  if (!guardrail.allowed) {
    if (guardrail.code === "empty") {
      return c.json({ error: guardrail.reason }, 400);
    }
    const reason = guardrail.reason ?? "Request blocked by input guardrail.";
    console.warn(`[Agent] Guardrail blocked turn: session=${sessionId}, code=${guardrail.code}`);
    return streamSSE(c, async (stream) => {
      const zeroUsage = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      const assistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: reason }],
        api: "guardrail",
        provider: "guardrail",
        model: "input-guardrail",
        usage: zeroUsage,
        stopReason: "stop",
        timestamp: Date.now(),
      };
      await stream.writeSSE({ event: "agent_start", data: JSON.stringify({ type: "agent_start" }) });
      await stream.writeSSE({ event: "turn_start", data: JSON.stringify({ type: "turn_start" }) });
      await stream.writeSSE({
        event: "message_start",
        data: JSON.stringify({ type: "message_start", message: { ...assistantMessage, content: [] } }),
      });
      await stream.writeSSE({
        event: "message_update",
        data: JSON.stringify({
          type: "message_update",
          message: assistantMessage,
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reason },
        }),
      });
      await stream.writeSSE({
        event: "message_end",
        data: JSON.stringify({ type: "message_end", message: assistantMessage }),
      });
      await stream.writeSSE({
        event: "turn_end",
        data: JSON.stringify({ type: "turn_end", message: assistantMessage, toolResults: [] }),
      });
      await stream.writeSSE({
        event: "agent_end",
        data: JSON.stringify({ type: "agent_end", messages: [assistantMessage] }),
      });
      await stream.writeSSE({ event: "done", data: "{}" });
    });
  }

  // Get or create executor for this session (lazy — not initialized until tool
  // use). This also marks the session as active for the idle sweep.
  const executor = sessionExecutors.acquire(sessionId);

  // Both tenancy ids come from the ONE session row authorized above — never
  // the raw header or the raw path value — so tools can't be coerced into
  // another workspace, and projectId/workspaceId can't name two unrelated
  // tenancies. (getSession already guarantees session.projectId matches the
  // path; deriving from the row makes that structural.)
  const allTools = createTools({
    projectId: ownedSession.projectId,
    userId,
    workspaceId: ownedSession.workspaceId,
    agentSessionId: sessionId,
    executor,
    window,
  });

  let tools = allTools;
  let promptDomains: ReturnType<typeof routeTurnTools>["domains"] | undefined;
  let syncLiveTools: ((contextTools: AgentTool<any>[]) => void) | undefined;

  if (allTools.length > 0) {
    const plan = routeTurnTools({
      message: body.message,
      allTools,
      traceId: body.traceId,
      traceSessionId: body.traceSessionId,
    });
    promptDomains = plan.domains;

    const routedTools = plan.tools.map(compactToolForChat);
    let liveContextTools: AgentTool<any>[] | null = null;
    const pendingUnlock: AgentTool<any>[] = [];

    const searchTool = createSearchToolsTool(allTools, routedTools, (unlocked) => {
      const compactUnlocked = unlocked.map(compactToolForChat);
      for (const tool of compactUnlocked) {
        const idx = routedTools.findIndex((existing) => existing.name === tool.name);
        if (idx >= 0) routedTools[idx] = tool;
        else routedTools.push(tool);
        if (liveContextTools) {
          if (!liveContextTools.some((existing) => existing.name === tool.name)) {
            liveContextTools.push(tool);
          }
        } else {
          pendingUnlock.push(tool);
        }
      }
    });
    routedTools.push(searchTool);
    tools = routedTools;

    syncLiveTools = (contextTools: AgentTool<any>[]) => {
      liveContextTools = contextTools;
      while (pendingUnlock.length > 0) {
        const next = pendingUnlock.shift()!;
        if (!contextTools.some((existing) => existing.name === next.name)) {
          contextTools.push(next);
        }
      }
    };

    console.log(
      `[Agent] Routed turn: intent=${plan.intent}, tools=${tools.length}/${allTools.length}, domains=[${[...plan.domains].join(",")}]`,
    );
  }

  const systemPrompt = getSystemPrompt({
    projectId: ownedSession.projectId,
    traceId: body.traceId,
    traceSessionId: body.traceSessionId,
    // The same window the read tools default to, stated in the prompt so the
    // model can tell whether omitting it actually answers the question.
    window,
    ...(promptDomains !== undefined ? { domains: promptDomains } : {}),
  });

  console.log(
    `[Agent] POST message: session=${sessionId}, model=${body.model}, provider=${body.providerName}, source=${body.source}`,
  );

  // One run per session at a time. Claimed before the user row lands and
  // before the cached agent's tools/prompt are refreshed under a live run;
  // runAgentStream releases the claim when the run settles.
  if (!claimRun(sessionId)) {
    return c.json({ error: "a run is already in progress for this session" }, 409);
  }

  // Attribution is computed once per turn and applied to every row it
  // produces (the user message, and every assistant/tool_step row the
  // persister writes below) so a turn reads as one attributed unit.
  // A follow-up's author is recorded (the RCA session has no user of its
  // own); a chat turn's author is the session's user, so nothing is repeated.
  // A person's turn in a Loop's session is a follow-up, billed as an RCA one is.
  const attribution = messageTurnAttribution(ownedSession, userId);

  let agent: Agent;
  let sessionManager: SessionManager;
  // The user row's id is this turn's messageId, used below to derive a
  // deterministic trace id for follow-up and chat turns.
  let userRow: Awaited<ReturnType<SessionManager["appendMessage"]>>;
  try {
    ({ agent, sessionManager } = await getOrCreateAgent({
      sessionId,
      projectId: ownedSession.projectId,
      workspaceId: ownedSession.workspaceId,
      userId,
      systemPrompt,
      tools,
      ...(syncLiveTools ? { syncLiveTools } : {}),
      model: body.model,
      providerName: body.providerName,
      source: body.source,
    }));

    console.log(`[Agent] Agent ready, running prompt: "${body.message.slice(0, 50)}"`);

    // Persist user message to DB via SessionManager, attributed to this turn
    userRow = await sessionManager.appendMessage("user", body.message, attribution);

    // Auto-generate session title from first user message (we already have
    // the session loaded above for the auth check — reuse it).
    if (!ownedSession.title) {
      const title = body.message.slice(0, 80) + (body.message.length > 80 ? "..." : "");
      await updateSessionTitle(sessionId, title);
    }
  } catch (error) {
    // The run never started, so nothing else will release the claim.
    releaseRun(sessionId);
    throw error;
  }

  // The trace kind is the attribution's turn kind under another name — one
  // source of truth for what this turn is. The worker's agentTrace (forced
  // trace id + finding metadata) is only honoured on an execution turn.
  const kind = TRACE_KIND[attribution.turnKind];
  const rcaTrace = kind === "rca" ? body.agentTrace : undefined;

  // A follow-up on a system (RCA) session is a child of the execution that
  // opened the session — carry its trace/finding ids into the follow-up's own
  // trace metadata so the two are linkable in the UI. A tracing-only read: it
  // is skipped when the follow-up will not be traced and can never fail the
  // turn.
  let parent: { traceId: string; findingId: string } | null = null;
  if (kind === "followup" && ownedSession.executionId && isAgentTraceEnabled(kind)) {
    try {
      parent = await prisma.detectorRcaExecution.findUnique({
        where: { id: ownedSession.executionId },
        select: { traceId: true, findingId: true },
      });
    } catch (err) {
      console.error(`[AgentTrace] parent execution lookup failed for session ${sessionId}:`, err);
    }
  }

  const traceMeta: AgentTraceMeta = {
    traceId: rcaTrace?.traceId ?? turnTraceId(sessionId, userRow.id),
    projectId,
    kind,
    name: ROOT_SPAN_NAME,
    input: body.message,
    systemPrompt,
    metadata: {
      ...rcaTrace?.metadata,
      session_id: sessionId,
      ...(ownedSession.executionId ? { execution_id: ownedSession.executionId } : {}),
      ...(parent ? { finding_id: parent.findingId, parent_trace_id: parent.traceId } : {}),
    },
  };

  return streamSSE(c, async (stream) => {
    // Held for the whole turn: a tool loop can outlast the idle TTL, and without
    // this the sweeper would tear the sandbox down mid-request.
    const releaseSandbox = sessionExecutors.retain(sessionId);
    // .finally, not a trailing call: an aborted or failed turn must give the
    // sandbox back too, or that session is never swept again.
    await runAgentStream(stream, {
      agent,
      message: body.message,
      sessionId,
      // Attended means THIS request comes from a user who can answer
      // confirmation cards — independent of who owns the session row, since
      // a signed-in user may continue a system/RCA session (owner null).
      // Only a user-less caller is unattended.
      channelUserId: userId,
      isByok: body.source === ModelSource.BYOK,
      sessionManager,
      attribution,
      trace: traceMeta,
    }).finally(releaseSandbox);
  });
});

// Graceful shutdown
let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n[Agent] Received ${signal}, shutting down...`);
  try {
    // Destroy all active executors (sandbox containers) concurrently — N
    // sequential `docker rm -f` calls can outlast compose's stop grace period,
    // and everything still alive when SIGKILL lands is leaked.
    await sessionExecutors.destroyAll();
    await prisma.$disconnect();
    console.log("[Agent] Cleanup complete");
    process.exit(0);
  } catch (error) {
    console.error("[Agent] Error during shutdown:", error);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  console.log("[Agent] traceroot Agent Service starting...");
  assertInternalSecretConfigured();

  // First, before anything slow: under `vite-node --watch` this module is
  // re-executed in the same process, so the previous execution's listener is
  // still holding the port and its signal handlers are still registered.
  // Leaving them in place makes serve() below throw EADDRINUSE and the
  // process goes on serving the code it booted with.
  await closePreviousListener();
  registerSignalHandlers(["SIGTERM", "SIGINT"], (signal) => {
    void shutdown(signal);
  });
  rememberExecutors(sessionExecutors);

  // Verify DB connection
  try {
    const count = await prisma.project.count();
    console.log(`[Agent] Connected to database. Found ${count} projects.`);
  } catch (error) {
    console.error("[Agent] Failed to connect to database:", error);
    process.exit(1);
  }

  // Sync standard model pricing from JSON → DB
  await syncStandardPrices();

  rememberListener(
    serve({ fetch: app.fetch, port: PORT }, (info) => {
      console.log(`[Agent] Listening on http://localhost:${info.port}`);
      // Reclaim sandboxes left behind by an earlier instance, then expire the
      // ones this instance stops using. Between them these replace `make reset`
      // as the only sweeper in the repo. This waits for the port: a duplicate
      // process that fails with EADDRINUSE must not remove the live sandboxes
      // of the instance holding it.
      void startSandboxHousekeeping({
        provider: sandboxProvider(),
        registry: sessionExecutors,
        reclaimOnStart: reclaimOnStartFromEnv(),
        reclaim: () => reclaimOrphanedSandboxes(INSTANCE_ID),
      });
    }),
  );
}

// Under vitest the app is exercised via app.request — don't boot the server.
if (!process.env.VITEST) {
  main().catch((error) => {
    console.error("[Agent] Fatal error:", error);
    process.exit(1);
  });
}

export { app };
