/**
 * Repair attempts against a real Postgres with the migrations applied: creation and
 * its idempotency, compare-and-set transitions and leases under concurrency, project
 * soft deletion and the workspace cascade. Skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter @traceroot/core test repair-attempts.db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { APPROVAL_REQUIRED_EVIDENCE, type RepairAttemptState } from "../contracts.ts";
import {
  claimRepairAttemptLease,
  createRepairAttempt,
  findRepairAttemptByKey,
  INTERRUPTIBLE_REPAIR_STATES,
  interruptExpiredRepairAttempt,
  listExpiredRepairLeases,
  renewRepairAttemptLease,
  transitionRepairAttempt,
} from "../writes.ts";
import { getRepairAttempt } from "../queries.ts";
import { approveRepairAttempt } from "../approval.ts";
import { recordRepairPublication, repairPublicationBranch } from "../publication.ts";
import { validCreateRequest, validInput } from "./fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2, 8);
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (null as never);

const ids = {
  workspace: `w_repair_${suffix}`,
  otherWorkspace: `w_repair_other_${suffix}`,
  project: `p_repair_${suffix}`,
  otherProject: `p_repair_b_${suffix}`,
  member: `u_member_${suffix}`,
  viewer: `u_viewer_${suffix}`,
  outsider: `u_outsider_${suffix}`,
  session: `s_repair_${suffix}`,
  viewerSession: `s_viewer_${suffix}`,
  otherSession: `s_other_${suffix}`,
  signal: `sig_repair_${suffix}`,
  otherSignal: `sig_other_${suffix}`,
};
const NOW = new Date("2026-12-10T12:00:00Z");
const MINUTE = 60_000;
let keyCounter = 0;
const nextKey = () => `key-${suffix}-${++keyCounter}`;

async function newAttempt(projectId = ids.project) {
  const result = await createRepairAttempt(db, {
    projectId,
    initiatorUserId: ids.member,
    sourceTraceStartTime: NOW,
    request: validCreateRequest({ idempotencyKey: nextKey() }),
    now: NOW,
  });
  if (!result.ok) throw new Error(`create failed: ${result.reason}`);
  return result.attempt;
}

/** Walk an attempt to a state through the real transitions. */
async function advance(attemptId: string, to: RepairAttemptState, projectId = ids.project) {
  const path: Array<[RepairAttemptState, "claim" | "move"]> = [
    ["reproducing", "claim"],
    ["reproduced", "move"],
    ["verifying", "claim"],
    ["verified", "move"],
    ["awaiting_approval", "move"],
  ];
  let attempt = await db.repairAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  for (const [state, how] of path) {
    const result =
      how === "claim"
        ? await claimRepairAttemptLease(db, {
            projectId,
            attemptId,
            expectedRowVersion: attempt.rowVersion,
            to: state as "reproducing" | "verifying",
            owner: "worker-a",
            ttlMs: 10 * MINUTE,
            now: NOW,
          })
        : await transitionRepairAttempt(db, {
            projectId,
            attemptId,
            expectedRowVersion: attempt.rowVersion,
            to: state,
            leaseOwner: "worker-a",
            now: NOW,
          });
    if (!result.ok) throw new Error(`advance to ${state} failed: ${result.reason}`);
    attempt = result.attempt;
    if (state === to) return attempt;
  }
  throw new Error(`cannot advance to ${to}`);
}

async function addReceipts(
  attemptId: string,
  kinds: readonly string[],
  expiredAt: Date | null = null,
) {
  await db.repairReceipt.createMany({
    data: kinds.map((kind) => ({
      attemptId,
      kind,
      sha256: "e".repeat(64),
      sizeBytes: 10,
      contentType: "application/octet-stream",
      objectKey: `repair-evidence/${ids.project}/${attemptId}/${kind}`,
      expiredAt,
    })),
  });
}

/** Approve an attempt that holds a verified result, as its member; returns the new row version. */
async function approveFor(attemptId: string, projectId = ids.project): Promise<number> {
  const view = await getRepairAttempt(db, { projectId, attemptId, now: NOW });
  if (!view?.verification) throw new Error("no verified result to approve");
  const result = await approveRepairAttempt(db, {
    projectId,
    attemptId,
    actorUserId: ids.member,
    request: { rowVersion: view.rowVersion, seal: view.verification.seal, sessionId: null },
    now: NOW,
  });
  if (!result.ok) throw new Error(`approve failed: ${result.reason}`);
  return result.rowVersion;
}

