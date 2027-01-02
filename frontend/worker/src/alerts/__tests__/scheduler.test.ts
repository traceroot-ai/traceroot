import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { AlertFilter, AlertPendingClose } from "@traceroot/core";
import type {
  AlertCompletion,
  AlertEmissionRevert,
  AlertFailureRecord,
  AlertCloseTarget,
  ClaimedAlert,
} from "../claim.js";
import type { AlertLastDelivery, AlertRule } from "../rule.js";
import type { AlertEvaluationRequest, AlertEvaluationResult } from "../evaluator-client.js";
import type { AlertCloseJob, AlertNotification } from "../../queues/alert-notification-queue.js";

const evaluateAlerts =
  vi.fn<(request: AlertEvaluationRequest) => Promise<AlertEvaluationResult[]>>();
const claimDueAlerts = vi.fn<() => Promise<ClaimedAlert[]>>();
const completeAlertEvaluation = vi.fn<(completion: AlertCompletion) => Promise<boolean>>();
const recordAlertEvaluationFailure = vi.fn<(failure: AlertFailureRecord) => Promise<boolean>>();
const parkAlertRule = vi.fn<(failure: AlertFailureRecord) => Promise<boolean>>();
const revertAlertEmissionState = vi.fn<(revert: AlertEmissionRevert) => Promise<boolean>>();
const enqueueAlertNotification = vi.fn<(payload: AlertNotification) => Promise<void>>();
const enqueueAlertClose = vi.fn<(close: Omit<AlertCloseJob, "kind">) => Promise<void>>();
const readStoppedAlertCloses = vi.fn<() => Promise<AlertCloseTarget[]>>();
const takeAlertPendingClose = vi.fn<(alertId: string) => Promise<AlertPendingClose | null>>();
const restoreAlertPendingClose =
  vi.fn<(alertId: string, pendingClose: AlertPendingClose) => Promise<boolean>>();

// Only the wire call is faked: `isSendableAlertSpec` and the chunk size stay
// real, so the partition under test is the one the scheduler actually applies.
vi.mock("../evaluator-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../evaluator-client.js")>();
  return { ...actual, evaluateAlerts };
});

// Everything the scheduler reaches indirectly belongs here too, including `revertAlertEmissionState`.
vi.mock("../claim.js", () => ({
  claimDueAlerts,
  completeAlertEvaluation,
  parkAlertRule,
  readStoppedAlertCloses,
  recordAlertEvaluationFailure,
  restoreAlertPendingClose,
  revertAlertEmissionState,
  takeAlertPendingClose,
}));

vi.mock("../../notifications/alert-slack.js", () => ({
  enqueueAlertClose,
  enqueueAlertNotification,
}));

type CronHandler = () => Promise<void> | void;
const cronSchedule = vi.fn((expression: string, handler: CronHandler) => ({
  expression,
  handler,
  stop: vi.fn(),
}));
vi.mock("node-cron", () => ({
  default: {
    schedule: (expression: string, handler: CronHandler) => cronSchedule(expression, handler),
  },
}));

const { chunk, isAlertsSchedulerEnabled, runAlertTick, startAlertScheduler } =
  await import("../scheduler.js");
const { ALERT_EVALUATION_CHUNK_SIZE, ALERT_EVALUATION_CONCURRENCY } =
  await import("../evaluator-client.js");

const NOW = new Date("2026-08-12T10:37:42.913Z");
const BOUNDARY = new Date("2026-08-12T10:37:00.000Z");
const WINDOW_END = new Date("2026-08-12T10:36:30.000Z");
const WINDOW_START_10M = new Date("2026-08-12T10:26:30.000Z");

const claimWith = (id: string, overrides: Partial<AlertRule> = {}): ClaimedAlert => ({
  rule: {
    id,
    projectId: "proj-1",
    name: `Alert ${id}`,
    view: "SPANS",
    measure: "latency",
    aggregation: "avg",
    filters: [],
    window: "10m",
    thresholdOperator: ">",
    threshold: 100,
    renotify: { mode: "OFF" },
    noDataMode: "HOLD",
    state: { severity: "OK", severityChangedAt: null, alertedAt: null },
    lastDelivery: { status: null, error: null, at: null, severity: null, slackUpdatedAt: null },
    ...overrides,
  },
  claimStamp: NOW,
  hasPendingClose: false,
});

const claimFiltered = (id: string, filters: AlertFilter[]): ClaimedAlert =>
  claimWith(id, { filters });

const okResult = (alertId: string): AlertEvaluationResult => ({
  alert_id: alertId,
  value: 5,
  row_count: 3,
  error: null,
  errorKind: null,
});

const breachResult = (alertId: string, value = 250): AlertEvaluationResult => ({
  alert_id: alertId,
  value,
  row_count: 12,
  error: null,
  errorKind: null,
});

const yieldToLoop = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  cronSchedule.mockClear();
  evaluateAlerts.mockReset().mockResolvedValue([]);
  claimDueAlerts.mockReset().mockResolvedValue([]);
  completeAlertEvaluation.mockReset().mockResolvedValue(true);
  recordAlertEvaluationFailure.mockReset().mockResolvedValue(true);
  parkAlertRule.mockReset().mockResolvedValue(true);
  revertAlertEmissionState.mockReset().mockResolvedValue(true);
  enqueueAlertNotification.mockReset().mockResolvedValue(undefined);
  enqueueAlertClose.mockReset().mockResolvedValue(undefined);
  readStoppedAlertCloses.mockReset().mockResolvedValue([]);
  takeAlertPendingClose.mockReset().mockResolvedValue(null);
  restoreAlertPendingClose.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("chunk", () => {
  it("splits into runs of the requested size, in order, with a short final run", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([1, 2], 25)).toEqual([[1, 2]]);
    expect(chunk([], 25)).toEqual([]);
    // Rather than looping forever on a size below one.
    expect(chunk([1, 2, 3], 0)).toEqual([[1, 2, 3]]);
  });
});

describe("isAlertsSchedulerEnabled", () => {
  it("runs by default and reads both spellings of on and off, in any casing", () => {
    for (const on of [undefined, "", "   ", "true", "TRUE", " true ", "1", "yes", "on", " On "]) {
      expect(isAlertsSchedulerEnabled(on)).toBe(true);
    }
    // An operator reaches for one of these mid-incident.
    for (const off of ["false", " FALSE ", "0", "no", "off", " Off "]) {
      expect(isAlertsSchedulerEnabled(off)).toBe(false);
    }
    expect(console.error).not.toHaveBeenCalled();
  });

  it("warns and turns alerting off on a spelling it cannot read", () => {
    // Setting this at all is deliberate, and the reason to reach for it
    // mid-incident is to stop the paging, so an unreadable value fails closed.
    // It stays a log rather than a throw because throwing took the detector run,
    // RCA and digest workers down with it: they share this boot path.
    for (const value of ["enabled", "True!", "disable", "nope"]) {
      expect(() => isAlertsSchedulerEnabled(value)).not.toThrow();
      expect(isAlertsSchedulerEnabled(value)).toBe(false);
    }

    const warning = (console.error as unknown as ReturnType<typeof vi.fn>).mock
      .calls[0][0] as string;
    expect(warning).toContain('"true"/"1"/"yes"/"on"');
    expect(warning).toContain('"false"/"0"/"no"/"off"');
    expect(warning).toContain("alerting is off");
  });
});

