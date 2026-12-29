import { Hono } from "hono";
import { callerIdentity } from "./internal-auth.js";
import { pendingDecisions, RUN_STOPPED_SKIP_REASON } from "./pending-decisions.js";
import { stopRun, waitForRunToSettle } from "./run-stream.js";
import { getSession } from "./session.js";

/**
 * Stop the caller's own turn and answer once it has settled. Closing the
 * stream does not stop it: a turn outlives a lost connection on purpose. The
 * chat, its history and its sandbox are kept. `stopped` is false when the turn
 * is not the caller's or is already over; `settled` is false when the run
 * outlived the wait.
 */
export const stopRoute = new Hono();

stopRoute.post("/api/v1/projects/:projectId/sessions/:sessionId/stop", async (c) => {
  const sessionId = c.req.param("sessionId");
  const userId = callerIdentity(c, { allowSystem: false })?.userId;
  if (!userId) return c.json({ error: "x-user-id header required" }, 400);

  const body = (await c.req.json().catch(() => null)) as { turnId?: unknown } | null;
  const turnId = body?.turnId;
  if (typeof turnId !== "string" || !turnId) return c.json({ error: "turnId required" }, 400);

  const session = await getSession(sessionId, userId, c.req.param("projectId"));
  if (!session) return c.json({ error: "session not found" }, 404);

  if (!stopRun(sessionId, { userId, turnId })) return c.json({ stopped: false, settled: true });
  // After the abort, so the resumed turn cannot start another tool call.
  pendingDecisions.releaseSession(sessionId, RUN_STOPPED_SKIP_REASON);
  return c.json({ stopped: true, settled: await waitForRunToSettle(sessionId) });
});