describe.skipIf(!url)("Repair attempts on Postgres", () => {
  beforeAll(async () => {
    for (const [id, email] of [
      [ids.member, `member-${suffix}@example.test`],
      [ids.viewer, `viewer-${suffix}@example.test`],
      [ids.outsider, `outsider-${suffix}@example.test`],
    ]) {
      await db.user.create({ data: { id, email } });
    }
    await db.workspace.create({ data: { id: ids.workspace, name: `repair ${suffix}` } });
    await db.workspace.create({ data: { id: ids.otherWorkspace, name: `repair b ${suffix}` } });
    await db.project.create({ data: { id: ids.project, workspaceId: ids.workspace, name: "p" } });
    await db.project.create({
      data: { id: ids.otherProject, workspaceId: ids.otherWorkspace, name: "p" },
    });
    await db.workspaceMember.createMany({
      data: [
        { id: `m1_${suffix}`, workspaceId: ids.workspace, userId: ids.member, role: "MEMBER" },
        { id: `m2_${suffix}`, workspaceId: ids.workspace, userId: ids.viewer, role: "VIEWER" },
        {
          id: `m3_${suffix}`,
          workspaceId: ids.otherWorkspace,
          userId: ids.member,
          role: "MEMBER",
        },
      ],
    });
    await db.aISession.createMany({
      data: [
        { id: ids.session, projectId: ids.project, workspaceId: ids.workspace, userId: ids.member },
        {
          id: ids.viewerSession,
          projectId: ids.project,
          workspaceId: ids.workspace,
          userId: ids.viewer,
        },
        {
          id: ids.otherSession,
          projectId: ids.otherProject,
          workspaceId: ids.otherWorkspace,
          userId: ids.member,
        },
      ],
    });
    for (const [signal, project] of [
      [ids.signal, ids.project],
      [ids.otherSignal, ids.otherProject],
    ]) {
      await db.$executeRaw`
        INSERT INTO signals (id, project_id, detector_id, title, criteria_covers,
          criteria_excludes, anchor_text, first_seen_at, last_seen_at, update_time)
        VALUES (${signal}, ${project}, 'det', 't', 'c', 'e', 'a', ${NOW}, ${NOW}, ${NOW})`;
    }
  });

  afterAll(async () => {
    await db.workspace.deleteMany({ where: { id: { in: [ids.workspace, ids.otherWorkspace] } } });
    await db.user.deleteMany({ where: { id: { in: [ids.member, ids.viewer, ids.outsider] } } });
    await db.$disconnect();
  });

  describe("creation", () => {
    it("creates once per key; a repeat returns the same attempt", async () => {
      const request = validCreateRequest({ idempotencyKey: nextKey(), sessionId: ids.session });
      const first = await createRepairAttempt(db, {
        projectId: ids.project,
        initiatorUserId: ids.member,
        sourceTraceStartTime: NOW,
        request,
        now: NOW,
      });
      const again = await createRepairAttempt(db, {
        projectId: ids.project,
        initiatorUserId: ids.member,
        sourceTraceStartTime: NOW,
        request: structuredClone(request),
      });
      expect(first).toMatchObject({ ok: true, created: true });
      expect(again).toMatchObject({ ok: true, created: false });
      if (!first.ok || !again.ok) return;
      expect(again.attempt.id).toBe(first.attempt.id);
      // The key finds it for its own member and project, and for nobody else.
      const { idempotencyKey } = request;
      const find = (projectId: string, initiatorUserId: string) =>
        findRepairAttemptByKey(db, { projectId, initiatorUserId, idempotencyKey });
      expect((await find(ids.project, ids.member))?.id).toBe(first.attempt.id);
      expect(await find(ids.project, ids.viewer)).toBeNull();
      expect(await find(ids.otherProject, ids.member)).toBeNull();
      expect(first.attempt).toMatchObject({ state: "pending", rowVersion: 0, inputVersion: 1 });
    });

    it("creates exactly one attempt under concurrent duplicates", async () => {
      const request = validCreateRequest({ idempotencyKey: nextKey() });
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          createRepairAttempt(db, {
            projectId: ids.project,
            initiatorUserId: ids.member,
            sourceTraceStartTime: NOW,
            request: structuredClone(request),
          }),
        ),
      );
      expect(results.every((r) => r.ok)).toBe(true);
      const attemptIds = new Set(results.map((r) => (r.ok ? r.attempt.id : null)));
      expect(attemptIds.size).toBe(1);
      expect(results.filter((r) => r.ok && r.created)).toHaveLength(1);
      expect(
        await db.repairAttempt.count({
          where: { projectId: ids.project, idempotencyKey: request.idempotencyKey },
        }),
      ).toBe(1);
    });

    it("refuses the same key with a different input and never edits the stored one", async () => {
      const key = nextKey();
      const first = await createRepairAttempt(db, {
        projectId: ids.project,
        initiatorUserId: ids.member,
        sourceTraceStartTime: NOW,
        request: validCreateRequest({ idempotencyKey: key }),
      });
      const changed = validInput();
      changed.repository.baseSha = "c".repeat(40);
      const second = await createRepairAttempt(db, {
        projectId: ids.project,
        initiatorUserId: ids.member,
        sourceTraceStartTime: NOW,
        request: validCreateRequest({ idempotencyKey: key, input: changed }),
      });
      expect(second).toEqual({ ok: false, reason: "idempotency_conflict" });
      if (!first.ok) throw new Error("create failed");
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: first.attempt.id } });
      expect((stored.input as { repository: { baseSha: string } }).repository.baseSha).toBe(
        "a".repeat(40),
      );
    });

    it("refuses a VIEWER, a non-member and a member of another workspace's project", async () => {
      const request = () => validCreateRequest({ idempotencyKey: nextKey() });
      expect(
        await createRepairAttempt(db, {
          projectId: ids.project,
          initiatorUserId: ids.viewer,
          sourceTraceStartTime: NOW,
          request: validCreateRequest({ idempotencyKey: nextKey(), sessionId: ids.viewerSession }),
        }),
      ).toEqual({ ok: false, reason: "forbidden" });
      expect(
        await createRepairAttempt(db, {
          projectId: ids.project,
          initiatorUserId: ids.outsider,
          sourceTraceStartTime: NOW,
          request: request(),
        }),
      ).toEqual({ ok: false, reason: "forbidden" });
      expect(
        await createRepairAttempt(db, {
          projectId: `missing_${suffix}`,
          initiatorUserId: ids.member,
          sourceTraceStartTime: NOW,
          request: request(),
        }),
      ).toEqual({ ok: false, reason: "project_not_found" });
    });

    it("refuses a session from another project or another user, and a foreign signal", async () => {
      const create = (overrides: Record<string, unknown>) =>
        createRepairAttempt(db, {
          projectId: ids.project,
          initiatorUserId: ids.member,
          sourceTraceStartTime: NOW,
          request: validCreateRequest({ idempotencyKey: nextKey(), ...overrides }),
        });
      expect(await create({ sessionId: ids.otherSession })).toEqual({
        ok: false,
        reason: "session_not_found",
      });
      expect(await create({ sessionId: ids.viewerSession })).toEqual({
        ok: false,
        reason: "session_not_found",
      });
      const foreignSignal = validInput();
      foreignSignal.source.signalId = ids.otherSignal;
      expect(await create({ input: foreignSignal })).toEqual({
        ok: false,
        reason: "signal_not_found",
      });
      const ownSignal = validInput();
      ownSignal.source.signalId = ids.signal;
      expect(await create({ input: ownSignal })).toMatchObject({ ok: true, created: true });
    });

    it("refuses unknown fields, an unknown version and an oversized body without writing", async () => {
      const before = await db.repairAttempt.count({ where: { projectId: ids.project } });
      const results = await Promise.all([
        createRepairAttempt(db, {
          projectId: ids.project,
          initiatorUserId: ids.member,
          sourceTraceStartTime: NOW,
          request: { ...validCreateRequest({ idempotencyKey: nextKey() }), extra: true },
        }),
        createRepairAttempt(db, {
          projectId: ids.project,
          initiatorUserId: ids.member,
          sourceTraceStartTime: NOW,
          request: validCreateRequest({
            idempotencyKey: nextKey(),
            input: { ...validInput(), version: 2 },
          }),
        }),
        createRepairAttempt(db, {
          projectId: ids.project,
          initiatorUserId: ids.member,
          sourceTraceStartTime: NOW,
          request: validCreateRequest({
            idempotencyKey: nextKey(),
            input: { ...validInput(), padding: "x".repeat(40_000) },
          }),
        }),
      ]);
      for (const result of results)
        expect(result).toMatchObject({ ok: false, reason: "invalid_request" });
      expect(await db.repairAttempt.count({ where: { projectId: ids.project } })).toBe(before);
    });
  });

  describe("transitions and leases", () => {
    it("lets exactly one of two concurrent transitions from the same version win", async () => {
      const attempt = await newAttempt();
      const results = await Promise.all(
        (["blocked", "expired"] as const).map((to) =>
          transitionRepairAttempt(db, {
            projectId: ids.project,
            attemptId: attempt.id,
            expectedRowVersion: 0,
            to,
            reason: "test",
            now: NOW,
          }),
        ),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, reason: "stale" }]);
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored.rowVersion).toBe(1);
    });

    it("refuses a stale version and a transition the table does not allow", async () => {
      const attempt = await newAttempt();
      expect(
        await transitionRepairAttempt(db, {
          projectId: ids.project,
          attemptId: attempt.id,
          expectedRowVersion: 5,
          to: "blocked",
        }),
      ).toEqual({ ok: false, reason: "stale" });
      expect(
        await transitionRepairAttempt(db, {
          projectId: ids.project,
          attemptId: attempt.id,
          expectedRowVersion: 0,
          to: "verified",
        }),
      ).toEqual({ ok: false, reason: "invalid_transition" });
      expect(
        await transitionRepairAttempt(db, {
          projectId: ids.project,
          attemptId: attempt.id,
          expectedRowVersion: 0,
          to: "reproducing",
        }),
      ).toEqual({ ok: false, reason: "invalid_transition" });
    });

    it("gives a lease to exactly one of two concurrent claimers", async () => {
      const attempt = await newAttempt();
      const results = await Promise.all(
        ["worker-a", "worker-b"].map((owner) =>
          claimRepairAttemptLease(db, {
            projectId: ids.project,
            attemptId: attempt.id,
            expectedRowVersion: 0,
            to: "reproducing",
            owner,
            ttlMs: MINUTE,
            now: NOW,
          }),
        ),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored.state).toBe("reproducing");
      expect(["worker-a", "worker-b"]).toContain(stored.leaseOwner);
    });

    it("lets only the live owner leave a leased state, and renew it", async () => {
      const attempt = await newAttempt();
      const claimed = await claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        expectedRowVersion: 0,
        to: "reproducing",
        owner: "worker-a",
        ttlMs: MINUTE,
        now: NOW,
      });
      if (!claimed.ok) throw new Error("claim failed");
      const leave = (leaseOwner: string | null, now: Date) =>
        transitionRepairAttempt(db, {
          projectId: ids.project,
          attemptId: attempt.id,
          expectedRowVersion: claimed.attempt.rowVersion,
          to: "reproduced",
          leaseOwner,
          now,
        });
      expect(await leave(null, NOW)).toEqual({ ok: false, reason: "lease_not_held" });
      expect(await leave("worker-b", NOW)).toEqual({ ok: false, reason: "lease_not_held" });
      const late = new Date(NOW.getTime() + 2 * MINUTE);
      expect(await leave("worker-a", late)).toEqual({ ok: false, reason: "lease_not_held" });

      const renew = (owner: string, now: Date) =>
        renewRepairAttemptLease(db, {
          projectId: ids.project,
          attemptId: attempt.id,
          owner,
          ttlMs: 5 * MINUTE,
          now,
        });
      expect(await renew("worker-b", NOW)).toEqual({ ok: false });
      expect((await renew("worker-a", new Date(NOW.getTime() + 30_000))).ok).toBe(true);
      // The renewal moved the expiry past `late`, and did not bump the version.
      const left = await leave("worker-a", late);
      expect(left).toMatchObject({ ok: true });
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored).toMatchObject({ state: "reproduced", leaseOwner: null, rowVersion: 2 });
      expect(await renew("worker-a", late)).toEqual({ ok: false });
    });

    it("interrupts an expired reproduction, never a live one", async () => {
      const attempt = await newAttempt();
      await claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        expectedRowVersion: 0,
        to: "reproducing",
        owner: "worker-a",
        ttlMs: MINUTE,
        now: NOW,
      });
      expect(await interruptExpiredRepairAttempt(db, { attemptId: attempt.id, now: NOW })).toEqual({
        ok: false,
        reason: "lease_held",
      });
      const after = new Date(NOW.getTime() + 2 * MINUTE);
      const expired = await listExpiredRepairLeases(db, { now: after, limit: 1000 });
      expect(expired.map((e) => e.attemptId)).toContain(attempt.id);

      const result = await interruptExpiredRepairAttempt(db, { attemptId: attempt.id, now: after });
      expect(result).toMatchObject({ ok: true });
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored).toMatchObject({
        state: "interrupted",
        stateReason: "lease_expired",
        leaseOwner: null,
      });
      expect(
        (await listExpiredRepairLeases(db, { now: after, limit: 1000 })).map((e) => e.attemptId),
      ).not.toContain(attempt.id);
    });

    it("reclaims an expired publishing lease instead of interrupting it", async () => {
      const attempt = await advance((await newAttempt()).id, "awaiting_approval");
      await addReceipts(attempt.id, APPROVAL_REQUIRED_EVIDENCE);
      const approvedVersion = await approveFor(attempt.id);
      const published = await claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        expectedRowVersion: approvedVersion,
        to: "publishing",
        owner: "publisher-a",
        ttlMs: MINUTE,
        now: NOW,
      });
      if (!published.ok) throw new Error(`publishing claim failed: ${published.reason}`);
      const after = new Date(NOW.getTime() + 2 * MINUTE);
      expect(
        await interruptExpiredRepairAttempt(db, { attemptId: attempt.id, now: after }),
      ).toEqual({ ok: false, reason: "invalid_transition" });
      const reclaimEarly = await claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        expectedRowVersion: published.attempt.rowVersion,
        to: "publishing",
        owner: "publisher-b",
        ttlMs: MINUTE,
        now: NOW,
      });
      expect(reclaimEarly).toEqual({ ok: false, reason: "lease_held" });
      const reclaim = await claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        expectedRowVersion: published.attempt.rowVersion,
        to: "publishing",
        owner: "publisher-b",
        ttlMs: MINUTE,
        now: after,
      });
      expect(reclaim).toMatchObject({ ok: true });
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored).toMatchObject({ state: "publishing", leaseOwner: "publisher-b" });
    });

    it("lists only the states asked for, so expired publishing leases never fill the batch", async () => {
      const publishing = await advance((await newAttempt()).id, "awaiting_approval");
      await addReceipts(publishing.id, APPROVAL_REQUIRED_EVIDENCE);
      const approvedVersion = await approveFor(publishing.id);
      const published = await claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: publishing.id,
        expectedRowVersion: approvedVersion,
        to: "publishing",
        owner: "publisher-a",
        ttlMs: MINUTE,
        now: new Date(NOW.getTime() - MINUTE),
      });
      if (!published.ok) throw new Error(`publishing claim failed: ${published.reason}`);
      const reproducing = await newAttempt();
      const claimed = await claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: reproducing.id,
        expectedRowVersion: reproducing.rowVersion,
        to: "reproducing",
        owner: "worker-a",
        ttlMs: MINUTE,
        now: NOW,
      });
      if (!claimed.ok) throw new Error(`reproducing claim failed: ${claimed.reason}`);
      const after = new Date(NOW.getTime() + 2 * MINUTE);
      // The publishing lease expired first, so an unfiltered batch of one holds only it.
      const unfiltered = await listExpiredRepairLeases(db, { now: after, limit: 1000 });
      const ours = unfiltered.filter((e) => [publishing.id, reproducing.id].includes(e.attemptId));
      expect(ours.map((e) => e.attemptId)).toEqual([publishing.id, reproducing.id]);
      const filtered = await listExpiredRepairLeases(db, {
        now: after,
        limit: 1000,
        states: INTERRUPTIBLE_REPAIR_STATES,
      });
      expect(filtered.map((e) => e.attemptId)).toContain(reproducing.id);
      expect(filtered.map((e) => e.attemptId)).not.toContain(publishing.id);
      expect(filtered.every((e) => e.state === "reproducing" || e.state === "verifying")).toBe(
        true,
      );
    });

    it("lists a live project's lapsed publication ahead of deleted projects' ones when asked", async () => {
      const gone = `p_repair_gone_pub_${suffix}`;
      await db.project.create({ data: { id: gone, workspaceId: ids.workspace, name: gone } });
      const lapse = async (projectId: string, minutesAgo: number) => {
        const attempt = await advance(
          (await newAttempt(projectId)).id,
          "awaiting_approval",
          projectId,
        );
        await addReceipts(attempt.id, APPROVAL_REQUIRED_EVIDENCE);
        const version = await approveFor(attempt.id, projectId);
        const claimed = await claimRepairAttemptLease(db, {
          projectId,
          attemptId: attempt.id,
          expectedRowVersion: version,
          to: "publishing",
          owner: "publisher-gone",
          ttlMs: MINUTE,
          now: new Date(NOW.getTime() - (minutesAgo + 1) * MINUTE),
        });
        if (!claimed.ok) throw new Error(`publishing claim failed: ${claimed.reason}`);
        return attempt.id;
      };
      const deleted = [await lapse(gone, 30), await lapse(gone, 20)];
      const live = await lapse(ids.project, 10);
      await db.project.update({ where: { id: gone }, data: { deleteTime: NOW } });
      const ours = (rows: Array<{ attemptId: string }>) =>
        rows.map((e) => e.attemptId).filter((id) => [...deleted, live].includes(id));

      // The repair reclaimer still sees every lapsed lease, oldest first.
      const all = await listExpiredRepairLeases(db, {
        now: NOW,
        limit: 1000,
        states: ["publishing"],
      });
      expect(ours(all)).toEqual([...deleted, live]);
      const livePage = await listExpiredRepairLeases(db, {
        now: NOW,
        limit: 1000,
        states: ["publishing"],
        liveProjects: true,
      });
      expect(ours(livePage)).toEqual([live]);
    });
  });

  describe("approval needs live evidence", () => {
    const claimPublishing = (attemptId: string, rowVersion: number, now = NOW) =>
      claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId,
        expectedRowVersion: rowVersion,
        to: "publishing",
        owner: "publisher",
        ttlMs: MINUTE,
        now,
      });

    it("refuses publishing with missing evidence", async () => {
      const attempt = await advance((await newAttempt()).id, "awaiting_approval");
      await addReceipts(
        attempt.id,
        APPROVAL_REQUIRED_EVIDENCE.filter((k) => k !== "gate_output"),
      );
      const result = await claimPublishing(attempt.id, attempt.rowVersion);
      expect(result).toEqual({
        ok: false,
        reason: "not_ready",
        blockers: ["missing_evidence:gate_output"],
      });
      const view = await getRepairAttempt(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        now: NOW,
      });
      expect(view?.approval).toEqual({ ready: false, blockers: ["missing_evidence:gate_output"] });
    });

    it("refuses publishing when the stored input version disagrees with the input", async () => {
      // The publishing claim and the read shape judge readiness the same way.
      const attempt = await advance((await newAttempt()).id, "awaiting_approval");
      await addReceipts(attempt.id, APPROVAL_REQUIRED_EVIDENCE);
      await db.repairAttempt.update({ where: { id: attempt.id }, data: { inputVersion: 2 } });
      expect(await claimPublishing(attempt.id, attempt.rowVersion)).toEqual({
        ok: false,
        reason: "not_ready",
        blockers: ["unsupported_input_version"],
      });
      const view = await getRepairAttempt(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        now: NOW,
      });
      expect(view?.approval.blockers).toEqual(["unsupported_input_version"]);
    });

    it("refuses publishing once a receipt or the attempt's evidence expired", async () => {
      const swept = await advance((await newAttempt()).id, "awaiting_approval");
      await addReceipts(swept.id, APPROVAL_REQUIRED_EVIDENCE, NOW);
      expect(await claimPublishing(swept.id, swept.rowVersion)).toMatchObject({
        ok: false,
        reason: "not_ready",
      });

      const old = await advance((await newAttempt()).id, "awaiting_approval");
      await addReceipts(old.id, APPROVAL_REQUIRED_EVIDENCE);
      const approvedVersion = await approveFor(old.id);
      const in91Days = new Date(NOW.getTime() + 91 * 24 * 60 * MINUTE);
      expect(await claimPublishing(old.id, approvedVersion, in91Days)).toEqual({
        ok: false,
        reason: "not_ready",
        blockers: ["evidence_expired"],
      });
      expect(await claimPublishing(old.id, approvedVersion)).toMatchObject({ ok: true });
    });

    it("lets the project's shorter trace retention expire evidence sooner, Free plan included", async () => {
      // Unlike the trace TTL sweep, repair evidence has no Free-plan exception.
      await db.workspace.update({
        where: { id: ids.otherWorkspace },
        data: { billingPlan: "free" },
      });
      await db.project.update({ where: { id: ids.otherProject }, data: { traceTtlDays: 7 } });
      const attempt = await (async () => {
        const created = await createRepairAttempt(db, {
          projectId: ids.otherProject,
          initiatorUserId: ids.member,
          sourceTraceStartTime: NOW,
          request: validCreateRequest({ idempotencyKey: nextKey() }),
          now: NOW,
        });
        if (!created.ok) throw new Error("create failed");
        return advance(created.attempt.id, "awaiting_approval", ids.otherProject);
      })();
      const view = await getRepairAttempt(db, {
        projectId: ids.otherProject,
        attemptId: attempt.id,
        now: new Date(NOW.getTime() + 8 * 24 * 60 * MINUTE),
      });
      expect(view?.evidenceExpiresAt).toBe("2026-12-17T12:00:00.000Z");
      expect(view?.evidenceExpired).toBe(true);
      expect(view?.approval.blockers).toContain("evidence_expired");
    });
  });

  describe("reads and project deletion", () => {
    it("reads an attempt only through its own live project", async () => {
      const attempt = await newAttempt();
      await addReceipts(attempt.id, ["original_case"]);
      const view = await getRepairAttempt(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        now: NOW,
      });
      expect(view).toMatchObject({
        id: attempt.id,
        state: "pending",
        inputSupported: true,
        baselineConfirmedBy: ids.member,
        evidenceExpiresAt: "2027-03-10T12:00:00.000Z",
      });
      expect(view?.receipts).toEqual([
        expect.objectContaining({ kind: "original_case", expired: false }),
      ]);
      expect(JSON.stringify(view)).not.toContain("repair-evidence/");
      expect(
        await getRepairAttempt(db, { projectId: ids.otherProject, attemptId: attempt.id }),
      ).toBeNull();
    });

    it("keeps the source trace's start time and expires evidence with that trace", async () => {
      const project = `p_repair_trace_${suffix}`;
      await db.project.create({
        data: { id: project, workspaceId: ids.workspace, name: project, traceTtlDays: 7 },
      });
      const traceStart = new Date(NOW.getTime() - 29 * 24 * 60 * MINUTE);
      const created = await createRepairAttempt(db, {
        projectId: project,
        initiatorUserId: ids.member,
        sourceTraceStartTime: traceStart,
        request: validCreateRequest({ idempotencyKey: nextKey() }),
        now: NOW,
      });
      if (!created.ok) throw new Error(`create failed: ${created.reason}`);
      expect(created.attempt.sourceTraceStartTime.toISOString()).toBe(traceStart.toISOString());
      const view = await getRepairAttempt(db, {
        projectId: project,
        attemptId: created.attempt.id,
        now: NOW,
      });
      // Copied from a trace 29 days old under a 7-day TTL: already past the trace's expiry.
      expect(view).toMatchObject({
        sourceTraceStartTime: traceStart.toISOString(),
        evidenceExpiresAt: new Date(traceStart.getTime() + 7 * 24 * 60 * MINUTE).toISOString(),
        evidenceExpired: true,
      });
      expect(view?.approval.blockers).toContain("evidence_expired");
    });

    it("refuses a source trace time that is not a time, without writing", async () => {
      const before = await db.repairAttempt.count({ where: { projectId: ids.project } });
      expect(
        await createRepairAttempt(db, {
          projectId: ids.project,
          initiatorUserId: ids.member,
          sourceTraceStartTime: new Date("not a time"),
          request: validCreateRequest({ idempotencyKey: nextKey() }),
        }),
      ).toEqual({
        ok: false,
        reason: "invalid_request",
        issues: ["sourceTraceStartTime: not a time"],
      });
      expect(await db.repairAttempt.count({ where: { projectId: ids.project } })).toBe(before);
    });

    it("reads an unknown stored input version as unsupported, never as valid", async () => {
      const attempt = await newAttempt();
      await db.repairAttempt.update({
        where: { id: attempt.id },
        data: { inputVersion: 9, input: { version: 9, anything: true } },
      });
      const view = await getRepairAttempt(db, { projectId: ids.project, attemptId: attempt.id });
      expect(view).toMatchObject({ inputSupported: false, input: null });
      expect(view?.approval.blockers).toContain("unsupported_input_version");
    });

    it("hides and freezes a soft-deleted project's attempts at once", async () => {
      const project = `p_repair_soft_${suffix}`;
      await db.project.create({ data: { id: project, workspaceId: ids.workspace, name: project } });
      const attempt = await newAttempt(project);
      await db.project.update({ where: { id: project }, data: { deleteTime: NOW } });
      expect(await getRepairAttempt(db, { projectId: project, attemptId: attempt.id })).toBeNull();
      expect(
        await findRepairAttemptByKey(db, {
          projectId: project,
          initiatorUserId: attempt.initiatorUserId,
          idempotencyKey: attempt.idempotencyKey,
        }),
      ).toBeNull();
      expect(
        await transitionRepairAttempt(db, {
          projectId: project,
          attemptId: attempt.id,
          expectedRowVersion: 0,
          to: "blocked",
        }),
      ).toEqual({ ok: false, reason: "not_found" });
      expect(
        await claimRepairAttemptLease(db, {
          projectId: project,
          attemptId: attempt.id,
          expectedRowVersion: 0,
          to: "reproducing",
          owner: "w",
          ttlMs: MINUTE,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
      expect(
        await createRepairAttempt(db, {
          projectId: project,
          initiatorUserId: ids.member,
          sourceTraceStartTime: NOW,
          request: validCreateRequest({ idempotencyKey: nextKey() }),
        }),
      ).toEqual({ ok: false, reason: "project_not_found" });
    });

    it("stops renewing or releasing a lease once the project is soft-deleted", async () => {
      const project = `p_repair_soft_lease_${suffix}`;
      await db.project.create({ data: { id: project, workspaceId: ids.workspace, name: project } });
      const attempt = await newAttempt(project);
      const claimed = await claimRepairAttemptLease(db, {
        projectId: project,
        attemptId: attempt.id,
        expectedRowVersion: 0,
        to: "reproducing",
        owner: "worker-a",
        ttlMs: 10 * MINUTE,
        now: NOW,
      });
      if (!claimed.ok) throw new Error(`claim failed: ${claimed.reason}`);
      await db.project.update({ where: { id: project }, data: { deleteTime: NOW } });

      const later = new Date(NOW.getTime() + MINUTE);
      expect(
        await renewRepairAttemptLease(db, {
          projectId: project,
          attemptId: attempt.id,
          owner: "worker-a",
          ttlMs: 10 * MINUTE,
          now: later,
        }),
      ).toEqual({ ok: false });
      expect(
        await transitionRepairAttempt(db, {
          projectId: project,
          attemptId: attempt.id,
          expectedRowVersion: claimed.attempt.rowVersion,
          to: "reproduced",
          leaseOwner: "worker-a",
          now: later,
        }),
      ).toEqual({ ok: false, reason: "not_found" });
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored.leaseExpiresAt?.toISOString()).toBe(
        new Date(NOW.getTime() + 10 * MINUTE).toISOString(),
      );
      // Its sandboxes still have to go: an expired lease is interrupted all the same.
      const afterExpiry = new Date(NOW.getTime() + 11 * MINUTE);
      expect(
        await interruptExpiredRepairAttempt(db, { attemptId: attempt.id, now: afterExpiry }),
      ).toMatchObject({ ok: true });
    });

    it("never leaves a readable attempt when a soft delete races creation", async () => {
      for (let round = 0; round < 5; round++) {
        const project = `p_repair_race_${round}_${suffix}`;
        await db.project.create({
          data: { id: project, workspaceId: ids.workspace, name: project },
        });
        const [created] = await Promise.all([
          createRepairAttempt(db, {
            projectId: project,
            initiatorUserId: ids.member,
            sourceTraceStartTime: NOW,
            request: validCreateRequest({ idempotencyKey: nextKey() }),
          }),
          db.project.update({ where: { id: project }, data: { deleteTime: new Date() } }),
        ]);
        if (created.ok) {
          // The attempt committed before the delete: the delete still hides it.
          expect(
            await getRepairAttempt(db, { projectId: project, attemptId: created.attempt.id }),
          ).toBeNull();
        } else {
          expect(created).toEqual({ ok: false, reason: "project_not_found" });
        }
        expect(await db.repairAttempt.count({ where: { projectId: project } })).toBe(
          created.ok ? 1 : 0,
        );
      }
    });

    it("cascades attempts and receipts away with a hard-deleted workspace", async () => {
      const workspace = `w_repair_gone_${suffix}`;
      const project = `p_repair_gone_${suffix}`;
      await db.workspace.create({ data: { id: workspace, name: workspace } });
      await db.project.create({ data: { id: project, workspaceId: workspace, name: project } });
      await db.workspaceMember.create({
        data: { id: `m_gone_${suffix}`, workspaceId: workspace, userId: ids.member, role: "ADMIN" },
      });
      const attempt = await newAttempt(project);
      await addReceipts(attempt.id, ["original_case", "baseline_run"]);
      await db.workspace.delete({ where: { id: workspace } });
      expect(await db.repairAttempt.count({ where: { id: attempt.id } })).toBe(0);
      expect(await db.repairReceipt.count({ where: { attemptId: attempt.id } })).toBe(0);
    });

    it("keeps the attempt but unlinks a deleted chat session", async () => {
      const session = `s_gone_${suffix}`;
      await db.aISession.create({
        data: {
          id: session,
          projectId: ids.project,
          workspaceId: ids.workspace,
          userId: ids.member,
        },
      });
      const created = await createRepairAttempt(db, {
        projectId: ids.project,
        initiatorUserId: ids.member,
        sourceTraceStartTime: NOW,
        request: validCreateRequest({ idempotencyKey: nextKey(), sessionId: session }),
      });
      if (!created.ok) throw new Error("create failed");
      await db.aISession.delete({ where: { id: session } });
      const stored = await db.repairAttempt.findUniqueOrThrow({
        where: { id: created.attempt.id },
      });
      expect(stored.sessionId).toBeNull();
    });
  });
  describe("approval and publication", () => {
    async function approvable() {
      const attempt = await advance((await newAttempt()).id, "awaiting_approval");
      await addReceipts(attempt.id, APPROVAL_REQUIRED_EVIDENCE);
      const view = await getRepairAttempt(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        now: NOW,
      });
      return { attempt, seal: view!.verification!.seal };
    }
    const approveAs = (
      actorUserId: string,
      attemptId: string,
      request: Record<string, unknown>,
      projectId = ids.project,
    ) => approveRepairAttempt(db, { projectId, attemptId, actorUserId, request, now: NOW });

    it("records exactly one of several concurrent approves", async () => {
      const { attempt, seal } = await approvable();
      const request = { rowVersion: attempt.rowVersion, seal, sessionId: null };
      const results = await Promise.all(
        Array.from({ length: 6 }, () => approveAs(ids.member, attempt.id, request)),
      );
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      for (const result of results.filter((r) => !r.ok)) {
        expect(["already_approved", "stale"]).toContain((result as { reason: string }).reason);
      }
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored).toMatchObject({
        approvedBy: ids.member,
        rowVersion: attempt.rowVersion + 1,
        state: "awaiting_approval",
      });
      const view = await getRepairAttempt(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        now: NOW,
      });
      expect(view?.approvalRecord).toMatchObject({
        actorUserId: ids.member,
        approvedRowVersion: attempt.rowVersion,
        binding: { seal, baseSha: validInput().repository.baseSha },
      });
    });

    it("refuses a viewer, another member's or a system session, a stale tab and another project", async () => {
      const { attempt, seal } = await approvable();
      const request = { rowVersion: attempt.rowVersion, seal, sessionId: null };
      expect(await approveAs(ids.viewer, attempt.id, request)).toEqual({
        ok: false,
        reason: "forbidden",
      });
      expect(await approveAs(ids.outsider, attempt.id, request)).toEqual({
        ok: false,
        reason: "forbidden",
      });
      expect(
        await approveAs(ids.member, attempt.id, { ...request, sessionId: ids.viewerSession }),
      ).toEqual({ ok: false, reason: "session_not_found" });
      const system = `s_system_${suffix}`;
      await db.aISession.create({
        data: { id: system, projectId: ids.project, workspaceId: ids.workspace, userId: null },
      });
      expect(await approveAs(ids.member, attempt.id, { ...request, sessionId: system })).toEqual({
        ok: false,
        reason: "session_not_found",
      });
      expect(
        await approveAs(ids.member, attempt.id, { ...request, rowVersion: attempt.rowVersion - 1 }),
      ).toEqual({ ok: false, reason: "stale" });
      expect(await approveAs(ids.member, attempt.id, { ...request, seal: "0".repeat(64) })).toEqual(
        { ok: false, reason: "proof_changed" },
      );
      expect(await approveAs(ids.member, attempt.id, request, ids.otherProject)).toEqual({
        ok: false,
        reason: "not_found",
      });
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored.approvedAt).toBeNull();
      expect(stored.rowVersion).toBe(attempt.rowVersion);
    });

    it("refuses an approve in a soft-deleted project, writing nothing", async () => {
      const project = `p_repair_soft_approve_${suffix}`;
      await db.project.create({ data: { id: project, workspaceId: ids.workspace, name: project } });
      const attempt = await advance((await newAttempt(project)).id, "awaiting_approval", project);
      await addReceipts(attempt.id, APPROVAL_REQUIRED_EVIDENCE);
      const view = await getRepairAttempt(db, {
        projectId: project,
        attemptId: attempt.id,
        now: NOW,
      });
      const request = {
        rowVersion: attempt.rowVersion,
        seal: view!.verification!.seal,
        sessionId: null,
      };
      await db.project.update({ where: { id: project }, data: { deleteTime: NOW } });
      expect(await approveAs(ids.member, attempt.id, request, project)).toEqual({
        ok: false,
        reason: "not_found",
      });
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored).toMatchObject({
        approvedAt: null,
        approvedBy: null,
        rowVersion: attempt.rowVersion,
      });
    });

    it("records publication steps only for the live lease holder, without bumping the row version", async () => {
      const { attempt } = await approvable();
      const version = await approveFor(attempt.id);
      const claimed = await claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        expectedRowVersion: version,
        to: "publishing",
        owner: "publisher-a",
        ttlMs: MINUTE,
        now: NOW,
      });
      if (!claimed.ok) throw new Error(`claim failed: ${claimed.reason}`);
      const publication = {
        version: 1 as const,
        branch: repairPublicationBranch(attempt.id),
        treeSha: "1".repeat(40),
        commitSha: "2".repeat(40),
        ref: null,
        pullRequest: null,
        reconciled: [],
        updatedAt: NOW.toISOString(),
      };
      const record = (owner: string, rowVersion: number, now = NOW) =>
        recordRepairPublication(db, {
          projectId: ids.project,
          attemptId: attempt.id,
          leaseOwner: owner,
          rowVersion,
          publication,
          now,
        });
      expect(await record("publisher-a", claimed.attempt.rowVersion)).toEqual({ ok: true });
      expect(await record("publisher-b", claimed.attempt.rowVersion)).toEqual({ ok: false });
      expect(await record("publisher-a", version)).toEqual({ ok: false });
      const after = new Date(NOW.getTime() + 2 * MINUTE);
      expect(await record("publisher-a", claimed.attempt.rowVersion, after)).toEqual({ ok: false });
      const stored = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      expect(stored.rowVersion).toBe(claimed.attempt.rowVersion);
      expect(stored.publication).toEqual(publication);

      // Published needs the pull request; a reclaimer then fences the old holder out.
      expect(
        await transitionRepairAttempt(db, {
          projectId: ids.project,
          attemptId: attempt.id,
          expectedRowVersion: claimed.attempt.rowVersion,
          to: "published",
          leaseOwner: "publisher-a",
          now: NOW,
        }),
      ).toEqual({ ok: false, reason: "not_ready", blockers: ["publication_incomplete"] });
      const reclaim = await claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        expectedRowVersion: claimed.attempt.rowVersion,
        to: "publishing",
        owner: "publisher-b",
        ttlMs: MINUTE,
        now: after,
      });
      if (!reclaim.ok) throw new Error(`reclaim failed: ${reclaim.reason}`);
      expect(await record("publisher-a", claimed.attempt.rowVersion, after)).toEqual({ ok: false });
      expect(await record("publisher-b", reclaim.attempt.rowVersion, after)).toEqual({ ok: true });
    });
  });
});
