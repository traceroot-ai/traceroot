import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { matchesAlertWhere } from "./alert-row.js";
import type { AlertEvaluationRequest, AlertEvaluationResult } from "../evaluator-client.js";
import type { AlertRowLike } from "../rule.js";
import type { AlertTick } from "../tick.js";
import type { AlertQueueJob } from "../../queues/alert-notification-queue.js";

/**
 * One rule driven minute by minute through the real tick (state machine, claim writes,
 * enqueue) and the real notification worker, against a single stored row. Only the
 * edges are faked: the claim statement, the evaluator call, Redis and Slack's HTTP API.
 * A sequence here proves what the two halves do together, where each half's own suite
 * can only write in by hand what it assumes the other one does.
 */

type Row = Record<string, unknown>;
let row: Row = {};

const alertUpdateMany = vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
  if (!matchesAlertWhere(row, where)) return { count: 0 };
  // Prisma leaves a column alone when it is handed undefined.
  for (const [key, value] of Object.entries(data)) if (value !== undefined) row[key] = value;
  return { count: 1 };
});
const evaluateAlerts =
  vi.fn<(request: AlertEvaluationRequest) => Promise<AlertEvaluationResult[]>>();
const postMessage = vi.fn();
const queued: { id: string; data: AlertQueueJob }[] = [];
const workerHandlers = new Map<string, (...a: unknown[]) => unknown>();

// The installer is built from these at import.
vi.hoisted(() => {
  process.env.SLACK_CLIENT_ID ??= "test-client-id";
  process.env.SLACK_CLIENT_SECRET ??= "test-client-secret";
  process.env.SLACK_STATE_SECRET ??= "test-state-secret";
});

vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  decryptKey: (s: string) => `decrypted(${s})`,
  hasEntitlement: () => true,
  prisma: {
    alert: {
      updateMany: (args: { where: Row; data: Row }) => alertUpdateMany(args),
      findUnique: async () => ({
        ...row,
        project: { name: "Checkout", deleteTime: null, workspace: { name: "Acme" } },
      }),
    },
    project: {
      findUnique: async () => ({
        alertConfig: null,
        workspace: {
          billingPlan: "starter",
          slackIntegration: { channelId: "C_ALERTS", botToken: "enc-tok" },
        },
      }),
    },
  },
}));

// The channel lookup stays real; only the HTTP client is replaced.
vi.mock("@traceroot/slack", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/slack")>()),
  createSlackClient: () => ({ chat: { postMessage: (args: unknown) => postMessage(args) } }),
}));

vi.mock("../log.js", () => ({ logInfo: () => {}, logError: () => {} }));

vi.mock("../../queues/alert-notification-queue.js", () => ({
  ALERT_NOTIFICATION_QUEUE: "alert-notification",
  createAlertNotificationQueue: () => ({
    add: async (id: string, data: AlertQueueJob) => {
      queued.push({ id, data: structuredClone(data) });
    },
  }),
  createRedisConnection: () => ({}),
  alertNotificationBackoff: (attemptsMade: number) => attemptsMade * 1000,
  isAlertCloseJob: (data: { kind?: string }) => data.kind === "close",
}));

class FakeWorker {
  on(event: string, handler: (...a: unknown[]) => unknown) {
    workerHandlers.set(event, handler);
    return this;
  }
}
vi.mock("bullmq", () => ({ Queue: class {}, Worker: FakeWorker }));
vi.mock("node-cron", () => ({ default: { schedule: () => ({ stop: () => {} }) } }));

// Only the wire call is faked.
vi.mock("../evaluator-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../evaluator-client.js")>()),
  evaluateAlerts: (request: AlertEvaluationRequest) => evaluateAlerts(request),
}));

// The claim is one SQL statement, modelled here on the row with the re-arm its CASE
// computes. Every other write is the real one, landing on the row through the mock above.
vi.mock("../claim.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../claim.js")>();
  return {
    ...actual,
    claimDueAlerts: async (tick: AlertTick) => {
      const { alertNextRunAt } = await import("../tick.js");
      const { parseAlertRule } = await import("../rule.js");
      const nextRunAt = row.nextRunAt as Date | null;
      if (row.status !== "ACTIVE" || (nextRunAt !== null && nextRunAt > tick.now)) return [];
      row.lastClaimedAt = tick.now;
      row.nextRunAt = alertNextRunAt(tick, row.window as string);
      const rule = parseAlertRule(row as unknown as AlertRowLike);
      return rule === null ? [] : [{ rule, claimStamp: tick.now, hasPendingClose: false }];
    },
    readStoppedAlertCloses: async () => [],
    takeAlertPendingClose: async () => null,
  };
});

