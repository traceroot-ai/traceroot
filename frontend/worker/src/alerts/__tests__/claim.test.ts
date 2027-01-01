import { matchesAlertWhere } from "./alert-row.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { AlertRenotify, Prisma } from "@traceroot/core";
import type { AlertRowLike } from "../rule.js";
import type { AlertRuntimeState } from "../severity-state-machine.js";
import type { AlertTick } from "../tick.js";

// Loosely typed rows: the claim and the close read share this one raw client.
const queryRaw = vi.fn<(query: Prisma.Sql) => Promise<unknown[]>>();
const updateMany = vi.fn<(args: Record<string, unknown>) => Promise<{ count: number }>>();

vi.mock("@traceroot/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@traceroot/core")>();
  return {
    ...actual,
    prisma: { alert: { updateMany }, $queryRaw: queryRaw },
  };
});

const {
  claimDueAlerts,
  completeAlertEvaluation,
  parkAlertRule,
  recordAlertEvaluationFailure,
  readStoppedAlertCloses,
  recordAlertNotifyOutcome,
  recordAlertPageDelivered,
  clearAlertPageDelivered,
  restoreAlertPendingClose,
  revertAlertEmissionState,
  takeAlertPendingClose,
  ALERT_CLAIM_LIMIT,
} = await import("../claim.js");
// Imported after the mock factory rather than at the top: a value import from
// `@traceroot/core` loads the module before the spies above are initialized.
const { ALERT_WINDOWS, Prisma: PrismaRuntime } = await import("@traceroot/core");
// Real, not faked: whether a page survives the race below is a question about
// what the state machine does next with the row the writes leave behind.
const { applyAlertStateMachine } = await import("../severity-state-machine.js");

const NOW = new Date("2026-08-12T10:37:42.913Z");

const TICK: AlertTick = {
  now: NOW,
  boundary: new Date("2026-08-12T10:37:00.000Z"),
  windowEnd: new Date("2026-08-12T10:36:30.000Z"),
};

/** Where a window at or past the cadence cap re-arms, rather than at the tick. */
const CAPPED_NEXT_RUN = new Date("2026-08-12T10:42:00.000Z");

/** What a window this build cannot read falls back to: one tick, as before. */
const TICK_NEXT_RUN = new Date("2026-08-12T10:38:00.000Z");

function row(overrides: Partial<AlertRowLike> = {}): AlertRowLike {
  return {
    id: "alert-1",
    projectId: "proj-1",
    name: "P95 latency",
    view: "SPANS",
    measure: "latency",
    aggregation: "p95",
    filters: [{ field: "service_name", op: "=", value: "api" }],
    window: "10m",
    thresholdOperator: ">",
    threshold: 500,
    renotify: { mode: "OFF" },
    noDataMode: "HOLD",
    severity: "OK",
    severityChangedAt: null,
    alertedAt: null,
    lastNotifyStatus: null,
    lastNotifyError: null,
    lastNotifyAt: null,
    lastNotifySeverity: null,
    slackUpdatedAt: null,
    ...overrides,
  };
}

/**
 * The claim statement with its parameters put back in. Selecting, claiming and
 * re-arming are one query now rather than a call shape the mock can watch row by
 * row, so what the tick takes and what it writes are only readable here.
 */