describe("runAlertTick — an unsendable spec is that alert's own failure", () => {
  it("never sends a rejected spec, and leaves its window group's siblings alone", async () => {
    // Grouping is by project and window, so a rejected rule must not remove its
    // group's siblings from the request their window depends on.
    claimDueAlerts.mockResolvedValue([
      claimFiltered("bad-op", [{ field: "status", op: "any of", value: "error" }]),
      claimFiltered("long", [{ field: "status", op: "=", value: "error" }]),
      claimWith("short", { filters: [{ field: "status", op: "=", value: "error" }], window: "1m" }),
    ]);
    evaluateAlerts.mockImplementation(async (request) =>
      request.alerts.map((spec) => okResult(spec.alert_id)),
    );

    await runAlertTick(NOW);

    const requested = evaluateAlerts.mock.calls.map(([request]) =>
      request.alerts.map((spec) => spec.alert_id),
    );
    expect(requested.sort()).toEqual([["long"], ["short"]]);
    expect(completeAlertEvaluation.mock.calls.map(([c]) => c.alertId).sort()).toEqual([
      "long",
      "short",
    ]);
    expect(enqueueAlertNotification).not.toHaveBeenCalled();

    // The reason lands on the rejected rule alone, under this tick's claim stamp.
    // It is a park, not a retry: the backend would refuse this spec every minute.
    expect(recordAlertEvaluationFailure).not.toHaveBeenCalled();
    expect(parkAlertRule).toHaveBeenCalledTimes(1);
    const [parked] = parkAlertRule.mock.calls[0];
    expect(parked.alertId).toBe("bad-op");
    expect(parked.claimStamp).toBe(NOW);
    expect(parked.error.message).toContain("filter the evaluator does not accept");
    expect(parked.error.message).toContain("parked");
    expect(parked.error.at).toBeInstanceOf(Date);
  });
});

describe("runAlertTick — a rejection of the rule rather than of the run", () => {
  const failedResult = (
    alertId: string,
    error: string,
    errorKind: AlertEvaluationResult["errorKind"],
  ): AlertEvaluationResult => ({ alert_id: alertId, value: null, row_count: 0, error, errorKind });

  it("parks the rule the evaluator refused on its spec, and retries the one whose run failed", async () => {
    claimDueAlerts.mockResolvedValue([claimWith("bad-measure"), claimWith("flaky")]);
    evaluateAlerts.mockResolvedValue([
      failedResult("bad-measure", "measure: Unknown alert measure 'clicks'", "spec"),
      failedResult("flaky", "Query execution failed", "query"),
    ]);

    await runAlertTick(NOW);

    expect(parkAlertRule.mock.calls.map(([f]) => f.alertId)).toEqual(["bad-measure"]);
    expect(parkAlertRule.mock.calls[0][0].error.message).toContain("Unknown alert measure");
    expect(recordAlertEvaluationFailure.mock.calls.map(([f]) => f.alertId)).toEqual(["flaky"]);
    expect(completeAlertEvaluation).not.toHaveBeenCalled();
  });

  it("retries a failure a backend too old to classify it left unlabelled", async () => {
    // The field is absent on the wire, so the rule keeps running rather than
    // being stopped on a guess about what the message means.
    claimDueAlerts.mockResolvedValue([claimWith("a")]);
    evaluateAlerts.mockResolvedValue([failedResult("a", "measure: Unknown alert measure", null)]);

    await runAlertTick(NOW);

    expect(parkAlertRule).not.toHaveBeenCalled();
    expect(recordAlertEvaluationFailure.mock.calls.map(([f]) => f.alertId)).toEqual(["a"]);
  });

  it("keeps the rule running when the park write itself fails", async () => {
    // A park that did not land must not read as a stopped rule: the reason is
    // recorded instead and the next tick tries again.
    claimDueAlerts.mockResolvedValue([claimWith("a")]);
    evaluateAlerts.mockResolvedValue([failedResult("a", "view: Unsupported alert view", "spec")]);
    parkAlertRule.mockRejectedValue(new Error("pool timeout"));

    await expect(runAlertTick(NOW)).resolves.toBeUndefined();

    expect(recordAlertEvaluationFailure.mock.calls[0][0].error.message).toContain(
      "Unsupported alert view",
    );
  });
});