const { runAlertTick } = await import("../scheduler.js");
const { processAlertJob, startAlertNotificationWorker } =
  await import("../../notifications/alert-slack.js");

/** 10:21, the tick that reads the breach. */
const BREACH_AT = Date.UTC(2026, 11, 22, 10, 21, 0);
const at = (minute: number, second = 5) => new Date(BREACH_AT + minute * 60_000 + second * 1000);

/** A p95 latency rule on the defaults: HOLD for an empty window, renotify off. */
const newRule: Row = {
  id: "al_1",
  projectId: "proj_1",
  name: "Checkout p95 latency",
  status: "ACTIVE",
  view: "SPANS",
  measure: "latency",
  aggregation: "p95",
  filters: [],
  window: "1m",
  thresholdOperator: ">",
  threshold: 2000,
  renotify: { mode: "OFF" },
  noDataMode: "HOLD",
  slackEnabled: true,
  emailRecipient: null,
  severity: "OK",
  severityChangedAt: null,
  alertedAt: null,
  lastNotifyStatus: null,
  lastNotifyError: null,
  lastNotifyAt: null,
  lastNotifySeverity: null,
  slackUpdatedAt: null,
  pageDeliveredAt: null,
  pageEmailRecipient: null,
  pageSlackChannelId: null,
  slackDeliveredEmissionAt: null,
  emailDeliveredEmissionAt: null,
  lastClaimedAt: null,
  nextRunAt: null,
};

/** The tick `minute` minutes after the breach, reading `value` ms (null: no spans). */
async function tickAt(minute: number, value: number | null): Promise<void> {
  vi.setSystemTime(at(minute));
  evaluateAlerts.mockImplementationOnce(async (request) =>
    request.alerts.map((spec) => ({
      alert_id: spec.alert_id,
      value,
      row_count: value === null ? 0 : 12,
      error: null,
      errorKind: null,
    })),
  );
  await runAlertTick(at(minute));
}

function bullJob(entry: { id: string; data: AlertQueueJob }) {
  const job = {
    id: entry.id,
    data: entry.data,
    updateData: async (next: AlertQueueJob) => {
      job.data = structuredClone(next);
    },
  };
  return job;
}

const slack503 = { code: "slack_webapi_http_error", statusCode: 503 };

/** 10:21 reads 2500 ms over 2000, the page's first attempt meets a 503, 10:22 reads nothing. */
async function breachThenRetryThroughAGap() {
  const before = queued.length;
  await tickAt(0, 2500);
  expect(queued).toHaveLength(before + 1);
  const page = bullJob(queued[before]);

  vi.setSystemTime(at(0, 20));
  postMessage.mockRejectedValueOnce(slack503);
  await expect(processAlertJob(page)).rejects.toBe(slack503);

  await tickAt(1, null);
  // The gap pages nothing and carries the page's stamp, which keeps it outstanding.
  expect(row).toMatchObject({ severity: "NO_DATA", alertedAt: new Date(BREACH_AT) });
  expect(queued).toHaveLength(before + 1);
  return page;
}

/** An earlier breach, paged and recovered, both delivered: the recovery stamps `alertedAt`. */
async function pagedAndRecoveredBefore() {
  await tickAt(-6, 2500);
  await processAlertJob(bullJob(queued[0]));
  await tickAt(-5, 100);
  await processAlertJob(bullJob(queued[1]));
  expect(postMessage).toHaveBeenCalledTimes(2);
  expect(row).toMatchObject({ severity: "OK", alertedAt: new Date(BREACH_AT - 5 * 60_000) });
}

