/**
 * The repair write routes (prepare, start, cancel) as handlers: who may call them,
 * the rollout switch, and what each does with the agent's check and the attempt
 * store. The support policy around them is covered with the real route guard in
 * repair-writes.impersonation.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("next/server", () => ({ NextRequest: class {} }));
vi.mock("@/env", () => ({ env: { INTERNAL_API_SECRET: "test-secret-0123456789abcdef" } }));

const core = vi.hoisted(() => ({
  prisma: { marker: "prisma", project: { findUnique: vi.fn() } },
}));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: core.prisma,
}));
const repair = vi.hoisted(() => ({
  createRepairAttempt: vi.fn(),
  findRepairAttemptByKey: vi.fn(),
  writeRepairEvidence: vi.fn(),
  requestRepairAttemptCancel: vi.fn(),
}));
vi.mock("@traceroot/core/repair-attempts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core/repair-attempts")>()),
  ...repair,
}));
const auth = vi.hoisted(() => ({ requireAuth: vi.fn(), requireProjectAccess: vi.fn() }));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: auth.requireAuth,
  requireProjectAccess: auth.requireProjectAccess,
  errorResponse: (error: string, status: number) => Response.json({ error }, { status }),
}));
const start = vi.hoisted(() => ({ checkStartWithAgent: vi.fn(), checkRepairSource: vi.fn() }));
vi.mock("@/lib/repairs/start", () => start);

import {
  originalCaseJsonl,
  originalCaseSha256,
  REPAIR_START_BODY_MAX_BYTES,
  REPAIR_START_MIN_RETENTION_MS,
  RepairAttemptInputV1Schema,
  RepairEvidenceError,
  repairInputFromCheck,
} from "@traceroot/core/repair-attempts";
import { Role } from "@traceroot/core";
import {
  BASE_SHA,
  ORIGINAL_CASE,
  prepareBody,
  readyCheck,
  startBody,
} from "@/lib/repairs/__tests__/fixtures";
import { POST as START } from "./route";
import { POST as PREPARE } from "./prepare/route";
import { POST as CANCEL } from "./[attemptId]/cancel/route";

const params = { params: Promise.resolve({ projectId: "proj-1" }) };
const cancelParams = (attemptId = "att_1") => ({
  params: Promise.resolve({ projectId: "proj-1", attemptId }),
});
/** A string is sent as written, so a test controls how its numbers are spelled. */
const post = (body: unknown) =>
  new Request("http://localhost/api/projects/proj-1/repair-attempts", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  }) as never;

function member(role: string, workspaceId = "ws-1") {
  auth.requireProjectAccess.mockResolvedValue({
    project: { id: "proj-1", workspaceId, name: "p" },
    membership: { workspaceId, userId: "user-1", role },
  });
}

const ATTEMPT = { id: "att_1", projectId: "proj-1", state: "pending" };
/** The stored attempt a first `startBody()` created. */
const STORED = {
  ...ATTEMPT,
  sessionId: null,
  inputVersion: 1,
  input: repairInputFromCheck({
    source: startBody().source,
    check: readyCheck(),
    originalCase: ORIGINAL_CASE,
  }),
};

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "true");
  vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "proj-1");
  auth.requireAuth.mockReset().mockResolvedValue({ user: { id: "user-1" } });
  auth.requireProjectAccess.mockReset();
  member("MEMBER");
  core.prisma.project.findUnique.mockReset().mockResolvedValue({ traceTtlDays: null });
  start.checkRepairSource
    .mockReset()
    .mockResolvedValue({ ok: true, traceStartTime: new Date("2026-11-02T08:30:00Z") });
  start.checkStartWithAgent.mockReset().mockResolvedValue({ kind: "check", check: readyCheck() });
  repair.createRepairAttempt
    .mockReset()
    .mockResolvedValue({ ok: true, created: true, attempt: ATTEMPT });
  repair.findRepairAttemptByKey.mockReset().mockResolvedValue(null);
  repair.writeRepairEvidence.mockReset().mockResolvedValue({ created: true });
  repair.requestRepairAttemptCancel.mockReset().mockResolvedValue({ ok: true, state: "blocked" });
});