describe("runAlertTick — the page a transition produces", () => {
  it("carries the rule's filters on the page, so the message can state them", async () => {
    const filters = [
      { field: "span_kind", op: "=", value: "LLM" },
      { field: "metadata", key: "tenant", op: "contains", value: "acme" },
    ];
    claimDueAlerts.mockResolvedValue([
      claimWith("filtered", {
        filters,
        state: { severity: "OK", severityChangedAt: null, alertedAt: null },
      }),
    ]);
    evaluateAlerts.mockImplementation(async (request) =>
      request.alerts.map((spec) => breachResult(spec.alert_id)),
    );

    await runAlertTick(NOW);

    expect(enqueueAlertNotification).toHaveBeenCalledTimes(1);
    expect(enqueueAlertNotification.mock.calls[0][0].filters).toEqual(filters);
  });

  it("pages on the entry into ALERT, carrying the severity it came from", async () => {
    const changedAt = new Date("2026-08-12T09:00:00.000Z");
    claimDueAlerts.mockResolvedValue([
      claimWith("hot-1", {
        state: { severity: "OK", severityChangedAt: changedAt, alertedAt: null },
      }),
    ]);
    evaluateAlerts.mockResolvedValue([breachResult("hot-1", 250)]);

    await runAlertTick(NOW);

    // The transition's clocks are written before anything is enqueued.
    const [completion] = completeAlertEvaluation.mock.calls[0];
    expect(completion.alertId).toBe("hot-1");
    expect(completion.claimStamp).toBe(NOW);
    expect(completion.evaluatedAt.getTime()).toBe(BOUNDARY.getTime());
    expect(completion.state).toEqual({
      severity: "ALERT",
      severityChangedAt: BOUNDARY,
      alertedAt: BOUNDARY,
    });
    expect(completion.previousAlertedAt).toBeNull();

    expect(enqueueAlertNotification).toHaveBeenCalledTimes(1);
    const [payload] = enqueueAlertNotification.mock.calls[0];
    expect(payload.severity).toBe("ALERT");
    // The severity the rule held before this evaluation, not the one just
    // derived: swapping the two turns every breach into a message reading
    // "OK to OK".
    expect(payload.previousSeverity).toBe("OK");
    expect(payload.value).toBe(250);
    expect(payload.threshold).toBe(100);
    expect(payload.alertId).toBe("hot-1");
    expect(payload.projectId).toBe("proj-1");
    // The rule's filters travel with the notification so the message can state them.
    expect(payload.filters).toEqual([]);
    // The pre-emission state rides along, so a non-delivery can be undone later.
    // No claim token: it is rewritten every minute and the delivery that would
    // match on it retries for half an hour.
    expect(payload.emission).toEqual({
      evaluatedAt: BOUNDARY.getTime(),
      priorSeverity: "OK",
      priorSeverityChangedAt: changedAt.getTime(),
      priorAlertedAt: null,
    });

    // Dated by the tick's window rather than the moment it sent, and the edges
    // the evaluator measured over are the edges the message quotes — otherwise
    // the reader cannot check the number.
    expect(payload.windowEnd.getTime()).toBe(WINDOW_END.getTime());
    expect(payload.windowStart.getTime()).toBe(WINDOW_START_10M.getTime());
    const request = evaluateAlerts.mock.calls[0][0];
    expect(request.windowStart.getTime()).toBe(payload.windowStart.getTime());
    expect(request.windowEnd.getTime()).toBe(payload.windowEnd.getTime());
  });

  it("pages on the recovery out of ALERT, which is the same fields the other way round", async () => {
    const alertedAt = new Date("2026-08-12T10:20:00.000Z");
    claimDueAlerts.mockResolvedValue([
      claimWith("cooled-1", {
        state: { severity: "ALERT", severityChangedAt: alertedAt, alertedAt },
      }),
    ]);
    evaluateAlerts.mockResolvedValue([okResult("cooled-1")]);

    await runAlertTick(NOW);

    const [payload] = enqueueAlertNotification.mock.calls[0];
    expect(payload.severity).toBe("OK");
    expect(payload.previousSeverity).toBe("ALERT");
    expect(payload.value).toBe(5);
  });

  it("settles without paging a severity that did not change, or a window with nothing in it", async () => {
    claimDueAlerts.mockResolvedValue([
      claimWith("steady-1", {
        state: { severity: "ALERT", severityChangedAt: BOUNDARY, alertedAt: BOUNDARY },
      }),
      claimWith("quiet-1"),
    ]);
    evaluateAlerts.mockResolvedValue([
      breachResult("steady-1"),
      { alert_id: "quiet-1", value: null, row_count: 0, error: null, errorKind: null },
    ]);

    await runAlertTick(NOW);

    expect(completeAlertEvaluation.mock.calls.map(([c]) => c.state.severity)).toEqual([
      "ALERT",
      "NO_DATA",
    ]);
    expect(enqueueAlertNotification).not.toHaveBeenCalled();
  });

  it("reads an empty window the way each rule asked for it", async () => {
    const gapSince = new Date("2026-08-12T10:20:00.000Z");
    claimDueAlerts.mockResolvedValue([
      claimWith("silent-1", {
        noDataMode: "NOTIFY",
        state: { severity: "NO_DATA", severityChangedAt: gapSince, alertedAt: null },
      }),
      claimWith("floor-1", { noDataMode: "ZERO", thresholdOperator: "<", threshold: 1 }),
    ]);
    evaluateAlerts.mockResolvedValue([
      { alert_id: "silent-1", value: null, row_count: 0, error: null, errorKind: null },
      { alert_id: "floor-1", value: null, row_count: 0, error: null, errorKind: null },
    ]);

    await runAlertTick(NOW);

    expect(completeAlertEvaluation.mock.calls.map(([c]) => c.state.severity)).toEqual([
      "NO_DATA",
      "ALERT",
    ]);
    expect(
      enqueueAlertNotification.mock.calls.map(([p]) => [p.alertId, p.severity, p.value]),
    ).toEqual([
      ["silent-1", "NO_DATA", null],
      ["floor-1", "ALERT", null],
    ]);
  });

  it("holds a NOTIFY rule's first empty window rather than paging it", async () => {
    claimDueAlerts.mockResolvedValue([claimWith("quiet-2", { noDataMode: "NOTIFY" })]);
    evaluateAlerts.mockResolvedValue([
      { alert_id: "quiet-2", value: null, row_count: 0, error: null, errorKind: null },
    ]);

    await runAlertTick(NOW);

    expect(completeAlertEvaluation.mock.calls[0][0].state).toEqual({
      severity: "NO_DATA",
      severityChangedAt: BOUNDARY,
      alertedAt: null,
    });
    expect(enqueueAlertNotification).not.toHaveBeenCalled();
  });

  it("writes back against the state it decided from, not the claim token alone", async () => {
    // A delivery that gives up mid-tick puts the rule back where it was before
    // the emission and never touches the claim token doing it, so the token on
    // its own cannot tell this result from one nothing has invalidated.
    const alertedAt = new Date("2026-08-12T10:20:00.000Z");
    claimDueAlerts.mockResolvedValue([
      claimWith("hot-1", { state: { severity: "ALERT", severityChangedAt: alertedAt, alertedAt } }),
    ]);
    evaluateAlerts.mockResolvedValue([breachResult("hot-1")]);

    await runAlertTick(NOW);

    expect(completeAlertEvaluation.mock.calls[0][0].previousAlertedAt).toBe(alertedAt);
  });

  it("suppresses only the rule whose CAS missed, and pages its siblings", async () => {
    // False means another worker re-claimed the rule, or the owner paused it
    // while this evaluation was in flight. Paging anyway announces a severity
    // that was never recorded, against a rule this tick no longer owns.
    completeAlertEvaluation.mockImplementation(async (completion) => completion.alertId !== "lost");
    claimDueAlerts.mockResolvedValue([claimWith("lost"), claimWith("held")]);
    evaluateAlerts.mockResolvedValue([breachResult("lost"), breachResult("held")]);

    await runAlertTick(NOW);

    expect(completeAlertEvaluation).toHaveBeenCalledTimes(2);
    expect(enqueueAlertNotification.mock.calls.map(([p]) => p.alertId)).toEqual(["held"]);
  });
});