/** Slack stays down past the job's budget, here at 10:22:50. */
async function attemptsRunOut(page: ReturnType<typeof bullJob>) {
  vi.setSystemTime(at(1, 50));
  workerHandlers.get("failed")?.(
    { id: page.id, attemptsMade: 12, opts: { attempts: 12 }, data: page.data },
    new Error("service_unavailable"),
  );
  await vi.waitFor(() => expect(row.lastNotifyError).toBe("retries-exhausted"));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  queued.length = 0;
  workerHandlers.clear();
  evaluateAlerts.mockReset();
  postMessage.mockReset().mockResolvedValue({ ok: true, ts: "1.2" });
  alertUpdateMany.mockClear();
  row = { ...newRule };
});

afterEach(() => {
  vi.useRealTimers();
});

describe("an ALERT page still retrying when the next window reads empty", () => {
  it.each(["HOLD", "NOTIFY"])(
    "is delivered on its retry under %s, and the breach is paged once",
    async (noDataMode) => {
      row.noDataMode = noDataMode;
      const page = await breachThenRetryThroughAGap();

      vi.setSystemTime(at(1, 30));
      await processAlertJob(page);
      expect(postMessage).toHaveBeenCalledTimes(2);
      expect(row.lastNotifyStatus).toBe("DELIVERED");
      expect(row.pageDeliveredAt).toEqual(at(1, 30));

      // The breach goes on, and the page it got stands for it.
      for (let minute = 2; minute <= 10; minute += 1) await tickAt(minute, 2600);
      expect(row.severity).toBe("ALERT");
      expect(queued).toHaveLength(1);

      // Its recovery closes the page in the channel that received it.
      await tickAt(11, 100);
      expect(queued).toHaveLength(2);
      vi.setSystemTime(at(11, 10));
      await processAlertJob(bullJob(queued[1]));
      expect(postMessage).toHaveBeenCalledTimes(3);
      expect(postMessage.mock.calls[2][0]).toMatchObject({ channel: "C_ALERTS" });
      expect(row.pageDeliveredAt).toBeNull();
    },
  );

  it.each([
    ["a new rule", false],
    ["a rule that paged and recovered before", true],
  ])(
    "is given back from the gap once its attempts run out on %s, and the next breach pages",
    async (_label, recoveredBefore) => {
      startAlertNotificationWorker();
      if (recoveredBefore) await pagedAndRecoveredBefore();
      const sent = postMessage.mock.calls.length;
      const page = await breachThenRetryThroughAGap();

      await attemptsRunOut(page);
      // No page stands: the gap keeps no stamp, not even an earlier recovery's.
      expect(row).toMatchObject({
        lastNotifyStatus: "COMPENSATED",
        severity: "NO_DATA",
        alertedAt: null,
      });

      // 10:23 breaches again, and with no page outstanding it is announced.
      const before = queued.length;
      await tickAt(2, 2600);
      expect(queued).toHaveLength(before + 1);
      expect(queued[before].data).toMatchObject({ severity: "ALERT", previousSeverity: "NO_DATA" });
      vi.setSystemTime(at(2, 10));
      await processAlertJob(bullJob(queued[before]));
      expect(postMessage).toHaveBeenCalledTimes(sent + 2);
      expect(row.lastNotifyStatus).toBe("DELIVERED");
      expect(row.pageDeliveredAt).toEqual(at(2, 10));
    },
  );

  it("leaves no page open: an OK reading after the gap emits no recovery", async () => {
    startAlertNotificationWorker();
    await pagedAndRecoveredBefore();
    const page = await breachThenRetryThroughAGap();
    await attemptsRunOut(page);
    const before = queued.length;

    // 10:23 reads under the threshold. Nobody received the page: nothing to resolve.
    await tickAt(2, 100);
    expect(row.severity).toBe("OK");
    expect(queued).toHaveLength(before);
  });

  it("control: with a breaching reading between the attempts, the retry delivers", async () => {
    await tickAt(0, 2500);
    const page = bullJob(queued[0]);
    vi.setSystemTime(at(0, 20));
    postMessage.mockRejectedValueOnce(slack503);
    await expect(processAlertJob(page)).rejects.toBe(slack503);

    await tickAt(1, 2550);
    vi.setSystemTime(at(1, 30));
    await processAlertJob(page);
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(row.lastNotifyStatus).toBe("DELIVERED");
    expect(row.pageDeliveredAt).toEqual(at(1, 30));
  });
});