const routes = [
  ["prepare", () => PREPARE(post(prepareBody()), params)],
  ["start", () => START(post(startBody()), params)],
  ["cancel", () => CANCEL({} as never, cancelParams())],
] as const;

describe.each(routes)("the %s route's gates", (_name, call) => {
  it("asks for MEMBER or above, and passes a refusal through", async () => {
    auth.requireProjectAccess.mockResolvedValue({
      error: Response.json({ error: "Insufficient permissions" }, { status: 403 }),
    });
    const res = await call();
    expect(res.status).toBe(403);
    expect(auth.requireProjectAccess).toHaveBeenCalledWith("user-1", "proj-1", Role.MEMBER);
    expect(start.checkStartWithAgent).not.toHaveBeenCalled();
    expect(repair.createRepairAttempt).not.toHaveBeenCalled();
    expect(repair.requestRepairAttemptCancel).not.toHaveBeenCalled();
  });

  it("passes a cross-project or soft-deleted project 404 through", async () => {
    auth.requireProjectAccess.mockResolvedValue({
      error: Response.json({ error: "Project not found" }, { status: 404 }),
    });
    expect((await call()).status).toBe(404);
  });

  it("refuses demo viewers", async () => {
    vi.stubEnv("DEMO_WORKSPACE_ID", "ws-demo");
    member("MEMBER", "ws-demo");
    const res = await call();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Not available in the demo workspace" });
  });

  it("is refused while repairs are off for the project", async () => {
    vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "another-project");
    const res = await call();
    expect(res.status).toBe(403);
    vi.stubEnv("REPAIR_ATTEMPTS_PROJECT_IDS", "proj-1");
    vi.stubEnv("REPAIR_ATTEMPTS_ENABLED", "false");
    expect((await call()).status).toBe(403);
    expect(start.checkStartWithAgent).not.toHaveBeenCalled();
    expect(repair.requestRepairAttemptCancel).not.toHaveBeenCalled();
  });

  it("passes an unauthenticated 401 through", async () => {
    auth.requireAuth.mockResolvedValue({
      error: Response.json({ error: "Unauthorized" }, { status: 401 }),
    });
    expect((await call()).status).toBe(401);
  });
});

describe("prepare", () => {
  it("answers the pins and what the member must confirm, creating nothing", async () => {
    const res = await PREPARE(post(prepareBody()), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    const check = readyCheck();
    expect(body).toMatchObject({
      status: "ready",
      recipe: check.recipe,
      reviewedBaseline: check.reviewedBaseline,
      originalCase: { caseId: ORIGINAL_CASE.id, casesSha256: originalCaseSha256(ORIGINAL_CASE) },
      confirm: { baseSha: BASE_SHA, lastChangedCommit: check.reviewedBaseline.lastChangedCommit },
    });
    expect(start.checkStartWithAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-1",
        userId: "user-1",
        workspaceId: "ws-1",
        request: { repository: prepareBody().repository, baseSha: null, expect: null },
      }),
    );
    expect(repair.createRepairAttempt).not.toHaveBeenCalled();
    expect(repair.writeRepairEvidence).not.toHaveBeenCalled();
  });

  it("answers blocked with the agent's reason", async () => {
    start.checkStartWithAgent.mockResolvedValue({
      kind: "check",
      check: { status: "blocked", reason: "workflow_gate_matrix", detail: "matrix" },
    });
    const res = await PREPARE(post(prepareBody()), params);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      status: "blocked",
      reason: "workflow_gate_matrix",
      detail: "matrix",
    });
  });

  it("is unavailable, not a fallback, when the agent cannot do repairs", async () => {
    start.checkStartWithAgent.mockResolvedValue({
      kind: "unavailable",
      reason: "agent_unsupported",
      detail: "old agent",
    });
    const res = await PREPARE(post(prepareBody()), params);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "unavailable", reason: "agent_unsupported" });
    const outage = { kind: "unavailable", reason: "agent_unavailable", detail: "unreachable" };
    start.checkStartWithAgent.mockResolvedValue(outage);
    const later = await PREPARE(post(prepareBody()), params);
    expect(later.status).toBe(503);
    expect(await later.json()).toMatchObject({ reason: "agent_unavailable" });
  });

  it("refuses an invalid case and a missing finding", async () => {
    const empty = { ...prepareBody(), originalCase: { ...ORIGINAL_CASE, expected: {} } };
    expect((await PREPARE(post(empty), params)).status).toBe(400);
    start.checkRepairSource.mockResolvedValue({
      ok: false,
      status: 404,
      error: "Finding not found on this trace",
    });
    expect((await PREPARE(post(prepareBody()), params)).status).toBe(404);
    expect(start.checkStartWithAgent).not.toHaveBeenCalled();
  });
});

