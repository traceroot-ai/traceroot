/**
 * The agent's publish route behind the real internal-credential middleware: only
 * the worker holding the attempt's live `publishing` lease at its claimed row
 * version may publish, the rollout decides whether anything new may be written,
 * and an outcome that is not known is retried rather than blocked. The publisher
 * itself is stubbed; repair/__tests__/publish.test.ts runs it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { INTERNAL_SECRET_HEADER, SYSTEM_CALL_HEADER } from "@traceroot/core/agent-service";
import { RepairPublishAnswerSchema } from "@traceroot/core/repair-attempts";
import { requireInternalSecret } from "../internal-auth.js";
import {
  createRepairRoute,
  stopRepairReproductions,
  type RepairRouteDeps,
} from "../repair-route.js";
import type { PublishDeps, PublishOptions, PublishResult } from "../repair/publish.js";
import { fakeGithub } from "../repair/__tests__/fake-github.js";
import { validInputForTests } from "./repair-route-fixtures.js";

const SECRET = "route-test-secret-0123456789abcdef";
const ENABLED = { REPAIR_ATTEMPTS_ENABLED: "true", REPAIR_ATTEMPTS_PROJECT_IDS: "proj_1" };
const FUTURE = new Date(Date.now() + 10 * 60_000);
const PATH = "/api/v1/projects/proj_1/repair-attempts/att_1/publish";

const PUBLISHED: PublishResult = {
  outcome: "published",
  reason: null,
  detail: "Pull request #1 is open for review",
  publication: {
    version: 1,
    branch: "traceroot/repair/att_1",
    treeSha: "a".repeat(40),
    commitSha: "b".repeat(40),
    ref: { name: "refs/heads/traceroot/repair/att_1", sha: "b".repeat(40) },
    pullRequest: {
      number: 1,
      url: "https://github.com/acme/support-agent/pull/1",
      headSha: "b".repeat(40),
      baseRef: "main",
    },
    reconciled: [],
    updatedAt: "2026-12-27T12:00:00.000Z",
  },
};

function publishingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "att_1",
    state: "publishing",
    rowVersion: 6,
    leaseOwner: "worker:a",
    leaseExpiresAt: FUTURE,
    inputSha256: "c".repeat(64),
    input: validInputForTests(),
    inputVersion: 1,
    evidenceExpiredAt: null,
    approval: { version: 1, actorUserId: "u_approver" },
    publication: null,
    project: { workspaceId: "ws_1" },
    receipts: [],
    ...overrides,
  };
}

let row: Record<string, unknown> | null;
let publish: ReturnType<typeof vi.fn>;
let env: Record<string, string>;
let role: string | null;
let updateMany: ReturnType<typeof vi.fn>;
let publishTokens: ReturnType<typeof vi.fn>;

function app(overrides: Partial<RepairRouteDeps> = {}) {
  const github = fakeGithub();
  const deps: RepairRouteDeps = {
    db: {
      project: { findFirst: vi.fn(async () => ({ workspaceId: "ws_1" })) },
      repairAttempt: {
        findFirst: vi.fn(async ({ where }: { where: { id: string; projectId: string } }) =>
          row && where.projectId === "proj_1" && where.id === row.id ? row : null,
        ),
        updateMany,
      },
      workspaceMember: {
        findUnique: vi.fn(async () => (role ? { role } : null)),
      },
    } as never,
    tokens: () => github.tokens,
    publishTokens: publishTokens as never,
    ciTokens: () => async () => ({ token: "ghs_ci_read", installationId: 4242 }),
    publishEvidence: () => ({ read: vi.fn() }),
    fetch: github.fetch,
    reproduceDeps: () => ({}) as never,
    verifyDeps: () => ({}) as never,
    publish: publish as never,
    env,
    ...overrides,
  };
  const hono = new Hono();
  hono.use("*", requireInternalSecret());
  hono.route("/", createRepairRoute(deps));
  return hono;
}

const system = { [INTERNAL_SECRET_HEADER]: SECRET, [SYSTEM_CALL_HEADER]: "1" };
const body = (over: Record<string, unknown> = {}) =>
  JSON.stringify({
    protocol: 1,
    leaseOwner: "worker:a",
    rowVersion: 6,
    deadlineMs: 60_000,
    mode: "publish",
    ...over,
  });
const post = (hono: Hono, init: { headers?: Record<string, string>; body?: string } = {}) =>
  hono.request(PATH, {
    method: "POST",
    headers: { "content-type": "application/json", ...(init.headers ?? system) },
    body: init.body ?? body(),
  });

/** The deps and options the publisher was called with. */
const call = () => publish.mock.calls[0] as [Record<string, unknown>, PublishDeps, PublishOptions];

beforeEach(() => {
  vi.stubEnv("INTERNAL_API_SECRET", SECRET);
  row = publishingRow();
  publish = vi.fn(async () => PUBLISHED);
  env = { ...ENABLED };
  role = "MEMBER";
  updateMany = vi.fn(async () => ({ count: 1 }));
  publishTokens = vi.fn(() => async () => ({ token: "ghs_publish", installationId: 4242 }));
});
afterEach(() => vi.unstubAllEnvs());

