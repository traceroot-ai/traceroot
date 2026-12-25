/**
 * The agent's repair routes behind the real internal-credential middleware: who may
 * call them, and that a reproduction runs only for the worker holding the attempt's
 * live lease at the row version it claimed. The reproduction itself is stubbed here;
 * repair/__tests__/reproduce.test.ts runs it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { INTERNAL_SECRET_HEADER, SYSTEM_CALL_HEADER } from "@traceroot/core/agent-service";
import {
  agentSupportsRepair,
  RepairReproduceAnswerSchema,
  RepairStartCheckSchema,
} from "@traceroot/core/repair-attempts";
import { requireInternalSecret } from "../internal-auth.js";
import {
  createRepairRoute,
  stopRepairReproductions,
  type RepairRouteDeps,
} from "../repair-route.js";
import type { ReproduceResult } from "../repair/reproduce.js";
import { fakeGithub } from "../repair/__tests__/fake-github.js";
import { validInputForTests } from "./repair-route-fixtures.js";

const SECRET = "route-test-secret-0123456789abcdef";
const ENABLED = { REPAIR_ATTEMPTS_ENABLED: "true", REPAIR_ATTEMPTS_PROJECT_IDS: "proj_1" };
/** What an agent needs to create repair sandboxes. */
const SANDBOXES = { SANDBOX_PROVIDER: "daytona", REPAIR_DEPLOYMENT_ID: "route-test" };
const FUTURE = new Date(Date.now() + 10 * 60_000);

function attemptRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "att_1",
    state: "reproducing",
    rowVersion: 1,
    leaseOwner: "worker:a",
    leaseExpiresAt: FUTURE,
    input: validInputForTests(),
    inputVersion: 1,
    project: { workspaceId: "ws_1" },
    ...overrides,
  };
}

const REPRODUCED: ReproduceResult = {
  outcome: "reproduced",
  reason: null,
  detail: "The original case fails at the base commit",
  evidence: {
    reproduction_run: { sha256: "a".repeat(64), sizeBytes: 10 },
    reproduction_cases: { sha256: "b".repeat(64), sizeBytes: 20 },
    reproduction_output: { sha256: "c".repeat(64), sizeBytes: 30 },
  },
};

let row: Record<string, unknown> | null;
let reproduce: ReturnType<typeof vi.fn>;
let env: Record<string, string>;
/** Whether proj_1 is soft-deleted: a query that asks for live projects does not find it. */
let projectDeleted: boolean;

function app(overrides: Partial<RepairRouteDeps> = {}) {
  const github = fakeGithub();
  const deps: RepairRouteDeps = {
    db: {
      project: {
        findFirst: vi.fn(async ({ where }: { where: { id: string; deleteTime?: null } }) =>
          where.id === "proj_1" && !(projectDeleted && where.deleteTime === null)
            ? { workspaceId: "ws_1" }
            : null,
        ),
      },
      repairAttempt: {
        findFirst: vi.fn(
          async ({
            where,
          }: {
            where: { id: string; projectId: string; project?: { deleteTime?: null } };
          }) =>
            row &&
            where.projectId === "proj_1" &&
            where.id === row.id &&
            !(projectDeleted && where.project?.deleteTime === null)
              ? row
              : null,
        ),
      },
    } as never,
    tokens: () => github.tokens,
    fetch: github.fetch,
    reproduceDeps: () => ({}) as never,
    reproduce: reproduce as never,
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
    rowVersion: 1,
    deadlineMs: 60_000,
    ...over,
  });
const post = (
  hono: Hono,
  path: string,
  init: { headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
) =>
  hono.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(init.headers ?? system) },
    body: init.body ?? body(),
    signal: init.signal,
  });
const REPRODUCE = "/api/v1/projects/proj_1/repair-attempts/att_1/reproduce";

beforeEach(() => {
  vi.stubEnv("INTERNAL_API_SECRET", SECRET);
  row = attemptRow();
  projectDeleted = false;
  reproduce = vi.fn(async () => REPRODUCED);
  env = { ...ENABLED, ...SANDBOXES };
});
afterEach(() => vi.unstubAllEnvs());

describe("repair capabilities", () => {
  it("advertise this protocol's check and reproduce operations", async () => {
    const res = await app().request("/api/v1/repair/capabilities", {
      headers: { [INTERNAL_SECRET_HEADER]: SECRET },
    });
    expect(res.status).toBe(200);
    const caps = await res.json();
    expect(agentSupportsRepair(caps, "reproduce")).toBe(true);
    expect(agentSupportsRepair(caps, "check")).toBe(true);
    expect(caps.repair.toolchain).toEqual({ cli: "0.10.0", sdk: "0.8.3", tsx: "4.21.0" });
  });
});