function claimSql(): string {
  const [query] = queryRaw.mock.calls[0];
  const values = query.values as unknown[];
  return query.text.replace(/\$(\d+)/g, (_, position: string) => {
    const value = values[Number(position) - 1];
    return typeof value === "string" ? `'${value}'` : String(value);
  });
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  queryRaw.mockReset().mockResolvedValue([]);
  updateMany.mockReset().mockResolvedValue({ count: 1 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("claimDueAlerts — the statement that selects candidates", () => {
  it("takes only ACTIVE, due rules whose project is still live", async () => {
    await claimDueAlerts(TICK);
    const sql = claimSql();

    expect(sql).toContain("a.status = 'ACTIVE'");
    expect(sql).toContain(
      `a.next_run_at IS NULL OR a.next_run_at <= '${NOW.toISOString()}'::timestamp`,
    );
    // Deletion is soft, so no cascade fires: without this a deleted project keeps paging.
    expect(sql).toContain("JOIN projects p ON p.id = a.project_id AND p.delete_time IS NULL");
  });

  it("orders each project by due time, leaving the unscheduled last", async () => {
    await claimDueAlerts(TICK);
    const sql = claimSql().replace(/\s+/g, " ");

    // Null `nextRunAt` is "due immediately": a burst of new rules would lead every
    // project's slice and preempt the schedule. Within a project the schedule goes first.
    expect(sql).toContain(
      "PARTITION BY a.project_id ORDER BY a.next_run_at ASC NULLS LAST, a.create_time ASC",
    );
    expect(sql).not.toContain("NULLS FIRST");
  });

  it("deals the budget across projects over the whole due set", async () => {
    await claimDueAlerts(TICK);
    const sql = claimSql().replace(/\s+/g, " ");

    // Depth before due time: every project gives up a rule before any project takes
    // a second, so one project's backlog cannot fill the budget.
    expect(sql).toContain(
      `ORDER BY depth ASC, next_run_at ASC NULLS LAST, create_time ASC LIMIT ${ALERT_CLAIM_LIMIT}`,
    );
    // The budget is the only cap. A cap on a globally-ordered read ahead of the
    // numbering let a project with a large due set push every other one past it.
    expect(sql.match(/\bLIMIT\b/g)).toHaveLength(1);
  });
});

describe("claimDueAlerts — taking ownership", () => {
  it("claims the whole batch in one round-trip", async () => {
    queryRaw.mockResolvedValue([row(), row({ id: "alert-2" })]);

    const claims = await claimDueAlerts(TICK);

    // One write per due rule was 500 round-trips a minute at a full tick, against
    // the pool the detector consumers share.
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(updateMany).not.toHaveBeenCalled();
    expect(claims.map((claim) => claim.rule.id)).toEqual(["alert-1", "alert-2"]);
    expect(claims.every((claim) => claim.claimStamp === TICK.now)).toBe(true);
  });

  it("stamps the claim under a lock an overlapping tick passes over", async () => {
    await claimDueAlerts(TICK);
    const sql = claimSql();

    // The mutex, in place of the per-row CAS on `lastClaimedAt`: a row another tick
    // holds is skipped rather than waited on, so neither tick claims it twice.
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    // Taken once over the chosen set rather than folded back into the UPDATE.
    expect(sql).toContain("locked AS MATERIALIZED");
    expect(sql).toContain(`last_claimed_at = '${NOW.toISOString()}'::timestamp`);
  });

  it("re-checks due-ness at lock time, not just membership in the stale picked set", async () => {
    await claimDueAlerts(TICK);
    const sql = claimSql();

    // `picked` is a snapshot from the start of the statement. SKIP LOCKED alone only
    // excludes a row a concurrent tick still holds, not one it already claimed and
    // committed before this statement reached its own lock — so `locked` repeats the
    // predicate, and Postgres's EvalPlanQual re-checks it against the row's latest
    // committed version before granting the lock.
    const locked = sql.slice(sql.indexOf("locked AS MATERIALIZED"), sql.indexOf("FOR UPDATE"));
    expect(locked).toContain("status = 'ACTIVE'");
    expect(locked).toContain(`next_run_at <= '${NOW.toISOString()}'::timestamp`);
  });

  it("re-arms each row on its own window rather than on one cadence for the tick", async () => {
    await claimDueAlerts(TICK);
    const sql = claimSql();

    // The 1m rule is unchanged; the 2h rule skips the next four ticks entirely.
    expect(sql).toContain(`WHEN '1m' THEN '${TICK_NEXT_RUN.toISOString()}'::timestamp`);
    expect(sql).toContain(`WHEN '2h' THEN '${CAPPED_NEXT_RUN.toISOString()}'::timestamp`);
    // No window to derive a cadence from, so it keeps the tick's.
    expect(sql).toContain(`ELSE '${TICK_NEXT_RUN.toISOString()}'::timestamp`);
  });

  it("has a re-arm for every window the build can read", async () => {
    await claimDueAlerts(TICK);
    const sql = claimSql();

    // A token the statement has no branch for takes the fallback silently and is
    // re-measured every minute, which is the cost the cadence exists to avoid.
    for (const window of Object.keys(ALERT_WINDOWS)) {
      expect(sql).toContain(`WHEN '${window}' THEN`);
    }
  });

  it("reads back the last delivery, and Slack's settings only for a page that failed", async () => {
    await claimDueAlerts(TICK);
    const sql = claimSql().replace(/\s+/g, " ");

    // A page that never went out for want of Slack is retried once Slack is set up,
    // so the tick needs both sides of that comparison without a query per rule.
    expect(sql).toContain('last_notify_at AS "lastNotifyAt"');
    // What the page said, which the rule's own severity may have moved on from.
    expect(sql).toContain('last_notify_severity AS "lastNotifySeverity"');
    expect(sql).toContain(
      "CASE WHEN last_notify_status = 'FAILED' OR last_notify_error = 'partial-slack-failed' THEN",
    );
    expect(sql).toContain("JOIN slack_integrations s ON s.workspace_id = sp.workspace_id");
    expect(sql).toContain('END AS "slackUpdatedAt"');
  });

  it("returns nothing when every candidate was already held elsewhere", async () => {
    expect(await claimDueAlerts(TICK)).toEqual([]);
  });

  it("discards a row it cannot parse, which the statement has already re-armed", async () => {
    // The re-arm is read off the raw `window` column inside the claim for exactly
    // this reason: an unevaluable row still needs `nextRunAt` advanced, or it stays due.
    queryRaw.mockResolvedValue([row({ window: "24h" })]);

    expect(await claimDueAlerts(TICK)).toEqual([]);
  });

  it("parks the rows it will never be able to evaluate, with the reason on them", async () => {
    // `nextRunAt` still advances, so without the park such a row is re-read and
    // re-written every cadence while the owner reads a severity that is frozen,
    // an empty error column, and no sign the rule will never fire again.
    queryRaw.mockResolvedValue([row({ window: "24h" }), row({ id: "alert-2", window: "24h" })]);
    updateMany.mockResolvedValue({ count: 2 });

    await claimDueAlerts(TICK);

    // One write for the batch: they carry the same reason under the same claim
    // stamp, so there is nothing per-row left to say.
    expect(updateMany).toHaveBeenCalledTimes(1);
    const [args] = updateMany.mock.calls[0] as [{ where: unknown; data: Record<string, unknown> }];
    // The same CAS as the plain failure record: a rule a later tick re-claimed, or
    // one the owner paused mid-evaluation, is not this tick's to park.
    expect(args.where).toEqual({
      id: { in: ["alert-1", "alert-2"] },
      status: "ACTIVE",
      lastClaimedAt: TICK.now,
    });
    expect(args.data.status).toBe("PARKED");
    expect(args.data.lastError).toContain("cannot be evaluated");
    expect(args.data.lastErrorAt).toBeInstanceOf(Date);
  });

  it("keeps an unwritable park to itself rather than losing the rest of the batch", async () => {
    queryRaw.mockResolvedValue([row({ window: "24h" }), row({ id: "alert-2" })]);
    updateMany.mockRejectedValue(new Error("pool timeout"));

    expect((await claimDueAlerts(TICK)).map((claim) => claim.rule.id)).toEqual(["alert-2"]);
  });

  it("falls back to recording the failure when the park write itself throws", async () => {
    // Otherwise the row stays ACTIVE with `nextRunAt` already advanced and no
    // recorded reason at all: a silent, indefinite retry with nothing to show
    // the owner. The evaluator's own park path (parkRule in scheduler.ts) has
    // the same fallback.
    queryRaw.mockResolvedValue([row({ window: "24h" })]);
    updateMany.mockImplementation(async (args) => {
      const data = args.data as Record<string, unknown>;
      if (data.status === "PARKED") throw new Error("pool timeout");
      return { count: 1 };
    });

    expect(await claimDueAlerts(TICK)).toEqual([]);

    const fallback = updateMany.mock.calls.at(-1)?.[0] as {
      where: unknown;
      data: Record<string, unknown>;
    };
    expect(fallback.where).toEqual({
      id: { in: ["alert-1"] },
      status: "ACTIVE",
      lastClaimedAt: TICK.now,
    });
    expect(fallback.data.status).toBeUndefined();
    expect(fallback.data.lastError).toContain("cannot be evaluated");
  });
});

describe("completeAlertEvaluation", () => {
  it("drops recipients from a prior incident when a new breach opens", async () => {
    await completeAlertEvaluation({
      alertId: "a",
      claimStamp: NOW,
      previousAlertedAt: null,
      startsPage: true,
      state: { severity: "ALERT", severityChangedAt: NOW, alertedAt: NOW },
      evaluatedAt: NOW,
    });
    expect(updateMany.mock.calls[0][0].data).toMatchObject({
      pageDeliveredAt: null,
      pageSlackChannelId: null,
      pageEmailRecipient: null,
    });
  });

  it("writes both clocks under a CAS on the claim stamp, ACTIVE, and the state it decided from", async () => {
    const written = await completeAlertEvaluation({
      alertId: "alert-1",
      claimStamp: NOW,
      previousAlertedAt: null,
      state: { severity: "ALERT", severityChangedAt: TICK.boundary, alertedAt: TICK.boundary },
      evaluatedAt: TICK.boundary,
    });

    expect(written).toBe(true);
    expect(updateMany.mock.calls[0][0]).toEqual({
      where: { id: "alert-1", status: "ACTIVE", lastClaimedAt: NOW, alertedAt: null },
      data: {
        severity: "ALERT",
        severityChangedAt: TICK.boundary,
        alertedAt: TICK.boundary,
        lastEvaluatedAt: TICK.boundary,
        lastError: null,
        lastErrorAt: null,
      },
    });
  });

  it("records the reason the completion carries, truncated to the cell it is read in", async () => {
    const failedAt = new Date("2026-08-12T10:37:05.000Z");
    const state = { severity: "OK" as const, severityChangedAt: null, alertedAt: null };

    await completeAlertEvaluation({
      alertId: "alert-1",
      claimStamp: NOW,
      previousAlertedAt: null,
      state,
      evaluatedAt: TICK.boundary,
      error: { message: "notification not delivered (no-channel)", at: failedAt },
    });
    await completeAlertEvaluation({
      alertId: "alert-1",
      claimStamp: NOW,
      previousAlertedAt: null,
      state,
      evaluatedAt: TICK.boundary,
      error: { message: "x".repeat(900), at: NOW },
    });

    const dataOf = (index: number) =>
      (updateMany.mock.calls[index][0] as { data: Record<string, unknown> }).data;
    expect(dataOf(0).lastError).toBe("notification not delivered (no-channel)");
    expect(dataOf(0).lastErrorAt).toBe(failedAt);
    expect(dataOf(1).lastError as string).toHaveLength(500);
    expect(dataOf(1).lastError as string).toMatch(/\.\.\.$/);
  });

  it("reports false when the CAS matched no row", async () => {
    updateMany.mockResolvedValue({ count: 0 });

    expect(
      await completeAlertEvaluation({
        alertId: "alert-1",
        claimStamp: NOW,
        previousAlertedAt: null,
        state: { severity: "OK", severityChangedAt: null, alertedAt: null },
        evaluatedAt: TICK.boundary,
      }),
    ).toBe(false);
  });
});

describe("recordAlertEvaluationFailure", () => {
  const failedAt = new Date("2026-08-12T10:37:09.000Z");

  it("writes the reason under the same CAS, leaving lastEvaluatedAt to mean the last good run", async () => {
    await recordAlertEvaluationFailure({
      alertId: "alert-1",
      claimStamp: NOW,
      error: { message: "the evaluator returned no result for this rule", at: failedAt },
    });

    expect(updateMany.mock.calls[0][0]).toEqual({
      where: { id: "alert-1", status: "ACTIVE", lastClaimedAt: NOW },
      data: {
        lastError: "the evaluator returned no result for this rule",
        lastErrorAt: failedAt,
      },
    });
  });

  it("reports false when a later tick has already re-claimed the rule", async () => {
    updateMany.mockResolvedValue({ count: 0 });

    expect(
      await recordAlertEvaluationFailure({
        alertId: "alert-1",
        claimStamp: NOW,
        error: { message: "boom", at: failedAt },
      }),
    ).toBe(false);
  });
});

describe("parkAlertRule", () => {
  const parkedAt = new Date("2026-08-12T10:37:09.000Z");

  it("stops the rule under the same CAS the failure record uses", async () => {
    // ACTIVE and the claim stamp together: a rule the owner paused, or one a
    // later tick re-claimed, is not this tick's to park.
    await parkAlertRule({
      alertId: "alert-1",
      claimStamp: NOW,
      error: { message: "measure: Unknown alert measure 'clicks'", at: parkedAt },
    });

    expect(updateMany.mock.calls[0][0]).toEqual({
      where: { id: "alert-1", status: "ACTIVE", lastClaimedAt: NOW },
      data: {
        status: "PARKED",
        lastError: "measure: Unknown alert measure 'clicks'",
        lastErrorAt: parkedAt,
      },
    });
  });

  it("truncates the reason to the cell it is read in", async () => {
    await parkAlertRule({
      alertId: "alert-1",
      claimStamp: NOW,
      error: { message: "x".repeat(900), at: parkedAt },
    });

    const { data } = updateMany.mock.calls[0][0] as { data: Record<string, string> };
    expect(data.lastError).toHaveLength(500);
    expect(data.lastError).toMatch(/\.\.\.$/);
  });

  it("reports false when the CAS matched no row", async () => {
    updateMany.mockResolvedValue({ count: 0 });

    expect(
      await parkAlertRule({
        alertId: "alert-1",
        claimStamp: NOW,
        error: { message: "boom", at: parkedAt },
      }),
    ).toBe(false);
  });
});

describe("revertAlertEmissionState", () => {
  const EMITTED_AT = TICK.boundary;
  const REVERTED_AT = new Date("2026-08-12T11:07:00.000Z");
  const PRIOR_STATE = {
    severity: "OK" as const,
    severityChangedAt: new Date("2026-08-12T09:00:00.000Z"),
    alertedAt: null,
  };

  const revertOf = () => ({
    alertId: "alert-1",
    emittedSeverity: "ALERT" as const,
    emittedAt: EMITTED_AT,
    priorState: PRIOR_STATE,
    error: { message: "notification not delivered (no-channel)", at: REVERTED_AT },
  });

  /**
   * The row as the emission left it, half an hour before the delivery gave up.
   * `lastClaimedAt` has moved on because every tick since re-claimed the rule.
   */
  const emittedRow = (overrides: Record<string, unknown> = {}) => ({
    id: "alert-1",
    status: "ACTIVE",
    severity: "ALERT",
    alertedAt: EMITTED_AT,
    lastClaimedAt: new Date("2026-08-12T11:06:00.000Z"),
    ...overrides,
  });

  /** Matches the way the row would, so a refusal is the predicate's doing. */
  const rowUnderTest = (stored: Record<string, unknown>): void => {
    updateMany.mockImplementation(async (args) => {
      const where = args.where as Record<string, unknown>;
      const matches = matchesAlertWhere(stored, where);
      return { count: matches ? 1 : 0 };
    });
  };

  it("undoes the emission on a rule every tick since has re-claimed", async () => {
    rowUnderTest(emittedRow());

    expect(await revertAlertEmissionState(revertOf())).toBe(true);
    expect(updateMany.mock.calls[0][0]).toEqual({
      where: {
        id: "alert-1",
        status: "ACTIVE",
        severity: "ALERT",
        alertedAt: EMITTED_AT,
        AND: [
          {
            OR: [
              { slackDeliveredEmissionAt: null },
              { slackDeliveredEmissionAt: { not: EMITTED_AT } },
            ],
          },
          {
            OR: [
              { emailDeliveredEmissionAt: null },
              { emailDeliveredEmissionAt: { not: EMITTED_AT } },
            ],
          },
        ],
      },
      data: {
        severity: "OK",
        severityChangedAt: PRIOR_STATE.severityChangedAt,
        alertedAt: null,
        lastError: "notification not delivered (no-channel)",
        lastErrorAt: REVERTED_AT,
      },
    });
  });

  it.each(["slackDeliveredEmissionAt", "emailDeliveredEmissionAt"])(
    "protects a receipted emission from a lost enqueue acknowledgement (%s)",
    async (field) => {
      rowUnderTest(emittedRow({ [field]: EMITTED_AT }));
      expect(await revertAlertEmissionState(revertOf())).toBe(false);
      rowUnderTest(emittedRow({ [field]: PRIOR_STATE.severityChangedAt }));
      expect(await revertAlertEmissionState(revertOf())).toBe(true);
    },
  );

  it("leaves lastEvaluatedAt where the ticks since put it", async () => {
    // Those evaluations really happened; only the emission is being taken back.
    rowUnderTest(emittedRow());
    await revertAlertEmissionState(revertOf());

    const { data } = updateMany.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(data).not.toHaveProperty("lastEvaluatedAt");
  });

  it("refuses a rule whose severity has moved since the emission", async () => {
    // The breach resolved on its own, so there is nothing left to re-announce.
    rowUnderTest(emittedRow({ severity: "OK", alertedAt: EMITTED_AT }));

    expect(await revertAlertEmissionState(revertOf())).toBe(false);
  });

  it("refuses a rule a later emission has already re-stamped", async () => {
    // Rewinding here would move the renotify clock back behind a page that was
    // delivered.
    rowUnderTest(emittedRow({ alertedAt: new Date("2026-08-12T11:00:00.000Z") }));

    expect(await revertAlertEmissionState(revertOf())).toBe(false);
  });

  it("refuses a rule that is no longer ACTIVE", async () => {
    rowUnderTest(emittedRow({ status: "PAUSED" }));

    expect(await revertAlertEmissionState(revertOf())).toBe(false);
  });

  describe("an ALERT page an empty window has carried into NO_DATA", () => {
    // The window after the emission read nothing: the rule moved to NO_DATA and kept
    // the page's stamp, so the row still holds this page open.
    const GAP_SINCE = new Date("2026-08-12T10:38:00.000Z");
    const gapRow = (overrides: Record<string, unknown> = {}) =>
      emittedRow({ severity: "NO_DATA", severityChangedAt: GAP_SINCE, ...overrides });

    it("is taken back while the rule stays in the gap the evaluations since read", async () => {
      rowUnderTest(gapRow());

      expect(await revertAlertEmissionState(revertOf())).toBe(true);
      expect(updateMany).toHaveBeenCalledTimes(2);
      expect(updateMany.mock.calls[1][0]).toEqual({
        where: {
          id: "alert-1",
          status: "ACTIVE",
          severity: "NO_DATA",
          alertedAt: EMITTED_AT,
          AND: [
            {
              OR: [
                { slackDeliveredEmissionAt: null },
                { slackDeliveredEmissionAt: { not: EMITTED_AT } },
              ],
            },
            {
              OR: [
                { emailDeliveredEmissionAt: null },
                { emailDeliveredEmissionAt: { not: EMITTED_AT } },
              ],
            },
          ],
        },
        data: {
          alertedAt: null,
          lastError: "notification not delivered (no-channel)",
          lastErrorAt: REVERTED_AT,
        },
      });
    });

    it.each([
      ["no longer ACTIVE", { status: "PAUSED" }],
      ["re-stamped by a later emission", { alertedAt: new Date("2026-08-12T11:00:00.000Z") }],
      ["already receipted", { slackDeliveredEmissionAt: EMITTED_AT }],
    ])("is refused on a rule %s", async (_label, overrides) => {
      rowUnderTest(gapRow(overrides));

      expect(await revertAlertEmissionState(revertOf())).toBe(false);
    });

    it("is the only emission a gap carries: a recovery on that row is refused", async () => {
      rowUnderTest(gapRow());

      expect(await revertAlertEmissionState({ ...revertOf(), emittedSeverity: "OK" })).toBe(false);
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    // What the state before the page leaves in the gap, asked of the real state machine.
    const NEXT_TICK = new Date("2026-08-12T11:08:00.000Z");
    const OFF: AlertRenotify = { mode: "OFF" };
    const stateAfterRevert = async (priorState: AlertRuntimeState): Promise<AlertRuntimeState> => {
      const stored: Record<string, unknown> = gapRow();
      updateMany.mockImplementation(async (args) => {
        const matches = matchesAlertWhere(stored, args.where as Record<string, unknown>);
        if (matches) Object.assign(stored, args.data);
        return { count: matches ? 1 : 0 };
      });
      expect(await revertAlertEmissionState({ ...revertOf(), priorState })).toBe(true);
      return {
        severity: stored.severity as AlertRuntimeState["severity"],
        severityChangedAt: stored.severityChangedAt as Date | null,
        alertedAt: stored.alertedAt as Date | null,
      };
    };

    it("drops an earlier recovery's stamp: the next breach pages, an OK stays quiet", async () => {
      // The rule paged and recovered before, and the recovery stamped `alertedAt`. Put
      // back on NO_DATA, that stamp would read as a page still open, one nobody received.
      const RECOVERED_AT = new Date("2026-08-12T10:10:00.000Z");
      const state = await stateAfterRevert({
        severity: "OK",
        severityChangedAt: RECOVERED_AT,
        alertedAt: RECOVERED_AT,
      });

      expect(state).toEqual({ severity: "NO_DATA", severityChangedAt: GAP_SINCE, alertedAt: null });
      expect(applyAlertStateMachine(state, "ALERT", NEXT_TICK, OFF).emit).toBe(true);
      expect(applyAlertStateMachine(state, "OK", NEXT_TICK, OFF).emit).toBe(false);
    });

    it("keeps a page the state before it still held open, as for a renotify", async () => {
      const PAGED_AT = new Date("2026-08-12T10:05:00.000Z");
      const state = await stateAfterRevert({
        severity: "ALERT",
        severityChangedAt: PAGED_AT,
        alertedAt: PAGED_AT,
      });

      expect(state).toEqual({
        severity: "NO_DATA",
        severityChangedAt: GAP_SINCE,
        alertedAt: PAGED_AT,
      });
      // That page went out, so its all-clear is still owed.
      expect(applyAlertStateMachine(state, "OK", NEXT_TICK, OFF).emit).toBe(true);
    });

    it("lets a gap the state before it was already in go on from its own start", async () => {
      // Under NOTIFY that gap was paged, and the page taken back was the breach ending it.
      const GAP_OPENED = new Date("2026-08-12T10:00:00.000Z");
      const GAP_PAGED = new Date("2026-08-12T10:05:00.000Z");
      const prior = {
        severity: "NO_DATA" as const,
        severityChangedAt: GAP_OPENED,
        alertedAt: GAP_PAGED,
      };
      const state = await stateAfterRevert(prior);

      expect(state).toEqual(prior);
      const breach = applyAlertStateMachine(state, "ALERT", NEXT_TICK, OFF, "NOTIFY", "1m");
      expect(breach.emit).toBe(true);
    });
  });
});

describe("a compensation that lands while the tick it raced is still at the evaluator", () => {
  const EMITTED_AT = new Date("2026-08-12T11:50:00.000Z");
  const BOUNDARY = new Date("2026-08-12T12:00:00.000Z");
  const CLAIM = new Date("2026-08-12T12:00:00.400Z");
  const GAVE_UP_AT = new Date("2026-08-12T12:00:05.000Z");
  const CHANGED_AT = new Date("2026-08-12T09:00:00.000Z");
  const OFF: AlertRenotify = { mode: "OFF" };
  const EVERY_10: AlertRenotify = { mode: "EVERY", intervalMinutes: 10 };

  /** One row that answers a CAS the way the database would and then takes the write. */
  function rowStore(initial: Record<string, unknown>) {
    const store = { row: initial };
    updateMany.mockImplementation(async (args) => {
      const current = store.row;
      const matches = matchesAlertWhere(current, args.where as Record<string, unknown>);
      if (!matches) return { count: 0 };
      store.row = { ...current, ...(args.data as Record<string, unknown>) };
      return { count: 1 };
    });
    return store;
  }

  /** The row as the 11:50 emission left it, re-claimed by the 12:00 tick. */
  const emittedRow = () => ({
    id: "alert-1",
    status: "ACTIVE",
    severity: "ALERT",
    severityChangedAt: EMITTED_AT,
    alertedAt: EMITTED_AT,
    lastClaimedAt: CLAIM,
  });

  const stateOf = (row: Record<string, unknown>): AlertRuntimeState => ({
    severity: row.severity as AlertRuntimeState["severity"],
    severityChangedAt: row.severityChangedAt as Date | null,
    alertedAt: row.alertedAt as Date | null,
  });

  /** 12:00:05, after half an hour of retries: the page provably never arrived. */
  const giveThePageBack = async (): Promise<boolean> =>
    await revertAlertEmissionState({
      alertId: "alert-1",
      emittedSeverity: "ALERT",
      emittedAt: EMITTED_AT,
      priorState: { severity: "OK", severityChangedAt: CHANGED_AT, alertedAt: null },
      error: { message: "notification not delivered (retries-exhausted)", at: GAVE_UP_AT },
    });

  it("survives the completion of that tick, and the breach is announced afresh", async () => {
    const store = rowStore(emittedRow());
    // 12:00 read (ALERT, 11:50) and sent the batch to the evaluator.
    const previous = stateOf(store.row);

    expect(await giveThePageBack()).toBe(true);
    expect(store.row).toMatchObject({ severity: "OK", alertedAt: null });

    // 12:00:20, the evaluator answers: still breaching, and against the state
    // this tick read, an outstanding page means there is nothing to say.
    const transition = applyAlertStateMachine(previous, "ALERT", BOUNDARY, OFF);
    expect(transition.emit).toBe(false);
    const written = await completeAlertEvaluation({
      alertId: "alert-1",
      claimStamp: CLAIM,
      previousAlertedAt: previous.alertedAt,
      state: transition.nextState,
      evaluatedAt: BOUNDARY,
    });

    // A compensation never moves the claim token, so this is the only thing
    // between the rollback and being written straight back over.
    expect(written).toBe(false);
    expect(store.row).toMatchObject({ severity: "OK", alertedAt: null });
    // Which is the point of the rollback: the next tick has a breach to raise.
    expect(
      applyAlertStateMachine(stateOf(store.row), "ALERT", new Date("2026-08-12T12:01:00.000Z"), OFF)
        .emit,
    ).toBe(true);
  });

  it.each([
    // An all-clear for a page the rollback said nobody ever received.
    ["a recovery reached the evaluator first", "OK" as const, OFF],
    // A renotify re-pinning the very state the rollback retracted.
    ["a renotify came due in the same window", "ALERT" as const, EVERY_10],
  ])("takes no write when %s", async (_label, severity, renotify) => {
    const store = rowStore(emittedRow());
    const previous = stateOf(store.row);

    await giveThePageBack();

    const transition = applyAlertStateMachine(previous, severity, BOUNDARY, renotify);
    expect(transition.emit).toBe(true);
    const written = await completeAlertEvaluation({
      alertId: "alert-1",
      claimStamp: CLAIM,
      previousAlertedAt: previous.alertedAt,
      state: transition.nextState,
      evaluatedAt: BOUNDARY,
    });

    // False also stops the scheduler enqueueing, which is what keeps the
    // message itself from going out on a decision the row no longer supports.
    expect(written).toBe(false);
    expect(store.row).toMatchObject({ severity: "OK", alertedAt: null });
  });

  it("still writes when nothing raced it", async () => {
    const store = rowStore(emittedRow());
    const previous = stateOf(store.row);
    const transition = applyAlertStateMachine(previous, "OK", BOUNDARY, OFF);

    const written = await completeAlertEvaluation({
      alertId: "alert-1",
      claimStamp: CLAIM,
      previousAlertedAt: previous.alertedAt,
      state: transition.nextState,
      evaluatedAt: BOUNDARY,
    });

    expect(written).toBe(true);
    expect(store.row).toMatchObject({ severity: "OK", alertedAt: BOUNDARY });
  });
});

describe("the delivered-page flag", () => {
  const delivery = {
    alertId: "alert-1",
    emittedAt: new Date("2026-08-12T10:30:00.000Z"),
    at: new Date("2026-08-12T10:30:04.000Z"),
  };

  it("is set at the delivery's instant, only while the row carries that emission", async () => {
    await recordAlertPageDelivered(delivery);
    // No severity: a gap that carries the page open moves the row to NO_DATA without
    // ending the breach the channel saw, and the page must still count.
    expect(updateMany.mock.calls[0][0]).toEqual({
      where: { id: "alert-1", alertedAt: delivery.emittedAt },
      data: { pageDeliveredAt: delivery.at },
    });
  });

  it("is cleared only while the row is still that recovery", async () => {
    await clearAlertPageDelivered(delivery);
    // A recovery that settles late finds a newer breach's stamp and leaves its flag alone.
    expect(updateMany.mock.calls[0][0]).toEqual({
      where: { id: "alert-1", severity: "OK", alertedAt: delivery.emittedAt },
      data: { pageDeliveredAt: null },
    });
  });

  it("says so when the row has moved on, rather than look like a landed write", async () => {
    const info = vi.spyOn(console, "log").mockImplementation(() => {});
    updateMany.mockResolvedValue({ count: 0 });

    await recordAlertPageDelivered(delivery);
    await clearAlertPageDelivered(delivery);

    expect(info.mock.calls.map(([line]) => String(line))).toEqual([
      expect.stringContaining("page delivery not recorded alert=alert-1"),
      expect.stringContaining("page delivery not cleared alert=alert-1"),
    ]);
  });

  it("never throws: the page it reports on was delivered either way", async () => {
    updateMany.mockRejectedValue(new Error("pool exhausted"));

    await expect(recordAlertPageDelivered(delivery)).resolves.toBeUndefined();
    await expect(clearAlertPageDelivered(delivery)).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalledTimes(2);
  });
});

describe("recordAlertNotifyOutcome", () => {
  const at = new Date("2026-08-12T10:40:00.000Z");

  it("records a delivery against the rule alone, with no claim to match on", async () => {
    await recordAlertNotifyOutcome({
      alertId: "alert-1",
      status: "DELIVERED",
      severity: "ALERT",
      error: null,
      at,
    });

    expect(updateMany.mock.calls[0][0]).toEqual({
      where: { id: "alert-1" },
      data: {
        lastNotifyStatus: "DELIVERED",
        lastNotifyError: null,
        lastNotifyAt: at,
        lastNotifySeverity: "ALERT",
      },
    });
  });

  it("holds a superseded job's outcome behind anything recorded since its emission", async () => {
    // These settle out of order: a recovery still retrying at 12:20 reports on
    // the 12:05 emission, long after the 12:10 page delivered. Overwriting that
    // would leave a delivered page reading as undelivered.
    const emittedAt = new Date("2026-08-12T10:05:00.000Z");
    await recordAlertNotifyOutcome({
      alertId: "alert-1",
      status: "SUPERSEDED",
      severity: "OK",
      error: "superseded",
      at,
      notAfter: emittedAt,
    });

    expect(updateMany.mock.calls[0][0]).toEqual({
      where: {
        id: "alert-1",
        OR: [{ lastNotifyAt: null }, { lastNotifyAt: { lt: emittedAt } }],
      },
      data: {
        lastNotifyStatus: "SUPERSEDED",
        lastNotifyError: "superseded",
        lastNotifyAt: at,
        lastNotifySeverity: "OK",
      },
    });
  });

  it("swallows its own write failure, so a sent page is never sent twice", async () => {
    updateMany.mockRejectedValue(new Error("pool timeout"));

    await expect(
      recordAlertNotifyOutcome({
        alertId: "alert-1",
        status: "DELIVERED",
        severity: "ALERT",
        error: null,
        at,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("the close an edit or a resume left on the rule", () => {
  const marker = {
    reason: "edited" as const,
    actorUserId: "user-1",
    at: "2026-08-12T10:36:00.000Z",
  };

  it("is flagged by the claim itself, from the row the tick evaluates", async () => {
    queryRaw.mockResolvedValue([
      { ...row(), hasPendingClose: true },
      { ...row({ id: "alert-2" }), hasPendingClose: false },
      row({ id: "alert-3" }),
    ]);

    const claims = await claimDueAlerts(TICK);

    // One snapshot for both: read apart, an edit landing between the two reads
    // would have its new page sent ahead of the close it owes.
    expect(queryRaw.mock.calls[0][0].sql).toContain(
      'pending_close IS NOT NULL AS "hasPendingClose"',
    );
    expect(claims.map((claim) => claim.hasPendingClose)).toEqual([true, false, false]);
  });

  it("is read apart only for the rules no claim will reach: paused and parked", async () => {
    queryRaw.mockResolvedValue([{ id: "alert-9", projectId: "proj-1", name: "Paused rule" }]);

    expect(await readStoppedAlertCloses()).toEqual([
      { alertId: "alert-9", projectId: "proj-1", name: "Paused rule" },
    ]);

    const { sql, values } = queryRaw.mock.calls[0][0];
    expect(sql).toContain("a.pending_close IS NOT NULL");
    // An ACTIVE rule's close belongs to the tick that claims it, which alone
    // knows whether a new page is about to follow.
    expect(sql).toContain("a.status <>");
    expect(values).toContain("ACTIVE");
    expect(sql).toContain("p.delete_time IS NULL");
    expect(values).toContain(ALERT_CLAIM_LIMIT);
  });

  it("is taken by reading and clearing the marker in one statement", async () => {
    queryRaw.mockResolvedValue([{ pendingClose: marker }]);

    expect(await takeAlertPendingClose("alert-1")).toEqual(marker);

    const { sql, values } = queryRaw.mock.calls[0][0];
    // The lock is what makes the marker a mutex, and returning the value that was
    // cleared is what stops a caller sending a close older than the one it took.
    expect(sql).toContain("FOR UPDATE");
    expect(sql).toContain("UPDATE alerts SET pending_close = NULL");
    expect(sql).toContain('RETURNING taken.pending_close AS "pendingClose"');
    expect(values).toEqual(["alert-1"]);
    // A paused rule's close is still owed.
    expect(sql).not.toContain("status");
  });

  it("is not this caller's to send once another tick has taken it", async () => {
    queryRaw.mockResolvedValue([]);
    expect(await takeAlertPendingClose("alert-1")).toBeNull();
  });

  it("clears a stored value that is not a marker rather than finding it every tick", async () => {
    queryRaw.mockResolvedValue([{ pendingClose: { reason: "renamed" } }]);

    expect(await takeAlertPendingClose("alert-1")).toBeNull();
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("goes back only into an empty marker, so a newer close is never overwritten", async () => {
    expect(await restoreAlertPendingClose("alert-1", marker)).toBe(true);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: "alert-1", pendingClose: { equals: PrismaRuntime.DbNull } },
      data: { pendingClose: marker },
    });

    updateMany.mockResolvedValue({ count: 0 });
    expect(await restoreAlertPendingClose("alert-1", marker)).toBe(false);
  });
});
