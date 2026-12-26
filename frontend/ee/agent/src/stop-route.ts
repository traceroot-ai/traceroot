import { Hono } from "hono";
import { callerIdentity } from "./internal-auth.js";
import { stopRun, waitForRunToSettle } from "./run-stream.js";
import { getSession } from "./session.js";

/**
 * Stop the caller's run in a session and answer once it has settled, so the
 * next message isn't refused as overlapping. `stopped` is false when the
 * caller has no run in flight; `settled` is false when the run outlived the
 * wait.
 */
export const stopRoute = new Hono();

stopRoute.post("/api/v1/projects/:projectId/sessions/:sessionId/stop", async (c) => {
  const sessionId = c.req.param("sessionId");
  const userId = callerIdentity(c, { allowSystem: false })?.userId;
  if (!userId) return c.json({ error: "x-user-id header required" }, 400);

  const session = await getSession(sessionId, userId, c.req.param("projectId"));
  if (!session) return c.json({ error: "session not found" }, 404);

  const stopped = stopRun(sessionId, userId);
  return c.json({ stopped, settled: stopped ? await waitForRunToSettle(sessionId) : true });
});