describe("a reproduction request", () => {
  it("runs for the lease holder and answers for exactly that attempt, project and lease", async () => {
    const res = await post(app(), REPRODUCE);
    expect(res.status).toBe(200);
    const answer = RepairReproduceAnswerSchema.parse(await res.json());
    expect(answer).toMatchObject({
      attemptId: "att_1",
      projectId: "proj_1",
      leaseOwner: "worker:a",
      rowVersion: 1,
      outcome: "reproduced",
      evidence: REPRODUCED.evidence,
    });
    expect(reproduce).toHaveBeenCalledTimes(1);
    expect(reproduce.mock.calls[0][0]).toMatchObject({ projectId: "proj_1", attemptId: "att_1" });
  });

  it.each([
    ["no credential", { [SYSTEM_CALL_HEADER]: "1" }, 403],
    [
      "a forged credential",
      { [INTERNAL_SECRET_HEADER]: "not-the-secret", [SYSTEM_CALL_HEADER]: "1" },
      403,
    ],
    [
      "a user instead of the platform",
      { [INTERNAL_SECRET_HEADER]: SECRET, "x-user-id": "u1" },
      400,
    ],
  ])("is refused with %s", async (_label, headers, status) => {
    const res = await post(app(), REPRODUCE, { headers: headers as Record<string, string> });
    expect(res.status).toBe(status);
    expect(reproduce).not.toHaveBeenCalled();
  });

  it("is refused for another project's attempt as if it did not exist", async () => {
    const res = await post(app(), "/api/v1/projects/proj_2/repair-attempts/att_1/reproduce");
    expect(res.status).toBe(404);
    expect(reproduce).not.toHaveBeenCalled();
  });

  it("is refused for an attempt of a deleted project as if it did not exist", async () => {
    projectDeleted = true;
    expect((await post(app(), REPRODUCE)).status).toBe(404);
    expect(reproduce).not.toHaveBeenCalled();
  });

  it.each([
    ["still pending", { state: "pending" }],
    ["already reproduced", { state: "reproduced" }],
    ["at another row version", { rowVersion: 2 }],
    ["held by another worker", { leaseOwner: "worker:b" }],
    ["whose lease expired", { leaseExpiresAt: new Date(Date.now() - 1000) }],
  ])("is refused, out of order, for an attempt %s", async (_label, change) => {
    row = attemptRow(change);
    const res = await post(app(), REPRODUCE);
    expect(res.status).toBe(409);
    expect(reproduce).not.toHaveBeenCalled();
  });

  it.each([
    ["another protocol", { protocol: 2 }],
    ["no lease owner", { leaseOwner: undefined }],
    ["an unbounded deadline", { deadlineMs: 10 * 60 * 60 * 1000 }],
    ["an unknown field", { extra: true }],
  ])("is refused with %s", async (_label, over) => {
    const res = await post(app(), REPRODUCE, { body: body(over) });
    expect(res.status).toBe(400);
    expect(reproduce).not.toHaveBeenCalled();
  });

  it("answers blocked, without running, when repairs are off for the project", async () => {
    env = { REPAIR_ATTEMPTS_ENABLED: "true", REPAIR_ATTEMPTS_PROJECT_IDS: "other" };
    const answer = await (await post(app(), REPRODUCE)).json();
    expect(answer).toMatchObject({ outcome: "blocked", reason: "repairs_disabled" });
    expect(reproduce).not.toHaveBeenCalled();
  });

  it("answers blocked for an input version this agent cannot read", async () => {
    row = attemptRow({ inputVersion: 2, input: { version: 2 } });
    const answer = await (await post(app(), REPRODUCE)).json();
    expect(answer).toMatchObject({ outcome: "blocked", reason: "input_unsupported" });
  });

  it("refuses a duplicate request while the first is still running", async () => {
    let release!: () => void;
    reproduce = vi.fn(async () => REPRODUCED);
    reproduce.mockImplementationOnce(
      () => new Promise<ReproduceResult>((resolve) => (release = () => resolve(REPRODUCED))),
    );
    const hono = app();
    const first = post(hono, REPRODUCE);
    await vi.waitFor(() => expect(reproduce).toHaveBeenCalledTimes(1));
    const second = await post(hono, REPRODUCE);
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    // Once finished, the attempt is no longer marked as running here.
    expect((await post(hono, REPRODUCE)).status).toBe(200);
  });

  it("stops the reproduction when the worker's request goes away", async () => {
    let seen: AbortSignal | undefined;
    reproduce = vi.fn(
      (_a: unknown, _d: unknown, options: { signal: AbortSignal }) =>
        new Promise<ReproduceResult>((resolve) => {
          seen = options.signal;
          options.signal.addEventListener("abort", () =>
            resolve({ ...REPRODUCED, outcome: "blocked", reason: "cancelled" }),
          );
        }),
    );
    const controller = new AbortController();
    const pending = Promise.resolve(post(app(), REPRODUCE, { signal: controller.signal })).catch(
      () => null,
    );
    await vi.waitFor(() => expect(seen).toBeDefined());
    controller.abort();
    await pending;
    expect(seen!.aborted).toBe(true);
  });

  it("is stopped by the agent's shutdown, which waits for its sandbox to go", async () => {
    let destroyed = false;
    reproduce = vi.fn(
      (_a: unknown, _d: unknown, options: { signal: AbortSignal }) =>
        new Promise<ReproduceResult>((resolve) => {
          options.signal.addEventListener("abort", () =>
            // The reproduction returns once its sandbox is destroyed.
            setTimeout(() => {
              destroyed = true;
              resolve({ ...REPRODUCED, outcome: "blocked", reason: "cancelled" });
            }, 20),
          );
        }),
    );
    const pending = post(app(), REPRODUCE);
    await vi.waitFor(() => expect(reproduce).toHaveBeenCalledTimes(1));
    await stopRepairReproductions();
    expect(destroyed).toBe(true);
    const answer = RepairReproduceAnswerSchema.parse(await (await pending).json());
    // Not "cancelled": the worker would record that as a member's cancel.
    expect(answer).toMatchObject({ outcome: "blocked", reason: "agent_stopped" });
    // Nothing is left running to stop.
    await stopRepairReproductions();
  });

  it("bounds the answer's detail", async () => {
    reproduce = vi.fn(async () => ({
      ...REPRODUCED,
      outcome: "blocked" as const,
      reason: "install_failed",
      detail: `npm ci exited with 1: ${"x".repeat(5000)}`,
    }));
    const res = await post(app(), REPRODUCE);
    const answer = RepairReproduceAnswerSchema.parse(await res.json());
    expect(answer.detail).toHaveLength(2000);
    expect(answer.detail.startsWith("npm ci exited with 1: ")).toBe(true);
    expect(answer.detail.endsWith("...")).toBe(true);
  });

  it("answers blocked when the reproduction throws", async () => {
    reproduce = vi.fn(async () => {
      throw new Error("boom");
    });
    const answer = await (await post(app(), REPRODUCE)).json();
    expect(answer).toMatchObject({ outcome: "blocked", reason: "agent_error" });
  });
});

