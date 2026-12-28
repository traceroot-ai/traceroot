/**
 * The agent's CI status route behind the real internal-credential middleware: it
 * reads only an attempt of this project that has a recorded pull request, works
 * with repairs off, passes the read-only CI token (never the publish token) and the
 * read-only start-check token to the reader, answers "unavailable" (never green)
 * when the reader fails, and reuses one attempt's answer for a short while.
 * The reader itself is stubbed; repair/__tests__/ci-status.test.ts runs it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { INTERNAL_SECRET_HEADER, SYSTEM_CALL_HEADER } from "@traceroot/core/agent-service";
import { RepairCiStatusSchema, type RepairCiStatus } from "@traceroot/core/repair-attempts";
import { requireInternalSecret } from "../internal-auth.js";
import { createRepairRoute, type RepairRouteDeps } from "../repair-route.js";
import { BaseDriftCache, type CiStatusAttempt, type CiStatusDeps } from "../repair/ci-status.js";
import { fakeGithub } from "../repair/__tests__/fake-github.js";
import { validInputForTests } from "./repair-route-fixtures.js";

const SECRET = "route-test-secret-0123456789abcdef";
const PATH = "/api/v1/projects/proj_1/repair-attempts/att_1/ci";
const COMMIT = "b".repeat(40);
const PUBLICATION = {
  version: 1,
  branch: "traceroot/repair/att_1",
  treeSha: "a".repeat(40),
  commitSha: COMMIT,
  ref: { name: "refs/heads/traceroot/repair/att_1", sha: COMMIT },
  pullRequest: {
    number: 1,
    url: "https://github.com/acme/support-agent/pull/1",
    headSha: COMMIT,
    baseRef: "main",
  },
  reconciled: [],
  updatedAt: "2026-12-27T12:00:00.000Z",
};

let row: Record<string, unknown> | null;
let ciStatus: ReturnType<typeof vi.fn>;
let publishTokens: ReturnType<typeof vi.fn>;
let ciTokens: ReturnType<typeof vi.fn>;
const ciSource = async () => ({ token: "ghs_ci_read", installationId: 1 });

function passed(attempt: CiStatusAttempt): RepairCiStatus {
  return {
    protocol: 1,
    attemptId: attempt.attemptId,
    projectId: attempt.projectId,
    state: "passed",
    required: "required",
    green: true,
    reason: null,
    detail: "passed",
    commitSha: attempt.commitSha,
    pullRequest: { ...attempt.pullRequest, state: "open", headSha: attempt.commitSha },
    check: { workflowPath: ".github/workflows/repair-gate.yml", workflowId: 7001, jobName: "gate" },
    runs: [],
    ignoredCheckRuns: 0,
    base: { pinned: attempt.input.repository.baseSha, compared: null, moved: false },
    notes: [],
    checkedAt: "2026-12-27T12:00:00.000Z",
  };
}

function app(env: Record<string, string> = {}) {
  const github = fakeGithub();
  const deps: RepairRouteDeps = {
    db: {
      project: { findFirst: vi.fn(async () => ({ workspaceId: "ws_1" })) },
      repairAttempt: {
        findFirst: vi.fn(async ({ where }: { where: { id: string; projectId: string } }) =>
          row && where.projectId === "proj_1" && where.id === row.id ? row : null,
        ),
      },
      workspaceMember: { findUnique: vi.fn(async () => null) },
    } as never,
    tokens: () => github.tokens,
    publishTokens: publishTokens as never,
    ciTokens: ciTokens as never,
    publishEvidence: () => ({ read: vi.fn() }),
    fetch: github.fetch,
    reproduceDeps: () => ({}) as never,
    verifyDeps: () => ({}) as never,
    ciStatus: ciStatus as never,
    env,
  };
  const hono = new Hono();
  hono.use("*", requireInternalSecret());
  hono.route("/", createRepairRoute(deps));
  return hono;
}

const member = { [INTERNAL_SECRET_HEADER]: SECRET, "x-user-id": "u1", "x-workspace-id": "ws_1" };
const get = (hono: Hono, headers: Record<string, string> = member) =>
  hono.request(PATH, { headers });

beforeEach(() => {
  vi.stubEnv("INTERNAL_API_SECRET", SECRET);
  row = {
    id: "att_1",
    input: validInputForTests(),
    inputVersion: 1,
    publication: PUBLICATION,
    project: { workspaceId: "ws_1" },
  };
  ciStatus = vi.fn(async (attempt: CiStatusAttempt) => passed(attempt));
  publishTokens = vi.fn(() => async () => ({ token: "ghs_publish", installationId: 1 }));
  ciTokens = vi.fn(() => ciSource);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the CI status route", () => {
  it("reads the published commit and pull request, with repairs off", async () => {
    const res = await get(app());
    expect(res.status).toBe(200);
    const answer = RepairCiStatusSchema.parse(await res.json());
    expect(answer).toMatchObject({ state: "passed", green: true, commitSha: COMMIT });
    const [attempt, deps] = ciStatus.mock.calls[0] as [CiStatusAttempt, CiStatusDeps];
    expect(attempt).toMatchObject({
      projectId: "proj_1",
      attemptId: "att_1",
      commitSha: COMMIT,
      pullRequest: { number: 1, url: PUBLICATION.pullRequest.url },
    });
    expect(ciTokens).toHaveBeenCalledWith("ws_1");
    expect(deps.tokens).toBe(ciSource);
    expect(publishTokens).not.toHaveBeenCalled();
    expect(deps.check.tokens).toBeTypeOf("function");
    expect(deps.signal).toBeInstanceOf(AbortSignal);
  });

  it("answers for the system as well as for a member", async () => {
    const res = await get(app(), { [INTERNAL_SECRET_HEADER]: SECRET, [SYSTEM_CALL_HEADER]: "1" });
    expect(res.status).toBe(200);
  });

  it("needs an identity", async () => {
    expect((await get(app(), { [INTERNAL_SECRET_HEADER]: SECRET })).status).toBe(400);
  });

  it("treats another project's attempt as missing", async () => {
    row = { ...row!, id: "att_other" };
    expect((await get(app())).status).toBe(404);
    expect(ciStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["no publication", null],
    ["a publication without its pull request", { ...PUBLICATION, pullRequest: null }],
    ["an unreadable publication", { version: 2 }],
  ])("refuses an attempt with %s", async (_label, publication) => {
    row = { ...row!, publication };
    const res = await get(app());
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: "not_published" });
    expect(ciStatus).not.toHaveBeenCalled();
  });

  it("reuses an attempt's answer for 30 seconds, sharing a read in flight", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
    const hono = app();
    const [first, second] = await Promise.all([get(hono), get(hono)]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await second.json()).toEqual(await first.json());
    expect(ciStatus).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-12-27T12:00:29Z"));
    expect((await get(hono)).status).toBe(200);
    expect(ciStatus).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date("2026-12-27T12:00:31Z"));
    expect((await get(hono)).status).toBe(200);
    expect(ciStatus).toHaveBeenCalledTimes(2);
  });

  it("keeps moved-base comparisons across answers: every read gets the process's one store", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
    const hono = app();
    expect((await get(hono)).status).toBe(200);
    vi.setSystemTime(new Date("2026-12-27T12:00:31Z"));
    expect((await get(hono)).status).toBe(200);
    expect(ciStatus).toHaveBeenCalledTimes(2);
    const stores = ciStatus.mock.calls.map(([, deps]) => (deps as CiStatusDeps).baseDrift);
    expect(stores[0]).toBeInstanceOf(BaseDriftCache);
    expect(stores[1]).toBe(stores[0]);
  });

  it("reads again for a new published commit, and never keeps a failed read", async () => {
    const hono = app();
    ciStatus.mockRejectedValueOnce(new Error("boom"));
    expect(RepairCiStatusSchema.parse(await (await get(hono)).json()).state).toBe("unavailable");
    expect(RepairCiStatusSchema.parse(await (await get(hono)).json()).state).toBe("passed");
    expect(ciStatus).toHaveBeenCalledTimes(2);
    const moved = "c".repeat(40);
    row = {
      ...row!,
      publication: {
        ...PUBLICATION,
        commitSha: moved,
        ref: { ...PUBLICATION.ref, sha: moved },
        pullRequest: { ...PUBLICATION.pullRequest, headSha: moved },
      },
    };
    const answer = RepairCiStatusSchema.parse(await (await get(hono)).json());
    expect(answer.commitSha).toBe(moved);
    expect(ciStatus).toHaveBeenCalledTimes(3);
  });

  it("answers unavailable, never green, when the reader fails", async () => {
    ciStatus = vi.fn(async () => {
      throw new Error("boom");
    });
    const res = await get(app());
    expect(res.status).toBe(200);
    const answer = RepairCiStatusSchema.parse(await res.json());
    expect(answer).toMatchObject({
      state: "unavailable",
      green: false,
      reason: "agent_error",
      pullRequest: { number: 1, url: PUBLICATION.pullRequest.url },
    });
  });
});