describe("a publication request", () => {
  it("publishes for the lease holder and answers for exactly that attempt and lease", async () => {
    const res = await post(app());
    expect(res.status).toBe(200);
    const answer = RepairPublishAnswerSchema.parse(await res.json());
    expect(answer).toMatchObject({
      attemptId: "att_1",
      projectId: "proj_1",
      leaseOwner: "worker:a",
      rowVersion: 6,
      outcome: "published",
      publication: PUBLISHED.publication,
    });
    const [attempt, , options] = call();
    expect(attempt).toMatchObject({
      attemptId: "att_1",
      state: "publishing",
      evidenceExpired: false,
    });
    expect(options).toMatchObject({ mode: "publish", reconcileReason: undefined });
    // The publish token is asked for this attempt's workspace only.
    expect(publishTokens).toHaveBeenCalledWith("ws_1");
  });

  it("is refused without a system call, for a bad body, and for another project's attempt", async () => {
    expect((await post(app(), { headers: { [INTERNAL_SECRET_HEADER]: SECRET } })).status).toBe(400);
    expect((await post(app(), { body: body({ mode: "force" }) })).status).toBe(400);
    row = publishingRow({ id: "att_other" });
    expect((await post(app())).status).toBe(404);
    expect(publish).not.toHaveBeenCalled();
  });

  it.each([
    ["an approved attempt not yet claimed", { state: "awaiting_approval" }, {}],
    ["a published attempt", { state: "published" }, {}],
    ["another row version", {}, { rowVersion: 5 }],
    ["another lease owner", {}, { leaseOwner: "worker:b" }],
    ["an expired lease", { leaseExpiresAt: new Date(Date.now() - 1000) }, {}],
  ])("is refused for %s before anything is written", async (_label, rowOver, bodyOver) => {
    row = publishingRow(rowOver);
    expect((await post(app(), { body: body(bodyOver) })).status).toBe(409);
    expect(publish).not.toHaveBeenCalled();
  });

  it("only reconciles while repairs are off for the project, and when the worker asks", async () => {
    env = {};
    await post(app());
    expect(call()[2]).toMatchObject({
      mode: "reconcile",
      reconcileReason: { reason: "repairs_disabled" },
    });
    publish.mockClear();
    env = { ...ENABLED };
    await post(app(), { body: body({ mode: "reconcile" }) });
    expect(call()[2]).toMatchObject({
      mode: "reconcile",
      reconcileReason: { reason: "publication_expired" },
    });
  });

  it("records each step fenced by the caller's lease and row version", async () => {
    await post(app());
    const [, deps] = call();
    expect(await deps.record(PUBLISHED.publication!)).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        id: "att_1",
        projectId: "proj_1",
        state: "publishing",
        rowVersion: 6,
        leaseOwner: "worker:a",
      }),
      data: { publication: PUBLISHED.publication },
    });
    updateMany.mockResolvedValueOnce({ count: 0 });
    expect(await deps.record(PUBLISHED.publication!)).toBe(false);
  });

  it("checks the approver's access as it is now: a viewer, a non-member or a demo visitor has none", async () => {
    await post(app());
    const [, deps] = call();
    expect(await deps.approverHasAccess("u_approver")).toBe(true);
    role = "VIEWER";
    expect(await deps.approverHasAccess("u_approver")).toBe(false);
    role = null;
    expect(await deps.approverHasAccess("u_approver")).toBe(false);
    role = "MEMBER";
    env.DEMO_WORKSPACE_ID = "ws_1";
    expect(await deps.approverHasAccess("u_approver")).toBe(false);
    role = "ADMIN";
    expect(await deps.approverHasAccess("u_approver")).toBe(true);
  });

  it("gives the publisher an authority that sees a lost lease", async () => {
    const seen: Array<string | null> = [];
    publish = vi.fn(async (_a, _d, options: PublishOptions) => {
      seen.push(await options.authority());
      row = publishingRow({ leaseOwner: "worker:b" });
      seen.push(await options.authority());
      row = publishingRow({ rowVersion: 7 });
      seen.push(await options.authority());
      row = publishingRow({ state: "blocked" });
      seen.push(await options.authority());
      return PUBLISHED;
    });
    await post(app());
    expect(seen).toEqual([null, "lease_lost", "lease_lost", "lease_lost"]);
  });

  it("answers retry, never blocked, when the publisher fails or the agent stops", async () => {
    publish = vi.fn(async () => {
      throw new Error("boom");
    });
    expect(await (await post(app())).json()).toMatchObject({
      outcome: "retry",
      reason: "agent_error",
    });

    publish = vi.fn(
      (_a: unknown, _d: unknown, options: PublishOptions) =>
        new Promise((resolve) => {
          options.signal!.addEventListener("abort", () =>
            resolve({ ...PUBLISHED, outcome: "retry", reason: "stopped" }),
          );
        }),
    );
    const pending = post(app());
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
    await stopRepairReproductions();
    expect(await (await pending).json()).toMatchObject({
      outcome: "retry",
      reason: "agent_stopped",
    });
  });

  it("refuses a second request while the first runs", async () => {
    let release!: () => void;
    publish = vi.fn(() => new Promise((resolve) => (release = () => resolve(PUBLISHED))));
    const hono = app();
    const first = post(hono);
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect((await post(hono)).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
  });
});