describe("runAlertTick — a page that never reached anyone", () => {
  const ALERTED_AT = new Date("2026-08-12T10:20:00.000Z");
  const FAILED_AT = new Date("2026-08-12T10:20:05.000Z");
  const CONNECTED_AT = new Date("2026-08-12T10:30:00.000Z");

  const undelivered = (
    id: string,
    lastDelivery: Partial<AlertLastDelivery> = {},
    state: Partial<AlertRule["state"]> = {},
  ): ClaimedAlert =>
    claimWith(id, {
      state: { severity: "ALERT", severityChangedAt: ALERTED_AT, alertedAt: ALERTED_AT, ...state },
      lastDelivery: {
        status: "FAILED",
        error: "no-channel",
        at: FAILED_AT,
        severity: "ALERT",
        slackUpdatedAt: CONNECTED_AT,
        ...lastDelivery,
      },
    });

  const minutesAfter = (minutes: number, seconds = 0): Date =>
    new Date(BOUNDARY.getTime() + minutes * 60_000 + seconds * 1000);

  /**
   * One rule driven through consecutive ticks, each claim reading back the state the
   * last completion wrote, so a sequence is proved through the real state machine
   * rather than from a hand-built state that may not be reachable. Delivery outcomes
   * are written in by the test, as the notification worker would.
   */
  const ruleOverTicks = (overrides: Partial<AlertRule> = {}) => {
    let rule = claimWith("seq", overrides).rule;
    return {
      get rule() {
        return rule;
      },
      deliver(lastDelivery: Partial<AlertLastDelivery>): void {
        rule = { ...rule, lastDelivery: { ...rule.lastDelivery, ...lastDelivery } };
      },
      /** What `revertAlertEmissionState` and the COMPENSATED record leave behind. */
      exhaust(payload: AlertNotification, at: Date): void {
        const { emission } = payload;
        if (emission === undefined) throw new Error("only an emission can be given back");
        expect(rule.state.alertedAt?.getTime()).toBe(emission.evaluatedAt);
        rule = {
          ...rule,
          state: {
            severity: emission.priorSeverity,
            severityChangedAt:
              emission.priorSeverityChangedAt === null
                ? null
                : new Date(emission.priorSeverityChangedAt),
            alertedAt: emission.priorAlertedAt === null ? null : new Date(emission.priorAlertedAt),
          },
          lastDelivery: {
            ...rule.lastDelivery,
            status: "COMPENSATED",
            error: "retries-exhausted",
            at,
            severity: payload.severity,
          },
        };
      },
      async tick(minute: number, value: number | null): Promise<AlertNotification | undefined> {
        const now = minutesAfter(minute, 42);
        const enqueuedBefore = enqueueAlertNotification.mock.calls.length;
        claimDueAlerts.mockResolvedValue([{ rule, claimStamp: now, hasPendingClose: false }]);
        evaluateAlerts.mockResolvedValue([
          {
            alert_id: "seq",
            value,
            row_count: value === null ? 0 : 12,
            error: null,
            errorKind: null,
          },
        ]);

        await runAlertTick(now);

        const [completion] = completeAlertEvaluation.mock.calls.at(-1) ?? [];
        if (completion !== undefined) rule = { ...rule, state: completion.state };
        return enqueueAlertNotification.mock.calls.slice(enqueuedBefore).at(0)?.[0];
      },
    };
  };

  it("re-pages the standing breach once Slack's settings change after the failure", async () => {
    claimDueAlerts.mockResolvedValue([undelivered("hot-1")]);
    evaluateAlerts.mockResolvedValue([breachResult("hot-1", 250)]);

    await runAlertTick(NOW);

    // Stamped as a fresh emission, so the next tick's retry check no longer matches
    // and a delivery that gives up can roll back to exactly this state.
    const [completion] = completeAlertEvaluation.mock.calls[0];
    expect(completion.previousAlertedAt).toBe(ALERTED_AT);
    expect(completion.state).toEqual({
      severity: "ALERT",
      severityChangedAt: ALERTED_AT,
      alertedAt: BOUNDARY,
    });

    expect(enqueueAlertNotification).toHaveBeenCalledTimes(1);
    const [payload] = enqueueAlertNotification.mock.calls[0];
    expect(payload.severity).toBe("ALERT");
    expect(payload.value).toBe(250);
    expect(payload.emission).toEqual({
      evaluatedAt: BOUNDARY.getTime(),
      priorSeverity: "ALERT",
      priorSeverityChangedAt: ALERTED_AT.getTime(),
      priorAlertedAt: ALERTED_AT.getTime(),
    });
  });

  it("retries every Slack configuration failure", async () => {
    claimDueAlerts.mockResolvedValue([
      undelivered("a", { error: "no-bot-token" }),
      undelivered("b", { error: "bot-token-undecryptable" }),
    ]);
    evaluateAlerts.mockResolvedValue([breachResult("a"), breachResult("b")]);

    await runAlertTick(NOW);

    expect(enqueueAlertNotification.mock.calls.map(([p]) => p.alertId)).toEqual(["a", "b"]);
  });

  it.each([
    ["partial-slack-failed", { slack: "" }],
    ["partial-smtp-not-configured", { email: "oncall@example.com" }],
  ] as const)(
    "retries only the repaired destination after %s with renotify off",
    async (error, expected) => {
      const seq = ruleOverTicks({
        targets: { slack: "", email: "oncall@example.com" },
        renotify: { mode: "OFF" },
      });
      expect(await seq.tick(0, 250)).toBeDefined();
      seq.deliver({
        status: "DELIVERED",
        severity: "ALERT",
        error,
        at: minutesAfter(0, 5),
        slackUpdatedAt: null,
      });
      vi.stubEnv("TRACEROOT_SMTP_URL", "");
      try {
        expect(await seq.tick(1, 250)).toBeUndefined();
        seq.deliver({ slackUpdatedAt: minutesAfter(1, 5) });
        vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://localhost");
        expect(await seq.tick(2, 250)).toMatchObject({ targets: expected, delivered: true });
        expect(enqueueAlertNotification.mock.lastCall?.[0].targets).toEqual(expected);
        expect(await seq.tick(3, 250)).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("preserves the five-minute Slack reminder across seven ticks with a blocked staging recipient", async () => {
    const targets = { slack: "", email: "oncall@example.com" };
    const seq = ruleOverTicks({ targets, renotify: { mode: "EVERY", intervalMinutes: 5 } });
    vi.stubEnv("TRACEROOT_MAIL_ENV", "staging");
    vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://localhost");
    try {
      const emissions: number[] = [];
      for (let minute = 0; minute < 7; minute++) {
        const job = await seq.tick(minute, 250);
        if (!job) continue;
        if (job.targets?.slack !== undefined) emissions.push(minute);
        // Also handle the old outcome already stored before a rolling deployment.
        seq.deliver({
          status: "DELIVERED",
          severity: "ALERT",
          error: "partial-smtp-not-configured",
          at: minutesAfter(minute, 5),
          slackUpdatedAt: null,
        });
      }
      expect(emissions).toEqual([0, 5]);
      expect(enqueueAlertNotification).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("only retries an SMTP repair once its email-only recipient is eligible", async () => {
    const email = "qa@traceroot.ai";
    const seq = ruleOverTicks({ targets: { email }, renotify: { mode: "OFF" } });
    vi.stubEnv("TRACEROOT_CLOUD_ENV", "staging");
    vi.stubEnv("TRACEROOT_STAGING_EMAIL_ALLOWLIST", "");
    vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://localhost");
    try {
      await seq.tick(0, 250);
      seq.deliver({
        status: "FAILED",
        severity: "ALERT",
        error: "smtp-not-configured",
        at: minutesAfter(0, 5),
      });
      for (let minute = 1; minute <= 6; minute++)
        expect(await seq.tick(minute, 250)).toBeUndefined();
      vi.stubEnv("TRACEROOT_STAGING_EMAIL_ALLOWLIST", email);
      expect((await seq.tick(7, 250))?.targets).toEqual({ email });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("retries a repaired Slack connection without retrying the refused email", async () => {
    const seq = ruleOverTicks({ targets: { email: "outside@example.test", slack: "" } });
    vi.stubEnv("TRACEROOT_CLOUD_ENV", "staging");
    try {
      await seq.tick(0, 250);
      seq.deliver({
        status: "FAILED",
        severity: "ALERT",
        error: "email-policy-blocked",
        at: minutesAfter(0, 5),
        slackUpdatedAt: minutesAfter(1, 5),
      });
      expect((await seq.tick(2, 250))?.targets).toEqual({ slack: "" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("re-arms an email-only rule after SMTP is configured and leaves permanent recipient rejections alone", async () => {
    const seq = ruleOverTicks({
      targets: { email: "oncall@example.com" },
      renotify: { mode: "OFF" },
    });
    await seq.tick(0, 250);
    seq.deliver({
      status: "FAILED",
      severity: "ALERT",
      error: "smtp-not-configured",
      at: minutesAfter(0, 5),
    });
    vi.stubEnv("TRACEROOT_SMTP_URL", "");
    try {
      expect(await seq.tick(1, 250)).toBeUndefined();
      vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://localhost");
      expect((await seq.tick(2, 250))?.targets).toEqual({ email: "oncall@example.com" });
      seq.deliver({ error: "permanent-email-error", at: minutesAfter(2, 5) });
      expect(await seq.tick(3, 250)).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("stays quiet until Slack's settings actually change", async () => {
    // Retrying into the same wall every tick is the loop the permanent record exists to end.
    claimDueAlerts.mockResolvedValue([
      undelivered("not-connected", { slackUpdatedAt: null }),
      undelivered("connected-before", { slackUpdatedAt: new Date("2026-08-12T10:00:00.000Z") }),
      undelivered("already-retried", { at: CONNECTED_AT }),
    ]);
    evaluateAlerts.mockResolvedValue([
      breachResult("not-connected"),
      breachResult("connected-before"),
      breachResult("already-retried"),
    ]);

    await runAlertTick(NOW);

    expect(completeAlertEvaluation).toHaveBeenCalledTimes(3);
    expect(enqueueAlertNotification).not.toHaveBeenCalled();
  });

  it("re-arms a wholly undelivered dual-channel page when Slack is repaired first", async () => {
    const targets = { email: "oncall@example.com", slack: "" };
    const seq = ruleOverTicks({ targets });
    await seq.tick(0, 250);
    seq.deliver({
      status: "FAILED",
      severity: "ALERT",
      error: "smtp-not-configured",
      at: minutesAfter(0, 5),
      slackUpdatedAt: null,
    });
    vi.stubEnv("TRACEROOT_SMTP_URL", "");
    try {
      expect(await seq.tick(1, 250)).toBeUndefined();
      seq.deliver({ slackUpdatedAt: minutesAfter(1, 5) });
      expect((await seq.tick(2, 250))?.targets).toEqual(targets);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("re-pages a breach that went quiet under HOLD and returned before Slack was connected", async () => {
    // The reported sequence, renotify off throughout: the gap moves `severityChangedAt`
    // past the failed page's stamp, but the breach the page announced never ended.
    const rule = ruleOverTicks({ noDataMode: "HOLD" });

    expect((await rule.tick(0, 250))?.severity).toBe("ALERT");
    rule.deliver({
      status: "FAILED",
      error: "no-channel",
      at: minutesAfter(0, 50),
      severity: "ALERT",
    });
    expect(await rule.tick(1, null)).toBeUndefined();
    expect(await rule.tick(2, 250)).toBeUndefined();
    const { state } = rule.rule;
    expect(state.severity).toBe("ALERT");
    expect(state.severityChangedAt!.getTime()).toBeGreaterThan(state.alertedAt!.getTime());

    // Nothing to retry into while Slack is still missing.
    expect(await rule.tick(3, 250)).toBeUndefined();
    rule.deliver({ slackUpdatedAt: minutesAfter(3, 55) });

    const replay = await rule.tick(4, 250);
    expect(replay?.severity).toBe("ALERT");
    expect(replay?.previousSeverity).toBe("ALERT");
    rule.deliver({ status: "DELIVERED", error: null, at: minutesAfter(4, 50), severity: "ALERT" });
    expect(await rule.tick(5, 250)).toBeUndefined();
  });

  it("restarts delivery on the next tick once a replay's retries run out", async () => {
    // The reported sequence: configuration failure, Slack set up, replay, transient
    // failures outlast the job, then a successful re-emission.
    const rule = ruleOverTicks();

    expect((await rule.tick(0, 250))?.severity).toBe("ALERT");
    rule.deliver({
      status: "FAILED",
      error: "no-channel",
      at: minutesAfter(0, 50),
      severity: "ALERT",
    });
    rule.deliver({ slackUpdatedAt: minutesAfter(0, 55) });

    const replay = await rule.tick(1, 250);
    expect(replay?.severity).toBe("ALERT");
    // In flight: the outcome on the row is older than the replay's stamp, so later
    // ticks leave it to the job rather than queueing a second one.
    expect(await rule.tick(2, 250)).toBeUndefined();

    // The rollback restores the replay's prior state, which is the failed page's own.
    // The state machine has nothing left to say about a breach it reads as paged.
    rule.exhaust(replay!, minutesAfter(31));
    expect(rule.rule.state.alertedAt).toEqual(BOUNDARY);

    const again = await rule.tick(32, 250);
    expect(again?.severity).toBe("ALERT");
    expect(again?.emission?.priorAlertedAt).toBe(BOUNDARY.getTime());
    rule.deliver({ status: "DELIVERED", error: null, at: minutesAfter(32, 50), severity: "ALERT" });
    expect(await rule.tick(33, 250)).toBeUndefined();
  });

  it("re-pages on the tick traffic returns, when Slack was connected during the gap", async () => {
    claimDueAlerts.mockResolvedValue([
      undelivered("back", {}, { severity: "NO_DATA", severityChangedAt: CONNECTED_AT }),
    ]);
    evaluateAlerts.mockResolvedValue([breachResult("back")]);

    await runAlertTick(NOW);

    expect(
      enqueueAlertNotification.mock.calls.map(([p]) => [p.previousSeverity, p.severity]),
    ).toEqual([["NO_DATA", "ALERT"]]);
  });

  it("never replays an attempt recorded before its severity was kept", async () => {
    // Null is every attempt from before the column: what it announced is unknown, and
    // the rule's current severity is no evidence of it.
    claimDueAlerts.mockResolvedValue([
      undelivered("legacy-failed", { severity: null }),
      undelivered("legacy-exhausted", {
        status: "COMPENSATED",
        error: "retries-exhausted",
        severity: null,
      }),
    ]);
    evaluateAlerts.mockResolvedValue([
      breachResult("legacy-failed"),
      breachResult("legacy-exhausted"),
    ]);

    await runAlertTick(NOW);

    expect(completeAlertEvaluation).toHaveBeenCalledTimes(2);
    expect(enqueueAlertNotification).not.toHaveBeenCalled();
  });

  it("leaves every other outcome alone, including a rule paused, deleted or superseded", async () => {
    claimDueAlerts.mockResolvedValue([
      undelivered("rejected", { error: "permanent-slack-error" }),
      undelivered("entitlement", { error: "no-entitlement plan=free" }),
      undelivered("paused", { error: "alert-paused" }),
      undelivered("deleted", { error: "alert-deleted" }),
      undelivered("superseded", { status: "SUPERSEDED", error: "superseded" }),
      // Compensated for a reason about the project rather than the send.
      undelivered("project-gone", { status: "COMPENSATED", error: "project-missing" }),
      undelivered("compensated-config", { status: "COMPENSATED" }),
      undelivered("failed-exhausted", { error: "retries-exhausted" }),
      undelivered("delivered", { status: "DELIVERED", error: null }),
    ]);
    evaluateAlerts.mockImplementation(async (request) =>
      request.alerts.map((spec) => breachResult(spec.alert_id)),
    );

    await runAlertTick(NOW);

    expect(completeAlertEvaluation).toHaveBeenCalledTimes(9);
    expect(enqueueAlertNotification).not.toHaveBeenCalled();
  });

  it("leaves a compensated first breach to the state machine, which re-emits it already", async () => {
    // Its rollback restored the severity before the breach, so this is an ordinary
    // entry into ALERT: paged once, as a transition, not twice.
    claimDueAlerts.mockResolvedValue([
      undelivered(
        "first",
        { status: "COMPENSATED", error: "retries-exhausted" },
        { severity: "OK", severityChangedAt: null, alertedAt: null },
      ),
    ]);
    evaluateAlerts.mockResolvedValue([breachResult("first")]);

    await runAlertTick(NOW);

    expect(
      enqueueAlertNotification.mock.calls.map(([p]) => [p.previousSeverity, p.severity]),
    ).toEqual([["OK", "ALERT"]]);
  });

  it("does not replay a failure about an emission the rule has since replaced or left", async () => {
    claimDueAlerts.mockResolvedValue([
      // The failure predates the emission standing now.
      undelivered("older-failure", { at: new Date("2026-08-12T10:10:00.000Z") }),
      // The failed page was an ALERT, and this evaluation no longer reads one.
      undelivered("in-a-gap"),
    ]);
    evaluateAlerts.mockResolvedValue([
      breachResult("older-failure"),
      { alert_id: "in-a-gap", value: null, row_count: 0, error: null, errorKind: null },
    ]);

    await runAlertTick(NOW);

    expect(enqueueAlertNotification).not.toHaveBeenCalled();
  });

  it("does not replay a failed ALERT page as the gap the rule has since moved into", async () => {
    // Entering NO_DATA pages nothing but carries the outstanding `alertedAt` across,
    // so the rule reads NO_DATA on a stamp that belongs to the ALERT page that failed.
    const GAP_SINCE = new Date("2026-08-12T10:25:00.000Z");
    // Inside the NOTIFY debounce, so the state machine itself has nothing to say yet.
    const UNSETTLED_GAP_SINCE = new Date("2026-08-12T10:33:00.000Z");
    claimDueAlerts.mockResolvedValue([
      undelivered("hold-gap", {}, { severity: "NO_DATA", severityChangedAt: GAP_SINCE }),
      claimWith("notify-gap", {
        noDataMode: "NOTIFY",
        state: {
          severity: "NO_DATA",
          severityChangedAt: UNSETTLED_GAP_SINCE,
          alertedAt: ALERTED_AT,
        },
        lastDelivery: {
          status: "FAILED",
          error: "no-channel",
          at: FAILED_AT,
          severity: "ALERT",
          slackUpdatedAt: CONNECTED_AT,
        },
        renotify: { mode: "EVERY", intervalMinutes: 60 },
      }),
    ]);
    evaluateAlerts.mockResolvedValue([
      { alert_id: "hold-gap", value: null, row_count: 0, error: null, errorKind: null },
      { alert_id: "notify-gap", value: null, row_count: 0, error: null, errorKind: null },
    ]);

    await runAlertTick(NOW);

    expect(completeAlertEvaluation.mock.calls.map(([c]) => c.state.alertedAt)).toEqual([
      ALERTED_AT,
      ALERTED_AT,
    ]);
    expect(enqueueAlertNotification).not.toHaveBeenCalled();
  });

  it("lets a real transition speak for itself rather than replaying the failed page", async () => {
    // The breach ended: the recovery is the news, and it carries the ALERT it came from.
    claimDueAlerts.mockResolvedValue([undelivered("cooled-1")]);
    evaluateAlerts.mockResolvedValue([okResult("cooled-1")]);

    await runAlertTick(NOW);

    expect(enqueueAlertNotification).toHaveBeenCalledTimes(1);
    const [payload] = enqueueAlertNotification.mock.calls[0];
    expect([payload.previousSeverity, payload.severity]).toEqual(["ALERT", "OK"]);
  });

  it("does not page when the retry's write-back loses its CAS", async () => {
    completeAlertEvaluation.mockResolvedValue(false);
    claimDueAlerts.mockResolvedValue([undelivered("hot-1")]);
    evaluateAlerts.mockResolvedValue([breachResult("hot-1")]);

    await runAlertTick(NOW);

    expect(enqueueAlertNotification).not.toHaveBeenCalled();
  });
});

describe("runAlertTick — a page an edit or a resume discarded", () => {
  const marker: AlertPendingClose = {
    reason: "edited",
    actorUserId: "user-1",
    at: "2026-08-12T10:36:10.000Z",
  };
  // What the claim reads off a rule an edit or a resume has just reset.
  const owing = (id: string): ClaimedAlert => ({ ...claimWith(id), hasPendingClose: true });
  const stopped = (alertId: string): AlertCloseTarget => ({
    alertId,
    projectId: "proj-1",
    name: `Alert ${alertId}`,
  });
  /** The marker as a mutex: the first take of a rule gets it, every later one nothing. */
  const markersOn = (...ids: string[]) => {
    const held = new Set(ids);
    takeAlertPendingClose.mockImplementation(async (id) => (held.delete(id) ? marker : null));
  };

  it("rides on the fresh page when the edited rule still breaches, as one job", async () => {
    markersOn("a");
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);

    await runAlertTick(NOW);

    // Two jobs would race on the consumer, and a page that won would read as the
    // alert the close then ends. One job posts them in order.
    expect(enqueueAlertNotification).toHaveBeenCalledTimes(1);
    expect(enqueueAlertNotification.mock.calls[0][0]).toMatchObject({
      alertId: "a",
      severity: "ALERT",
      closeFirst: marker,
    });
    expect(enqueueAlertClose).not.toHaveBeenCalled();
  });

  it("is taken before the page's state is written, so no page goes out ahead of it", async () => {
    const steps: string[] = [];
    takeAlertPendingClose.mockImplementation(async () => {
      steps.push("take");
      return steps.filter((step) => step === "take").length === 1 ? marker : null;
    });
    completeAlertEvaluation.mockImplementation(async () => {
      steps.push("write");
      return true;
    });
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);

    await runAlertTick(NOW);

    expect(steps.slice(0, 2)).toEqual(["take", "write"]);
  });

  it("fails the run rather than page when the close it owes cannot be taken", async () => {
    takeAlertPendingClose.mockRejectedValue(new Error("pool exhausted"));
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);

    await runAlertTick(NOW);

    // The state is not written either, so the next tick decides the same
    // transition again with the marker still in place.
    expect(completeAlertEvaluation).not.toHaveBeenCalled();
    expect(enqueueAlertNotification).not.toHaveBeenCalled();
    expect(recordAlertEvaluationFailure).toHaveBeenCalledTimes(1);
  });

  it("goes out alone when the edited rule no longer breaches", async () => {
    markersOn("a");
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockResolvedValue([okResult("a")]);

    await runAlertTick(NOW);

    expect(enqueueAlertNotification).not.toHaveBeenCalled();
    expect(enqueueAlertClose).toHaveBeenCalledWith({
      alertId: "a",
      projectId: "proj-1",
      name: "Alert a",
      ...marker,
    });
  });

  it("still goes out when the rule's evaluation fails", async () => {
    markersOn("a");
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockRejectedValue(new Error("clickhouse down"));

    await runAlertTick(NOW);

    expect(enqueueAlertClose).toHaveBeenCalledTimes(1);
  });

  it("goes out for a stopped rule, which no claim will ever reach", async () => {
    markersOn("paused");
    readStoppedAlertCloses.mockResolvedValue([stopped("paused")]);

    await runAlertTick(NOW);

    expect(enqueueAlertClose).toHaveBeenCalledWith({ ...stopped("paused"), ...marker });

    // Even on a tick whose claim failed outright.
    markersOn("paused");
    claimDueAlerts.mockRejectedValue(new Error("pool exhausted"));
    await runAlertTick(NOW);
    expect(enqueueAlertClose).toHaveBeenCalledTimes(2);
  });

  it("asks for no marker on a rule the claim read none on", async () => {
    claimDueAlerts.mockResolvedValue([claimWith("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);

    await runAlertTick(NOW);

    // The claim already knows, so an ordinary rule costs the tick no extra write.
    expect(takeAlertPendingClose).not.toHaveBeenCalled();
    expect(enqueueAlertNotification.mock.calls[0][0].closeFirst).toBeUndefined();
  });

  it("sends nothing when another tick already took the marker, and pages without it", async () => {
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);

    await runAlertTick(NOW);

    expect(enqueueAlertClose).not.toHaveBeenCalled();
    expect(restoreAlertPendingClose).not.toHaveBeenCalled();
    expect(enqueueAlertNotification.mock.calls[0][0].closeFirst).toBeUndefined();
  });

  it("puts the marker back when the close cannot be queued alone", async () => {
    markersOn("a");
    enqueueAlertClose.mockRejectedValue(new Error("redis down"));
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockResolvedValue([okResult("a")]);

    await runAlertTick(NOW);

    expect(restoreAlertPendingClose).toHaveBeenCalledWith("a", marker, undefined);
  });

  it("puts the marker back with the page it rode on when that page cannot be queued", async () => {
    markersOn("a");
    enqueueAlertNotification.mockRejectedValue(new Error("redis down"));
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);

    await runAlertTick(NOW);

    expect(revertAlertEmissionState).toHaveBeenCalledTimes(1);
    expect(restoreAlertPendingClose).toHaveBeenCalledTimes(1);
    expect(restoreAlertPendingClose).toHaveBeenCalledWith("a", marker, BOUNDARY);
  });

  it("puts the marker back when the page's state turns out to be stale", async () => {
    markersOn("a");
    completeAlertEvaluation.mockResolvedValue(false);
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);

    await runAlertTick(NOW);

    expect(enqueueAlertNotification).not.toHaveBeenCalled();
    expect(restoreAlertPendingClose).toHaveBeenCalledWith("a", marker, undefined);
  });

  it("puts the marker back when writing the page's state throws", async () => {
    markersOn("a");
    completeAlertEvaluation.mockRejectedValue(new Error("connection reset"));
    claimDueAlerts.mockResolvedValue([owing("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);

    await runAlertTick(NOW);

    // The run fails like any other, and the close it had taken is not lost with it.
    expect(recordAlertEvaluationFailure).toHaveBeenCalledTimes(1);
    expect(enqueueAlertNotification).not.toHaveBeenCalled();
    expect(restoreAlertPendingClose).toHaveBeenCalledTimes(1);
    expect(restoreAlertPendingClose).toHaveBeenCalledWith("a", marker, undefined);
  });

  it("evaluates as usual when the stopped rules' closes cannot be read", async () => {
    readStoppedAlertCloses.mockRejectedValue(new Error("pool exhausted"));
    claimDueAlerts.mockResolvedValue([claimWith("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);

    await runAlertTick(NOW);

    expect(enqueueAlertNotification).toHaveBeenCalledTimes(1);
  });

  it("does not let one stuck close hold the others behind it", async () => {
    let release: () => void = () => {};
    const stuck = new Promise<void>((resolve) => {
      release = resolve;
    });
    markersOn("c0", "c1", "c2");
    enqueueAlertClose.mockImplementation(async (close) => {
      if (close.alertId === "c0") await stuck;
    });
    readStoppedAlertCloses.mockResolvedValue(["c0", "c1", "c2"].map(stopped));

    const tick = runAlertTick(NOW);
    await yieldToLoop();
    await yieldToLoop();

    // A serial loop would still be waiting on the first.
    expect(enqueueAlertClose.mock.calls.map(([close]) => close.alertId)).toEqual([
      "c0",
      "c1",
      "c2",
    ]);
    release();
    await tick;
  });
});

describe("runAlertTick — a run that produced no measurement", () => {
  it("leaves the same reason on every rule a failed request covered", async () => {
    claimDueAlerts.mockResolvedValue([claimWith("a"), claimWith("b")]);
    evaluateAlerts.mockRejectedValue(new Error("fetch failed"));

    await runAlertTick(NOW);

    expect(completeAlertEvaluation).not.toHaveBeenCalled();
    const failures = recordAlertEvaluationFailure.mock.calls.map(([f]) => f);
    expect(failures.map((f) => f.alertId)).toEqual(["a", "b"]);
    for (const failure of failures) {
      expect(failure.claimStamp).toBe(NOW);
      expect(failure.error.message).toContain("evaluation request failed: fetch failed");
    }
  });

  it("records the rule the evaluator errored on, and the one it never answered about", async () => {
    claimDueAlerts.mockResolvedValue([claimWith("a"), claimWith("missing"), claimWith("b")]);
    evaluateAlerts.mockResolvedValue([
      {
        alert_id: "a",
        value: null,
        row_count: 0,
        error: "column does not exist",
        errorKind: "query",
      },
      breachResult("b"),
    ]);

    await runAlertTick(NOW);

    const failures = recordAlertEvaluationFailure.mock.calls.map(([f]) => f);
    expect(failures.map((f) => f.alertId)).toEqual(["a", "missing"]);
    expect(failures[0].error.message).toBe("column does not exist");
    expect(failures[1].error.message).toContain("no result");
    expect(completeAlertEvaluation.mock.calls.map(([c]) => c.alertId)).toEqual(["b"]);
  });

  it("records the reason when the state write itself throws", async () => {
    claimDueAlerts.mockResolvedValue([claimWith("a")]);
    evaluateAlerts.mockResolvedValue([breachResult("a")]);
    completeAlertEvaluation.mockRejectedValue(new Error("pool timeout"));

    await expect(runAlertTick(NOW)).resolves.toBeUndefined();

    expect(recordAlertEvaluationFailure.mock.calls[0][0].error.message).toContain("pool timeout");
  });

  it("gives the rule back its pre-emission state when the enqueue fails", async () => {
    const changedAt = new Date("2026-08-12T09:00:00.000Z");
    claimDueAlerts.mockResolvedValue([
      claimWith("hot-1", {
        state: { severity: "OK", severityChangedAt: changedAt, alertedAt: null },
      }),
      claimWith("hot-2"),
    ]);
    evaluateAlerts.mockResolvedValue([breachResult("hot-1"), breachResult("hot-2")]);
    enqueueAlertNotification.mockRejectedValueOnce(new Error("enqueue timed out after 2000ms"));

    await expect(runAlertTick(NOW)).resolves.toBeUndefined();

    expect(revertAlertEmissionState).toHaveBeenCalledTimes(1);
    const [revert] = revertAlertEmissionState.mock.calls[0];
    expect(revert.alertId).toBe("hot-1");
    // Matched on what the emission a moment ago wrote, not on the claim token.
    expect(revert.emittedSeverity).toBe("ALERT");
    expect(revert.emittedAt.getTime()).toBe(BOUNDARY.getTime());
    expect(revert.priorState).toEqual({
      severity: "OK",
      severityChangedAt: changedAt,
      alertedAt: null,
    });
    expect(revert.error.message).toContain("enqueue-failed");
    // The revert is its own write rather than a second completion, and reaching
    // it is not itself a failure of the run.
    expect(completeAlertEvaluation).toHaveBeenCalledTimes(2);
    expect(recordAlertEvaluationFailure).not.toHaveBeenCalled();
    // The tick, and the rules it has left, survive the failed enqueue.
    expect(enqueueAlertNotification).toHaveBeenCalledTimes(2);
  });
});

describe("runAlertTick — how wide one tick fans out", () => {
  function widthTracker() {
    const state = { current: 0, peak: 0 };
    return {
      state,
      async enter(): Promise<void> {
        state.current += 1;
        state.peak = Math.max(state.peak, state.current);
        await yieldToLoop();
        state.current -= 1;
      },
    };
  }

  it("never has more requests in flight than the bound, over every group and chunk", async () => {
    const tracker = widthTracker();
    const projects = 6;
    const chunksPerProject = 3;
    claimDueAlerts.mockResolvedValue(
      Array.from({ length: projects }, (_, project) =>
        Array.from({ length: ALERT_EVALUATION_CHUNK_SIZE * chunksPerProject }, (_, index) =>
          claimWith(`p${project}-a${index}`, { projectId: `proj-${project}` }),
        ),
      ).flat(),
    );
    evaluateAlerts.mockImplementation(async (request) => {
      await tracker.enter();
      return request.alerts.map((spec) => okResult(spec.alert_id));
    });

    await runAlertTick(NOW);

    // One bound over the whole tick: nested bounds multiply.
    expect(evaluateAlerts).toHaveBeenCalledTimes(projects * chunksPerProject);
    expect(tracker.state.peak).toBe(ALERT_EVALUATION_CONCURRENCY);
    expect(tracker.state.current).toBe(0);
  });

  it("counts a single rule's own task against the same bound", async () => {
    const tracker = widthTracker();
    // Every unsendable rule is its own task rather than part of a batch, so this
    // is the fan-out the chunking never covers.
    claimDueAlerts.mockResolvedValue(
      Array.from({ length: 40 }, (_, index) =>
        claimFiltered(`bad-${index}`, [{ field: "status", op: "any of", value: "error" }]),
      ),
    );
    parkAlertRule.mockImplementation(async () => {
      await tracker.enter();
      return true;
    });

    await runAlertTick(NOW);

    expect(parkAlertRule).toHaveBeenCalledTimes(40);
    expect(tracker.state.peak).toBe(ALERT_EVALUATION_CONCURRENCY);
    // A tick with nothing sendable in it sends no request at all.
    expect(evaluateAlerts).not.toHaveBeenCalled();
    expect(completeAlertEvaluation).not.toHaveBeenCalled();
  });
});

describe("startAlertScheduler", () => {
  const withEnv = async (value: string | undefined, run: () => Promise<void>): Promise<void> => {
    const previous = process.env.ALERTS_SCHEDULER_ENABLED;
    if (value === undefined) delete process.env.ALERTS_SCHEDULER_ENABLED;
    else process.env.ALERTS_SCHEDULER_ENABLED = value;
    try {
      await run();
    } finally {
      if (previous === undefined) delete process.env.ALERTS_SCHEDULER_ENABLED;
      else process.env.ALERTS_SCHEDULER_ENABLED = previous;
    }
  };

  it("schedules nothing at all when the kill switch is off", async () => {
    await withEnv("off", async () => {
      expect(startAlertScheduler()).toBeUndefined();
      expect(cronSchedule).not.toHaveBeenCalled();
    });
  });

  it("schedules nothing at all when the kill switch cannot be read", async () => {
    // A typo in a switch reached for to stop the paging must not keep paging.
    await withEnv("disabeld", async () => {
      expect(startAlertScheduler()).toBeUndefined();
      expect(cronSchedule).not.toHaveBeenCalled();
    });
  });

  it("runs a tick a minute, skipping a minute the previous tick is still running", async () => {
    // The latch is what a hung enqueue used to leave stuck: once it never
    // cleared, every later minute was skipped until the process restarted.
    let release: (() => void) | undefined;
    claimDueAlerts.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    );

    await withEnv("true", async () => {
      startAlertScheduler();
      expect(cronSchedule.mock.calls[0][0]).toBe("* * * * *");
      const handler = cronSchedule.mock.calls[0][1];

      const first = handler();
      await handler();
      expect(claimDueAlerts).toHaveBeenCalledTimes(1);

      release?.();
      await first;

      await handler();
      expect(claimDueAlerts).toHaveBeenCalledTimes(2);
    });
  });

  it("re-reads the switch each tick rather than holding the one it started with", async () => {
    // Held from boot, stopping the paging meant restarting the worker, which
    // takes the detector run, RCA and digest consumers down with it.
    await withEnv("true", async () => {
      startAlertScheduler();
      const handler = cronSchedule.mock.calls[0][1];

      await handler();
      expect(claimDueAlerts).toHaveBeenCalledTimes(1);

      await withEnv("off", async () => {
        await handler();
        await handler();
      });
      expect(claimDueAlerts).toHaveBeenCalledTimes(1);

      // And back: nothing was torn down, so the next minute simply ticks again.
      await handler();
      expect(claimDueAlerts).toHaveBeenCalledTimes(2);
    });
  });

  it("clears the latch even when the tick throws", async () => {
    claimDueAlerts.mockResolvedValueOnce([{ claimStamp: NOW } as unknown as ClaimedAlert]);

    await withEnv("true", async () => {
      startAlertScheduler();
      const handler = cronSchedule.mock.calls[0][1];

      await handler();
      await handler();

      expect(claimDueAlerts).toHaveBeenCalledTimes(2);
    });
  });

  it("holds shutdown open until an in-flight tick finishes", async () => {
    // The exit this covers: `completeAlertEvaluation` committed, the process
    // died before the enqueue, and the first page of the incident never sends.
    let release: (() => void) | undefined;
    claimDueAlerts.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    );

    await withEnv("true", async () => {
      const scheduler = startAlertScheduler();
      const handler = cronSchedule.mock.calls[0][1];
      const ticking = handler();

      let isIdle: boolean | undefined;
      const drained = scheduler?.waitForIdle(60_000).then((result) => {
        isIdle = result;
      });
      await yieldToLoop();
      expect(isIdle).toBeUndefined();

      release?.();
      await ticking;
      await drained;
      expect(isIdle).toBe(true);
    });
  });

  it("gives up on the drain at the bound rather than outliving the stop grace", async () => {
    vi.useFakeTimers();
    try {
      claimDueAlerts.mockImplementationOnce(() => new Promise(() => {}));

      await withEnv("true", async () => {
        const scheduler = startAlertScheduler();
        const handler = cronSchedule.mock.calls[0][1];
        void handler();

        const drained = scheduler?.waitForIdle(5_000);
        await vi.advanceTimersByTimeAsync(5_000);
        await expect(drained).resolves.toBe(false);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers an idle scheduler immediately, without arming the bound", async () => {
    await withEnv("true", async () => {
      const scheduler = startAlertScheduler();
      await expect(scheduler?.waitForIdle(0)).resolves.toBe(true);
    });
  });

  it("never claims from a callback dispatched after stop", async () => {
    // node-cron's stop() is only clearTimeout, so a callback already handed to
    // the event loop still runs; the handler itself has to refuse.
    await withEnv("true", async () => {
      const scheduler = startAlertScheduler();
      const handler = cronSchedule.mock.calls[0][1];
      scheduler?.stop();

      await handler();

      expect(claimDueAlerts).not.toHaveBeenCalled();
      expect(cronSchedule.mock.results[0].value.stop).toHaveBeenCalledTimes(1);
      await expect(scheduler?.waitForIdle(0)).resolves.toBe(true);
    });
  });
});