describe("the start check route", () => {
  const CHECK = "/api/v1/projects/proj_1/repair/check";
  const request = JSON.stringify({
    repository: { owner: "acme", name: "support-agent", baseRef: "main" },
    baseSha: null,
    expect: null,
  });
  const user = { [INTERNAL_SECRET_HEADER]: SECRET, "x-user-id": "u1" };

  it("answers the pins without the baseline bytes", async () => {
    const res = await post(app(), CHECK, { headers: user, body: request });
    expect(res.status).toBe(200);
    const answer = await res.json();
    expect(RepairStartCheckSchema.parse(answer)).toMatchObject({ status: "ready" });
    expect(answer).not.toHaveProperty("baselineFiles");
  });

  it.each([
    ["no deployment id", { SANDBOX_PROVIDER: "daytona" }],
    ["a malformed deployment id", { SANDBOX_PROVIDER: "daytona", REPAIR_DEPLOYMENT_ID: "a b" }],
    ["the Docker provider", { REPAIR_DEPLOYMENT_ID: "route-test" }],
    ["another provider", { SANDBOX_PROVIDER: "smol", REPAIR_DEPLOYMENT_ID: "route-test" }],
  ])("is blocked before any GitHub read on an agent with %s", async (_label, sandboxes) => {
    env = { ...ENABLED, ...sandboxes };
    const github = fakeGithub();
    const hono = app({ tokens: () => github.tokens, fetch: github.fetch });
    const res = await post(hono, CHECK, { headers: user, body: request });
    expect(res.status).toBe(200);
    expect(RepairStartCheckSchema.parse(await res.json())).toMatchObject({
      status: "blocked",
      reason: "unsupported",
    });
    expect(github.calls).toHaveLength(0);
  });

  it("is refused when repairs are off, for a missing or deleted project, and for a bad body", async () => {
    env = {};
    expect((await post(app(), CHECK, { headers: user, body: request })).status).toBe(403);
    env = { ...ENABLED, REPAIR_ATTEMPTS_PROJECT_IDS: "proj_1,proj_9" };
    expect(
      (await post(app(), "/api/v1/projects/proj_9/repair/check", { headers: user, body: request }))
        .status,
    ).toBe(404);
    projectDeleted = true;
    expect((await post(app(), CHECK, { headers: user, body: request })).status).toBe(404);
    projectDeleted = false;
    expect((await post(app(), CHECK, { headers: user, body: "{}" })).status).toBe(400);
    expect(
      (await post(app(), CHECK, { headers: { [INTERNAL_SECRET_HEADER]: SECRET }, body: request }))
        .status,
    ).toBe(400);
  });
});
