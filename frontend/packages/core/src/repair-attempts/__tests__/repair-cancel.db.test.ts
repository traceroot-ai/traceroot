/**
 * Cancelling repair attempts against a real Postgres with the migrations applied,
 * including the cancel-request columns: a pending attempt is blocked at once, a
 * running one is marked for its lease holder, and a race with a claiming worker
 * leaves exactly one outcome. Skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://... pnpm --filter @traceroot/core test repair-cancel.db
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { repairCancelRequested, requestRepairAttemptCancel } from "../cancel.ts";
import {
  claimRepairAttemptLease,
  createRepairAttempt,
  transitionRepairAttempt,
} from "../writes.ts";
import { validCreateRequest } from "./fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const suffix = Math.random().toString(36).slice(2, 8);
const db = url ? new PrismaClient({ datasources: { db: { url } } }) : (null as never);
const ids = {
  workspace: `w_cancel_${suffix}`,
  project: `p_cancel_${suffix}`,
  otherProject: `p_cancel_b_${suffix}`,
  member: `u_cancel_${suffix}`,
};
let keys = 0;

async function newAttempt() {
  const result = await createRepairAttempt(db, {
    projectId: ids.project,
    initiatorUserId: ids.member,
    request: validCreateRequest({ idempotencyKey: `cancel-${suffix}-${++keys}` }),
  });
  if (!result.ok) throw new Error(`create failed: ${result.reason}`);
  return result.attempt;
}

describe.skipIf(!url)("Repair attempt cancel on Postgres", () => {
  beforeAll(async () => {
    await db.user.create({ data: { id: ids.member, email: `cancel-${suffix}@example.test` } });
    await db.workspace.create({ data: { id: ids.workspace, name: `cancel ${suffix}` } });
    await db.project.createMany({
      data: [
        { id: ids.project, workspaceId: ids.workspace, name: "p" },
        { id: ids.otherProject, workspaceId: ids.workspace, name: "q" },
      ],
    });
    await db.workspaceMember.create({
      data: { id: `mc_${suffix}`, workspaceId: ids.workspace, userId: ids.member, role: "MEMBER" },
    });
  });

  afterAll(async () => {
    await db.workspace.deleteMany({ where: { id: ids.workspace } });
    await db.user.deleteMany({ where: { id: ids.member } });
    await db.$disconnect();
  });

  it("blocks a pending attempt as cancelled", async () => {
    const attempt = await newAttempt();
    const result = await requestRepairAttemptCancel(db, {
      projectId: ids.project,
      attemptId: attempt.id,
      userId: ids.member,
    });
    expect(result).toEqual({ ok: true, state: "blocked" });
    const row = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
    expect(row.state).toBe("blocked");
    expect(row.stateReason).toBe("cancelled");
    expect(row.rowVersion).toBe(1);
  });

  it("marks a running attempt for its lease holder, who then blocks it", async () => {
    const attempt = await newAttempt();
    const claimed = await claimRepairAttemptLease(db, {
      projectId: ids.project,
      attemptId: attempt.id,
      expectedRowVersion: 0,
      to: "reproducing",
      owner: "worker-a",
      ttlMs: 60_000,
    });
    if (!claimed.ok) throw new Error(claimed.reason);
    const result = await requestRepairAttemptCancel(db, {
      projectId: ids.project,
      attemptId: attempt.id,
      userId: ids.member,
    });
    expect(result).toEqual({ ok: true, state: "cancelling" });
    const marked = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
    expect(marked.state).toBe("reproducing");
    expect(marked.cancelRequestedBy).toBe(ids.member);
    // The marker does not touch the row version the holder transitions with.
    expect(marked.rowVersion).toBe(claimed.attempt.rowVersion);
    expect(await repairCancelRequested(db, { projectId: ids.project, attemptId: attempt.id })).toBe(
      true,
    );
    const stopped = await transitionRepairAttempt(db, {
      projectId: ids.project,
      attemptId: attempt.id,
      expectedRowVersion: claimed.attempt.rowVersion,
      to: "blocked",
      reason: "cancelled",
      leaseOwner: "worker-a",
    });
    expect(stopped.ok).toBe(true);
  });

  it("gives one outcome when a cancel races a worker's claim", async () => {
    const attempt = await newAttempt();
    const [claim, cancel] = await Promise.all([
      claimRepairAttemptLease(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        expectedRowVersion: 0,
        to: "reproducing",
        owner: "worker-b",
        ttlMs: 60_000,
      }),
      requestRepairAttemptCancel(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        userId: ids.member,
      }),
    ]);
    const row = await db.repairAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
    if (claim.ok) {
      expect(cancel).toEqual({ ok: true, state: "cancelling" });
      expect(row.state).toBe("reproducing");
      expect(row.cancelRequestedAt).not.toBeNull();
    } else {
      expect(cancel).toEqual({ ok: true, state: "blocked" });
      expect(row.state).toBe("blocked");
    }
  });

  it("refuses another project's attempt and finished attempts", async () => {
    const attempt = await newAttempt();
    expect(
      await requestRepairAttemptCancel(db, {
        projectId: ids.otherProject,
        attemptId: attempt.id,
        userId: ids.member,
      }),
    ).toEqual({ ok: false, reason: "not_found" });
    await requestRepairAttemptCancel(db, {
      projectId: ids.project,
      attemptId: attempt.id,
      userId: ids.member,
    });
    expect(
      await requestRepairAttemptCancel(db, {
        projectId: ids.project,
        attemptId: attempt.id,
        userId: ids.member,
      }),
    ).toEqual({ ok: false, reason: "not_cancellable" });
  });
});