describe("start", () => {
  it("re-checks at the confirmed commit, creates the attempt and retains the case", async () => {
    const res = await START(post(startBody()), params);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      attempt: {
        attemptId: "att_1",
        state: "pending",
        statusPath: "/api/projects/proj-1/repair-attempts/att_1",
      },
      created: true,
    });
    expect(start.checkStartWithAgent.mock.calls[0][0].request).toEqual({
      repository: prepareBody().repository,
      baseSha: BASE_SHA,
      expect: null,
    });
    const [db, create] = repair.createRepairAttempt.mock.calls[0];
    expect(db).toBe(core.prisma);
    expect(create.initiatorUserId).toBe("user-1");
    // The trace's start comes from the backend's trace read, never from the request.
    expect(create.sourceTraceStartTime).toEqual(new Date("2026-11-02T08:30:00Z"));
    expect(start.checkRepairSource).toHaveBeenCalledWith("proj-1", startBody().source);
    const input = RepairAttemptInputV1Schema.parse(create.request.input);
    expect(input.reviewedBaseline.confirmed).toBe(true);
    expect(input.recipe).toEqual(readyCheck().recipe);
    expect(input.originalAssertion.casesSha256).toBe(originalCaseSha256(ORIGINAL_CASE));
    expect(repair.writeRepairEvidence).toHaveBeenCalledWith({
      projectId: "proj-1",
      attemptId: "att_1",
      kind: "original_case",
      body: originalCaseJsonl(ORIGINAL_CASE),
    });
  });

  it("refuses when the baseline changed since the member confirmed it", async () => {
    const res = await START(
      post(startBody({ confirm: { ...startBody().confirm, baselineRunSha256: "0".repeat(64) } })),
      params,
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: "confirmation_stale" });
    expect(repair.createRepairAttempt).not.toHaveBeenCalled();
  });

  it("refuses a start the check now blocks, and an unconfirmed one", async () => {
    start.checkStartWithAgent.mockResolvedValue({
      kind: "check",
      check: { status: "blocked", reason: "harness_not_allowlisted", detail: "x" },
    });
    expect((await START(post(startBody()), params)).status).toBe(422);
    const { confirm: _c, ...unconfirmed } = startBody();
    expect((await START(post(unconfirmed), params)).status).toBe(400);
    expect(repair.createRepairAttempt).not.toHaveBeenCalled();
  });

  it("answers a repeated start from its stored attempt, without checking again", async () => {
    repair.findRepairAttemptByKey.mockResolvedValue(STORED);
    // What the first start passed may have changed since: the trace, the check, the agent.
    start.checkRepairSource.mockResolvedValue({ ok: false, status: 404, error: "Trace not found" });
    start.checkStartWithAgent.mockResolvedValue({ kind: "unavailable", detail: "down" });
    const res = await START(post(startBody()), params);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ created: false, attempt: { attemptId: "att_1" } });
    expect(repair.findRepairAttemptByKey).toHaveBeenCalledWith(core.prisma, {
      projectId: "proj-1",
      initiatorUserId: "user-1",
      idempotencyKey: "start-1",
    });
    // The same case again: it completes a start whose case was not stored.
    expect(repair.writeRepairEvidence).toHaveBeenCalledTimes(1);
    expect(start.checkRepairSource).not.toHaveBeenCalled();
    expect(start.checkStartWithAgent).not.toHaveBeenCalled();
    expect(repair.createRepairAttempt).not.toHaveBeenCalled();
  });

  it("refuses a key its member already used for a different start", async () => {
    repair.findRepairAttemptByKey.mockResolvedValue(STORED);
    const other = { ...startBody(), originalCase: { ...ORIGINAL_CASE, input: "another" } };
    const res = await START(post(other), params);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "This idempotency key was used for a different start",
    });
    expect(repair.writeRepairEvidence).not.toHaveBeenCalled();
  });

  it("returns the attempt a concurrent start with the same key created first", async () => {
    repair.createRepairAttempt.mockResolvedValue({ ok: true, created: false, attempt: ATTEMPT });
    const res = await START(post(startBody()), params);
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({ created: false, attempt: { attemptId: "att_1" } });
    expect(repair.writeRepairEvidence).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["idempotency_conflict", 409],
    ["forbidden", 403],
    ["session_not_found", 404],
    ["signal_not_found", 404],
  ])("maps a %s create refusal to %i", async (reason, status) => {
    repair.createRepairAttempt.mockResolvedValue({ ok: false, reason });
    expect((await START(post(startBody()), params)).status).toBe(status);
  });

  it("maps a missing project to 404 and an invalid input to 400 with its issues", async () => {
    repair.createRepairAttempt.mockResolvedValue({ ok: false, reason: "project_not_found" });
    expect((await START(post(startBody()), params)).status).toBe(404);
    repair.createRepairAttempt.mockResolvedValue({
      ok: false,
      reason: "invalid_request",
      issues: ["input.recipe: invalid"],
    });
    const res = await START(post(startBody()), params);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ issues: ["input.recipe: invalid"] });
    expect(repair.writeRepairEvidence).not.toHaveBeenCalled();
  });

  it("is unavailable, not a fallback, when the agent cannot do repairs", async () => {
    start.checkStartWithAgent.mockResolvedValue({
      kind: "unavailable",
      reason: "agent_unsupported",
      detail: "old agent",
    });
    const res = await START(post(startBody()), params);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ status: "unavailable", reason: "agent_unsupported" });
    expect(repair.createRepairAttempt).not.toHaveBeenCalled();
  });

  it("tells the member to start again when the case could not be retained", async () => {
    repair.writeRepairEvidence.mockRejectedValue(new Error("storage down"));
    const res = await START(post(startBody()), params);
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ attempt: { attemptId: "att_1" } });
  });

  it.each(["blocked", "expired", "interrupted", "not_reproduced"])(
    "answers a repeated start whose attempt is %s with its state, and a new start to make",
    async (state) => {
      repair.findRepairAttemptByKey.mockResolvedValue({ ...STORED, state });
      const res = await START(post(startBody()), params);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toMatchObject({
        reason: "attempt_ended",
        attempt: { attemptId: "att_1", state },
      });
      expect(body.error).toMatch(/start a new attempt/);
      expect(repair.writeRepairEvidence).not.toHaveBeenCalled();
    },
  );

  it.each([
    [410, "attempt_ended", /is expired; start a new attempt/],
    [409, "original_case_conflict", /already holds a different original case/],
  ])(
    "says why a %i kept a repeated start's case from being stored",
    async (status, reason, text) => {
      repair.findRepairAttemptByKey.mockResolvedValue(STORED);
      repair.writeRepairEvidence.mockRejectedValue(new RepairEvidenceError(status, "refused"));
      const res = await START(post(startBody()), params);
      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body).toMatchObject({ reason, attempt: { attemptId: "att_1" } });
      expect(body.error).toMatch(text);
    },
  );
});

describe.each([
  ["prepare", (body: unknown) => PREPARE(post(body), params), () => prepareBody()],
  ["start", (body: unknown) => START(post(body), params), () => startBody()],
] as const)("%s refusals before the agent is asked", (_name, call, body) => {
  it("refuses a trace already past the project's trace retention, before the agent is asked", async () => {
    core.prisma.project.findUnique.mockResolvedValue({ traceTtlDays: 7 });
    start.checkRepairSource.mockResolvedValue({
      ok: true,
      traceStartTime: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
    });
    const res = await call(body());
    expect(res.status).toBe(410);
    expect(await res.json()).toMatchObject({ reason: "trace_expired" });
    expect(start.checkStartWithAgent).not.toHaveBeenCalled();
    expect(repair.createRepairAttempt).not.toHaveBeenCalled();
    // Nor one that reaches its end before a reproduction could finish.
    start.checkRepairSource.mockResolvedValue({
      ok: true,
      traceStartTime: new Date(
        Date.now() - 7 * 24 * 60 * 60 * 1000 + REPAIR_START_MIN_RETENTION_MS - 60_000,
      ),
    });
    expect(await (await call(body())).json()).toMatchObject({ reason: "trace_expired" });
    expect(start.checkStartWithAgent).not.toHaveBeenCalled();
    // Within the retention, the start goes on.
    start.checkRepairSource.mockResolvedValue({
      ok: true,
      traceStartTime: new Date(Date.now() - 6 * 24 * 60 * 60 * 1000),
    });
    expect((await call(body())).status).toBeLessThan(300);
  });

  it("refuses a case number a JSON reader rounds, naming where it is", async () => {
    const originalCase = { ...ORIGINAL_CASE, input: { user: { id: "ID" } } };
    const sent = JSON.stringify({ ...body(), originalCase }).replace('"ID"', "9007199254740993");
    const res = await call(sent);
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([
      expect.stringMatching(/^originalCase\.input\.user\.id: .* as a string$/),
    ]);
    expect(start.checkRepairSource).not.toHaveBeenCalled();
  });

  it("refuses case text the harness cannot read, naming where it is", async () => {
    const originalCase = { ...ORIGINAL_CASE, input: { user: { name: "half \ud800" } } };
    const res = await call({ ...body(), originalCase });
    expect(res.status).toBe(400);
    expect((await res.json()).issues).toEqual([
      expect.stringMatching(/^originalCase\.input\.user\.name: .*unpaired surrogate$/),
    ]);
    expect(start.checkRepairSource).not.toHaveBeenCalled();
  });

  it("refuses a body over the size bound with 413", async () => {
    const huge = {
      ...body(),
      originalCase: { ...ORIGINAL_CASE, input: { text: "x".repeat(REPAIR_START_BODY_MAX_BYTES) } },
    };
    const res = await call(huge);
    expect(res.status).toBe(413);
    expect(start.checkRepairSource).not.toHaveBeenCalled();
    expect(start.checkStartWithAgent).not.toHaveBeenCalled();
  });

  it("answers 502 when the trace cannot be checked", async () => {
    start.checkRepairSource.mockResolvedValue({
      ok: false,
      status: 502,
      error: "Could not check the trace",
    });
    const res = await call(body());
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "Could not check the trace" });
    expect(start.checkStartWithAgent).not.toHaveBeenCalled();
    expect(repair.createRepairAttempt).not.toHaveBeenCalled();
  });
});

describe("cancel", () => {
  it("blocks a pending attempt and marks a running one", async () => {
    let res = await CANCEL({} as never, cancelParams());
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ state: "blocked" });
    expect(repair.requestRepairAttemptCancel).toHaveBeenCalledWith(core.prisma, {
      projectId: "proj-1",
      attemptId: "att_1",
      userId: "user-1",
    });
    repair.requestRepairAttemptCancel.mockResolvedValue({ ok: true, state: "cancelling" });
    res = await CANCEL({} as never, cancelParams());
    expect(await res.json()).toEqual({ state: "cancelling" });
  });

  it("answers 404 for another project's attempt and 409 when there is nothing to cancel", async () => {
    repair.requestRepairAttemptCancel.mockResolvedValue({ ok: false, reason: "not_found" });
    expect((await CANCEL({} as never, cancelParams())).status).toBe(404);
    repair.requestRepairAttemptCancel.mockResolvedValue({ ok: false, reason: "not_cancellable" });
    expect((await CANCEL({} as never, cancelParams())).status).toBe(409);
    expect((await CANCEL({} as never, cancelParams(".."))).status).toBe(400);
  });
});
