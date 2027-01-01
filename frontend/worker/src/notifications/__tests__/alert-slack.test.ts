import { matchesAlertWhere } from "../../alerts/__tests__/alert-row.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendEmail = vi.fn();
const openingSmtp = vi.fn();
// Keep the real SMTP adapter and header preparation, stopping at the relay.
vi.mock("nodemailer", () => ({
  default: {
    createTransport() {
      openingSmtp();
      return { sendMail: (mail: unknown) => sendEmail(mail) };
    },
  },
}));

const postMessage = vi.fn();
const createSlackClient = vi.fn((_token: string) => ({ chat: { postMessage } }));
const buildAlertBlocks = vi.fn((_params: unknown) => ({
  blocks: [{ type: "section", text: { type: "mrkdwn", text: "alert" } }],
  color: "#c0362c",
  text: "[ALERT] rule",
}));
const buildAlertClosedBlocks = vi.fn((_params: unknown) => ({
  blocks: [{ type: "section", text: { type: "mrkdwn", text: "closed" } }],
  color: "#1a7f4e",
  text: "[OK] rule",
}));
const userFindUnique = vi.fn<(args: unknown) => Promise<Record<string, unknown> | null>>();
const findUnique = vi.fn();
const findDeleteAudit = vi.fn();
const hasEntitlement = vi.fn();
const decryptKey = vi.fn((s: string) => `decrypted(${s})`);
const logInfo = vi.fn();
const logError = vi.fn();
// Without this the rule-state writes every non-delivery depends on land on an
// undefined client, and the error is swallowed by the guard around them.
const alertUpdateMany = vi.fn<(args: PrismaUpdateArgs) => Promise<{ count: number }>>();
// The rule is re-read before anything is sent, so a job whose rule was paused or
// deleted during a backoff needs a row here as much as the writes need a client.
const alertFindUnique = vi.fn<(args: unknown) => Promise<Record<string, unknown> | null>>();

interface PrismaUpdateArgs {
  where: Record<string, unknown>;
  data: Record<string, unknown>;
}

// The installer is built from these at import, and the real channel lookup below
// pulls the package in.
vi.hoisted(() => {
  process.env.SLACK_CLIENT_ID ??= "test-client-id";
  process.env.SLACK_CLIENT_SECRET ??= "test-client-secret";
  process.env.SLACK_STATE_SECRET ??= "test-state-secret";
});

// The channel lookup stays real: it reads the project through the Prisma mock
// below, so the rows each test sets are the ones it resolves from.
vi.mock("@traceroot/slack", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/slack")>()),
  resolveAlertChannel: (await importOriginal<typeof import("@traceroot/slack")>())
    .resolveAlertChannel,
  createSlackClient: (token: string) => createSlackClient(token),
  buildAlertBlocks: (params: unknown) => buildAlertBlocks(params),
  buildAlertClosedBlocks: (params: unknown) => buildAlertClosedBlocks(params),
}));
// Spread over the real module rather than replacing it: the state machine this
// suite drives to prove the loop terminates reads its own constants from here.
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  decryptKey: (s: string) => decryptKey(s),
  hasEntitlement: (...a: unknown[]) => hasEntitlement(...a),
  prisma: {
    project: { findUnique: (...a: unknown[]) => findUnique(...a) },
    alert: {
      updateMany: (args: PrismaUpdateArgs) => alertUpdateMany(args),
      findUnique: (args: unknown) => alertFindUnique(args),
    },
    user: { findUnique: (args: unknown) => userFindUnique(args) },
    auditLog: { findFirst: (args: unknown) => findDeleteAudit(args) },
  },
}));
vi.mock("../../alerts/log.js", () => ({
  logInfo: (...a: unknown[]) => logInfo(...a),
  logError: (...a: unknown[]) => logError(...a),
}));

const queueAdd = vi.fn();
vi.mock("../../queues/alert-notification-queue.js", () => ({
  ALERT_NOTIFICATION_QUEUE: "alert-notification",
  createAlertNotificationQueue: () => ({ add: queueAdd }),
  createRedisConnection: (options?: unknown) => ({ connection: true, options }),
  alertNotificationBackoff: (attemptsMade: number) => attemptsMade * 1000,
  isAlertCloseJob: (data: { kind?: string }) => data.kind === "close",
}));

const workerHandlers = new Map<string, (...a: unknown[]) => unknown>();
const workerConstructed = vi.fn();
class FakeWorker {
  constructor(name: string, processor: (job: unknown) => unknown, opts: unknown) {
    workerConstructed(name, processor, opts);
  }
  on(event: string, handler: (...a: unknown[]) => unknown) {
    workerHandlers.set(event, handler);
    return this;
  }
}
vi.mock("bullmq", () => ({ Queue: class {}, Worker: FakeWorker }));

const job = {
  alertId: "al_1",
  projectId: "proj_1",
  name: "Checkout p95 latency",
  severity: "ALERT" as const,
  previousSeverity: "OK" as const,
  value: 1834,
  threshold: 1500,
  thresholdOperator: ">" as const,
  measure: "latency",
  aggregation: "p95",
  window: "30m" as const,
  windowStart: Date.UTC(2026, 5, 23, 12, 0, 0),
  windowEnd: Date.UTC(2026, 5, 23, 12, 30, 0),
};

const emission = {
  evaluatedAt: Date.UTC(2026, 5, 23, 12, 30, 0),
  priorSeverity: "OK" as const,
  priorSeverityChangedAt: Date.UTC(2026, 5, 23, 9, 0, 0),
  priorAlertedAt: null,
};

const compensableJob = { ...job, emission };

const closeMarker = {
  reason: "edited" as const,
  actorUserId: "user_1",
  at: "2026-06-23T12:31:00.000Z",
};
const closeJob = {
  kind: "close" as const,
  alertId: "al_1",
  projectId: "proj_1",
  name: "Checkout p95 latency",
  ...closeMarker,
};

const closeRestores = () =>
  alertUpdateMany.mock.calls.map(([args]) => args).filter((args) => "pendingClose" in args.data);

const alertRow = (overrides: Record<string, unknown> = {}) => ({
  id: "al_1",
  status: "ACTIVE",
  severity: "ALERT",
  alertedAt: new Date(emission.evaluatedAt),
  // Half an hour of retries behind it, so every tick since has rewritten this.
  lastClaimedAt: new Date(emission.evaluatedAt + 30 * 60_000),
  ...overrides,
});

const writesLandOn = (row: Record<string, unknown>): void => {
  alertUpdateMany.mockImplementation(async ({ where }) => {
    const matches = matchesAlertWhere(row, where);
    return { count: matches ? 1 : 0 };
  });
};

const notifyWrites = () =>
  alertUpdateMany.mock.calls
    .map(([args]) => args)
    .filter((args) => "lastNotifyStatus" in args.data);

/** The writes that record whether the channel has seen the rule's current breach. */
const deliveryWrites = () =>
  alertUpdateMany.mock.calls.map(([args]) => args).filter((args) => "pageDeliveredAt" in args.data);

const stateWrites = () =>
  alertUpdateMany.mock.calls.map(([args]) => args).filter((args) => "severity" in args.data);

const projectRow = (overrides: Record<string, unknown> = {}) => ({
  alertConfig: null,
  workspace: {
    billingPlan: "starter",
    slackIntegration: { channelId: "C_WORKSPACE", botToken: "enc-tok" },
  },
  ...overrides,
});

const noChannelRow = projectRow({ workspace: { billingPlan: "starter", slackIntegration: null } });
const noTokenRow = projectRow({
  alertConfig: { slackChannelId: "C_PROJECT" },
  workspace: { billingPlan: "starter", slackIntegration: { channelId: null, botToken: null } },
});
const slackRefuses = () => postMessage.mockRejectedValue(slackPlatformError("channel_not_found"));
const failDecryption = () =>
  decryptKey.mockImplementationOnce(() => {
    throw new Error("bad key");
  });

const importModule = async () => await import("../alert-slack.js");

beforeEach(() => {
  sendEmail.mockReset().mockResolvedValue(true);
  postMessage.mockReset().mockResolvedValue({ ok: true, ts: "1.2" });
  createSlackClient.mockClear();
  buildAlertBlocks.mockClear();
  buildAlertClosedBlocks.mockClear();
  userFindUnique.mockReset().mockResolvedValue({ name: "Ada", email: "ada@example.com" });
  findUnique.mockReset().mockResolvedValue(projectRow());
  hasEntitlement.mockReset().mockReturnValue(true);
  findDeleteAudit.mockReset().mockResolvedValue(null);
  decryptKey.mockClear();
  logInfo.mockReset();
  logError.mockReset();
  alertUpdateMany.mockReset().mockResolvedValue({ count: 1 });
  // The row as the emission left it: a job is only sent while the rule still
  // reads that way, so the default row is the one this job's emission wrote.
  alertFindUnique.mockReset().mockResolvedValue(alertRow());
  queueAdd.mockReset().mockResolvedValue(undefined);
  workerHandlers.clear();
});
const slackHttpError = (statusCode: number) => ({ code: "slack_webapi_http_error", statusCode });
const slackPlatformError = (error: string) => ({
  code: "slack_webapi_platform_error",
  data: { ok: false, error },
});

describe("isRetryableSlackError", () => {
  it("classifies each failure by whether a later attempt could still deliver it", async () => {
    const { isRetryableSlackError } = await importModule();
    const cases: [unknown, boolean][] = [
      [{ code: "slack_webapi_rate_limited", retryAfter: 30 }, true],
      [slackHttpError(429), true],
      [slackHttpError(503), true],
      [slackPlatformError("internal_error"), true],
      [Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }), true],
      // an unrecognised failure must never silently drop an alert
      ["boom", true],
      [undefined, true],
      // these will fail identically next time, so retrying only burns attempts
      [slackHttpError(400), false],
      [slackHttpError(401), false],
      [slackHttpError(404), false],
      [slackPlatformError("channel_not_found"), false],
      [slackPlatformError("invalid_auth"), false],
      [slackPlatformError("invalid_blocks"), false],
      // the HTTP status decides when a 4xx also carries a transient-looking code
      [{ statusCode: 400, data: { ok: false, error: "internal_error" } }, false],
      // but a rate-limit code outranks it: that is the one Slack asks us to back off on
      [{ code: "slack_webapi_rate_limited", statusCode: 429 }, true],
    ];

    for (const [error, retryable] of cases) {
      expect({ error, retryable: isRetryableSlackError(error) }).toMatchObject({ retryable });
    }
  });
});

describe("enqueueAlertNotification", () => {
  const payloadOf = (overrides: Record<string, unknown> = {}) => ({
    ...job,
    windowStart: new Date(job.windowStart),
    windowEnd: new Date(job.windowEnd),
    ...overrides,
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("serializes the window bounds to epoch ms and keys the job on the evaluation", async () => {
    const { enqueueAlertNotification } = await importModule();
    await enqueueAlertNotification(payloadOf({ emission }));
    await enqueueAlertNotification(payloadOf({ emission }));
    await enqueueAlertNotification(payloadOf({ windowEnd: new Date(job.windowEnd + 60_000) }));

    const [name, payload, options] = queueAdd.mock.calls[0];
    // JSON carries no Date, and the claim rides along so a non-delivery can be
    // undone against it.
    expect(payload.windowStart).toBe(job.windowStart);
    expect(payload.windowEnd).toBe(job.windowEnd);
    expect(payload.severity).toBe("ALERT");
    expect(payload.emission).toEqual(emission);

    // Without a jobId, an `add` that timed out after Redis had accepted it
    // enqueues a second copy of the same page on the retry.
    expect(options).toEqual({ jobId: `alert-al_1-${job.windowEnd}` });
    expect(options.jobId).toBe(name);
    const keys = queueAdd.mock.calls.map(([, , o]) => o.jobId);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it("rejects rather than hanging when the connection buffers the add indefinitely", async () => {
    // ioredis buffers commands issued while disconnected, so the add neither
    // resolves nor rejects: the tick hangs and its latch never clears.
    vi.useFakeTimers();
    queueAdd.mockImplementation(() => new Promise(() => {}));
    const { enqueueAlertNotification } = await importModule();

    const enqueued = enqueueAlertNotification(payloadOf());
    const settled = expect(enqueued).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(30_000);
    await settled;

    expect(queueAdd).toHaveBeenCalledTimes(3);
  });
});

describe("sendAlertNotification", () => {
  it("hands the rule's filters to the message builder", async () => {
    const { sendAlertNotification } = await importModule();
    const filters = [{ field: "span_kind", op: "=", value: "LLM" }];
    await sendAlertNotification({ ...job, filters });
    const params = buildAlertBlocks.mock.calls[0][0] as { filters?: unknown };
    expect(params.filters).toEqual(filters);
  });

  it("posts the built message as a coloured attachment with unfurling off", async () => {
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(job);

    expect(findUnique.mock.calls[0][0]).toMatchObject({ where: { id: "proj_1" } });
    expect(createSlackClient).toHaveBeenCalledWith("decrypted(enc-tok)");
    const arg = postMessage.mock.calls[0][0];
    expect(arg.channel).toBe("C_WORKSPACE");
    expect(arg.attachments).toEqual([
      { color: "#c0362c", blocks: [{ type: "section", text: { type: "mrkdwn", text: "alert" } }] },
    ]);
    expect(arg.text).toBe("[ALERT] rule");
    expect(arg.unfurl_links).toBe(false);
    expect(arg.unfurl_media).toBe(false);
    expect(logInfo.mock.calls[0][0]).toContain(
      "alert=al_1 project=proj_1 severity=ALERT channel=C_WORKSPACE",
    );

    // The builder takes dates back, having been handed epoch ms over the queue.
    const params = buildAlertBlocks.mock.calls[0][0] as { windowStart: Date; windowEnd: Date };
    expect(params.windowStart.getTime()).toBe(job.windowStart);
    // A job from before filters travelled renders as an unfiltered rule.
    expect((params as { filters?: unknown }).filters).toEqual([]);
    expect(params.windowEnd.getTime()).toBe(job.windowEnd);
    expect(params).toMatchObject({ alertId: "al_1", measure: "latency", aggregation: "p95" });
  });

  it("prefers the project channel, falling back to the workspace default", async () => {
    findUnique.mockResolvedValue(projectRow({ alertConfig: { slackChannelId: "C_PROJECT" } }));
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(job);
    expect(postMessage.mock.calls[0][0].channel).toBe("C_PROJECT");

    findUnique.mockResolvedValue(projectRow({ alertConfig: { slackChannelId: null } }));
    await sendAlertNotification(job);
    expect(postMessage.mock.calls[1][0].channel).toBe("C_WORKSPACE");
  });

  it("records a sent page as DELIVERED only against the emission that sent it", async () => {
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(compensableJob);

    expect(notifyWrites()).toHaveLength(1);
    const [write] = notifyWrites();
    expect(write.where).toEqual({ id: "al_1", alertedAt: new Date(emission.evaluatedAt) });
    expect(write.data.lastNotifyStatus).toBe("DELIVERED");
    expect(write.data.lastNotifyError).toBeNull();
    expect(write.data.lastNotifySeverity).toBe("ALERT");
    expect(write.data.lastNotifyAt).toBeInstanceOf(Date);
    // A sent page is never taken back.
    expect(stateWrites()).toHaveLength(0);
  });

  describe("whether the channel has seen the breach", () => {
    // Placed by the alertedAt the emission stamped, so a delivery that settles after
    // the rule moved on, was reset or was deleted writes nothing.
    const emitted = { id: "al_1", alertedAt: new Date(emission.evaluatedAt) };

    it.each(["ALERT", "NO_DATA"] as const)(
      "marks it seen once Slack accepts a %s page, at the delivery's own instant",
      async (severity) => {
        alertFindUnique.mockResolvedValue(alertRow({ severity }));
        const { sendAlertNotification } = await importModule();
        await sendAlertNotification({ ...compensableJob, severity });

        expect(deliveryWrites()).toHaveLength(1);
        const [write] = deliveryWrites();
        expect(write.where).toEqual(emitted);
        expect(write.data.pageDeliveredAt).toBeInstanceOf(Date);
        expect(write.data.pageDeliveredAt).toBe(notifyWrites()[0].data.lastNotifyAt);
      },
    );

    it("clears it once the recovery is delivered, only while the row is that recovery", async () => {
      alertFindUnique.mockResolvedValue(alertRow({ severity: "OK" }));
      const { sendAlertNotification } = await importModule();
      await sendAlertNotification({ ...compensableJob, severity: "OK", previousSeverity: "ALERT" });

      expect(deliveryWrites()).toEqual([
        {
          where: { ...emitted, severity: "OK" },
          data: {
            pageDeliveredAt: null,
            pageSlackChannelId: null,
            slackDeliveredEmissionAt: emitted.alertedAt,
          },
        },
      ]);
    });

    it("records nothing for a job queued before the emission claim existed", async () => {
      const { sendAlertNotification } = await importModule();
      await sendAlertNotification(job);

      expect(postMessage).toHaveBeenCalledTimes(1);
      expect(deliveryWrites()).toHaveLength(0);
    });

    it("records nothing for a page Slack did not accept", async () => {
      slackRefuses();
      const { sendAlertNotification } = await importModule();
      await sendAlertNotification(compensableJob);

      expect(deliveryWrites()).toHaveLength(0);
    });

    it("keeps the delivery when the flag cannot be written", async () => {
      alertUpdateMany.mockImplementation(async (args) => {
        if ("pageDeliveredAt" in args.data) throw new Error("pool exhausted");
        return { count: 1 };
      });
      const { sendAlertNotification } = await importModule();

      await expect(sendAlertNotification(compensableJob)).resolves.toBeUndefined();
      expect(logError).toHaveBeenCalledWith(
        expect.stringContaining("page delivery write failed alert=al_1"),
        expect.any(Error),
      );
      expect(notifyWrites()[0].data.lastNotifyStatus).toBe("DELIVERED");
      expect(stateWrites()).toHaveLength(0);
    });
  });

  it("gives the page back when the project it belonged to is gone", async () => {
    const reason = "project-missing";
    findUnique.mockResolvedValue(null);
    const { sendAlertNotification } = await importModule();
    await expect(sendAlertNotification(compensableJob)).resolves.toBeUndefined();

    const [revert] = stateWrites();
    // The pair the emission itself wrote is the predicate; the claim token is rewritten every tick.
    expect(revert.where).toMatchObject({
      id: "al_1",
      status: "ACTIVE",
      severity: "ALERT",
      alertedAt: new Date(emission.evaluatedAt),
    });
    expect(revert.data).toMatchObject({
      severity: "OK",
      alertedAt: null,
      severityChangedAt: new Date(emission.priorSeverityChangedAt),
    });
    // The evaluations between the emission and this failure really happened.
    expect(revert.data).not.toHaveProperty("lastEvaluatedAt");
    expect(revert.data.lastError).toContain(reason);

    const [outcome] = notifyWrites();
    expect(outcome.data.lastNotifyStatus).toBe("COMPENSATED");
    expect(outcome.data.lastNotifyError).toContain(reason);
    // The revert's CAS just won, so nothing newer can have landed: recorded unconditionally.
    expect(outcome.where).toEqual({ id: "al_1" });
  });

  it.each([
    ["the plan lost slack", () => hasEntitlement.mockReturnValue(false), "no-entitlement"],
    ["no channel is configured", () => findUnique.mockResolvedValue(noChannelRow), "no-channel"],
    [
      "the integration lost its token",
      () => findUnique.mockResolvedValue(noTokenRow),
      "no-bot-token",
    ],
    ["the stored token will not decrypt", failDecryption, "bot-token-undecryptable"],
    ["Slack refuses the message", slackRefuses, "permanent-slack-error"],
  ])("keeps the page and says what to fix when %s", async (_label, arrange, reason) => {
    // Nothing a later attempt or a later emission gets past, so giving the page
    // back would only hand the next tick the same breach to emit into the same
    // wall. The rule keeps the severity its evaluation produced.
    arrange();
    const { sendAlertNotification } = await importModule();
    await expect(sendAlertNotification(compensableJob)).resolves.toBeUndefined();

    expect(stateWrites()).toHaveLength(0);
    expect(notifyWrites()).toHaveLength(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("FAILED");
    expect(notifyWrites()[0].data.lastNotifyError).toContain(reason);
    expect(notifyWrites()[0].where).toEqual({
      id: "al_1",
      alertedAt: new Date(emission.evaluatedAt),
    });
  });

  it("stops the every-minute emit-and-take-back loop for a rule with no Slack channel", async () => {
    // Reachable by saving a rule without connecting Slack and breaching it. The
    // rollback restored exactly the severity `shouldEmit` reads for a fresh
    // breach, so the next tick emitted again, failed again, and so on: two row
    // writes and a job a minute, forever, and never a page.
    const stored: Record<string, unknown> = alertRow();
    alertUpdateMany.mockImplementation(async ({ where, data }) => {
      const matches = matchesAlertWhere(stored, where);
      if (matches) Object.assign(stored, data);
      return { count: matches ? 1 : 0 };
    });
    alertFindUnique.mockImplementation(async () => ({ ...stored }));
    findUnique.mockResolvedValue(noChannelRow);

    const { sendAlertNotification } = await importModule();
    const { applyAlertStateMachine } = await import("../../alerts/severity-state-machine.js");
    await sendAlertNotification(compensableJob);

    // Still breaching a minute later, and the row still records the page it
    // raised, so this tick and every tick after it has nothing new to say.
    const nextTick = applyAlertStateMachine(
      {
        severity: stored.severity as "ALERT",
        severityChangedAt: null,
        alertedAt: stored.alertedAt as Date | null,
      },
      "ALERT",
      new Date(emission.evaluatedAt + 60_000),
      { mode: "OFF" },
    );
    expect(nextTick.emit).toBe(false);
    // And the owner is not left guessing why nothing arrived.
    expect(stored.lastNotifyStatus).toBe("FAILED");
    expect(stored.lastNotifyError).toBe("no-channel");
  });

  it("drops a job whose emission a later evaluation has already replaced", async () => {
    // Attempts run out to half an hour: this recovery is still retrying when
    // the breach returns and pages. Sending it now would leave "recovered" as
    // the channel's last word on a rule that is in ALERT.
    alertFindUnique.mockResolvedValue(
      alertRow({ severity: "ALERT", alertedAt: new Date(emission.evaluatedAt + 5 * 60_000) }),
    );
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification({ ...compensableJob, severity: "OK", previousSeverity: "ALERT" });

    expect(postMessage).not.toHaveBeenCalled();
    // The state belongs to the emission that replaced this one, so it is left
    // alone; the outcome is held behind anything that emission has recorded.
    expect(stateWrites()).toHaveLength(0);
    expect(notifyWrites()).toHaveLength(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("SUPERSEDED");
    expect(notifyWrites()[0].where).toMatchObject({
      OR: [{ lastNotifyAt: null }, { lastNotifyAt: { lt: new Date(emission.evaluatedAt) } }],
    });
    expect(logInfo.mock.calls[0][0]).toContain("reason=superseded");
  });

  it("sends for the emission the rule still reads as its own", async () => {
    // The severity has not moved and the stamp is this job's, so half an hour
    // of retries later this is still the page the rule is waiting on.
    alertFindUnique.mockResolvedValue(alertRow());
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(compensableJob);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("DELIVERED");
  });

  it("sends a page that an empty window has carried into NO_DATA", async () => {
    // The window after the breach read nothing: the rule moved to NO_DATA and kept
    // this page's stamp, without emitting. The state machine still holds the page as
    // outstanding, so with renotify off nothing else will announce the breach.
    alertFindUnique.mockResolvedValue(alertRow({ severity: "NO_DATA" }));
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(compensableJob);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(notifyWrites()).toHaveLength(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("DELIVERED");
    expect(notifyWrites()[0].where).toEqual({
      id: "al_1",
      alertedAt: new Date(emission.evaluatedAt),
    });
    // Placed by the stamp, so the channel is recorded as having seen the breach.
    expect(deliveryWrites()).toHaveLength(1);
    expect(stateWrites()).toHaveLength(0);
  });

  it.each([
    [
      "a page whose gap a later emission re-stamped",
      compensableJob,
      alertRow({ severity: "NO_DATA", alertedAt: new Date(emission.evaluatedAt + 5 * 60_000) }),
    ],
    [
      "a recovery once the rule reads NO_DATA, even on the recovery's own stamp",
      { ...compensableJob, severity: "OK" as const, previousSeverity: "ALERT" as const },
      alertRow({ severity: "NO_DATA" }),
    ],
  ])("still drops %s", async (_label, payload, row) => {
    alertFindUnique.mockResolvedValue(row);
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(payload);

    expect(postMessage).not.toHaveBeenCalled();
    expect(stateWrites()).toHaveLength(0);
    expect(notifyWrites()).toHaveLength(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("SUPERSEDED");
  });

  it("gives the page back to a rule the half hour of retries kept re-claiming", async () => {
    // The regression: the delivery budget outruns the claim token many times
    // over, so a compensation keyed to that token matched no row on exactly the
    // path it exists for, and with renotify off the breach was never announced.
    writesLandOn(alertRow());
    findUnique.mockResolvedValue(null);
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(compensableJob);

    expect(stateWrites()).toHaveLength(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("COMPENSATED");
  });

  it("says FAILED when the alert has moved on since the emission it undoes", async () => {
    // The breach resolved on its own while Slack was down, so the rule is not
    // this job's to give back: it still reads as paged, which is a different
    // thing to tell the owner than a page taken back.
    writesLandOn(alertRow({ severity: "OK" }));
    findUnique.mockResolvedValue(null);
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(compensableJob);

    expect(stateWrites()).toHaveLength(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("FAILED");
    // The missed CAS is the proof the row is newer, so this FAILED must not bury a
    // DELIVERED the emission that moved it on has recorded since.
    expect(notifyWrites()[0].where).toEqual({
      id: "al_1",
      OR: [{ lastNotifyAt: null }, { lastNotifyAt: { lt: new Date(emission.evaluatedAt) } }],
    });
  });

  it.each([
    ["paused", { status: "PAUSED" }, "alert-paused"],
    // A gap carrying the page does not outrank the pause.
    ["paused during a gap", alertRow({ status: "PAUSED", severity: "NO_DATA" }), "alert-paused"],
    ["deleted", null, "alert-deleted"],
  ])("sends nothing for a rule %s while the job waited", async (_label, row, reason) => {
    alertFindUnique.mockResolvedValue(row);
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(compensableJob);

    expect(alertFindUnique.mock.calls[0][0]).toMatchObject({ where: { id: "al_1" } });
    expect(postMessage).not.toHaveBeenCalled();
    // The rule's own status decides this, so the project is never even read.
    expect(findUnique).not.toHaveBeenCalled();
    expect(notifyWrites()).toHaveLength(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("FAILED");
    expect(notifyWrites()[0].data.lastNotifyError).toBe(reason);
    expect(notifyWrites()[0].data.lastNotifySeverity).toBe("ALERT");
    // Pausing is itself something that happened to the rule, and a deleted rule
    // has nothing left to re-emit, so neither is rolled back.
    expect(stateWrites()).toHaveLength(0);
    expect(logInfo.mock.calls[0][0]).toContain(`reason=${reason}`);
  });

  it.each([
    ["paused", alertRow({ status: "PAUSED" }), "alert-paused"],
    ["deleted", null, "alert-deleted"],
  ])(
    "sends nothing for a rule %s while the channel was being resolved",
    async (_label, rowAtSend, reason) => {
      // The first read let the job through; the pause landed during the channel
      // and token round trips. The kill switch has to hold at the send itself.
      alertFindUnique.mockResolvedValueOnce(alertRow()).mockResolvedValueOnce(rowAtSend);
      const { sendAlertNotification } = await importModule();
      await sendAlertNotification(compensableJob);

      expect(findUnique).toHaveBeenCalledTimes(1);
      expect(alertFindUnique).toHaveBeenCalledTimes(2);
      expect(postMessage).not.toHaveBeenCalled();
      expect(notifyWrites()).toHaveLength(1);
      expect(notifyWrites()[0].data.lastNotifyStatus).toBe("FAILED");
      expect(notifyWrites()[0].data.lastNotifyError).toBe(reason);
      expect(stateWrites()).toHaveLength(0);
      expect(logInfo.mock.calls[0][0]).toContain(`reason=${reason} at=send`);
    },
  );

  it("drops, at the send, an emission a later evaluation replaced during the round trips", async () => {
    alertFindUnique
      .mockResolvedValueOnce(alertRow())
      .mockResolvedValueOnce(alertRow({ alertedAt: new Date(emission.evaluatedAt + 60_000) }));
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(compensableJob);

    expect(postMessage).not.toHaveBeenCalled();
    expect(notifyWrites()).toHaveLength(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("SUPERSEDED");
  });

  it("records FAILED without a revert for a job enqueued before the claim travelled", async () => {
    findUnique.mockResolvedValue(null);
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification(job);

    expect(stateWrites()).toHaveLength(0);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("FAILED");
    // With no emission there is no instant to hold it behind.
    expect(notifyWrites()[0].where).toEqual({ id: "al_1" });
  });

  it("does not give the page back on a failure the retry may still deliver", async () => {
    // The rule must keep believing it paged while attempts remain: reverting
    // here and delivering later pages a transition the row no longer records.
    postMessage.mockRejectedValue(slackHttpError(503));
    const { sendAlertNotification } = await importModule();

    await expect(sendAlertNotification(compensableJob)).rejects.toMatchObject({ statusCode: 503 });
    expect(stateWrites()).toHaveLength(0);
    expect(notifyWrites()).toHaveLength(0);
  });

  it("does not let a failed bookkeeping write fail a job that already sent", async () => {
    alertUpdateMany.mockRejectedValue(new Error("pool timeout"));
    const { sendAlertNotification } = await importModule();

    await expect(sendAlertNotification(compensableJob)).resolves.toBeUndefined();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });
});

describe("startAlertNotificationWorker", () => {
  it("consumes the alert-notification queue and delegates each job to the sender", async () => {
    const { startAlertNotificationWorker } = await importModule();
    startAlertNotificationWorker();

    const [name, processor, opts] = workerConstructed.mock.calls[0];
    expect(name).toBe("alert-notification");
    expect(opts).toMatchObject({ concurrency: 5 });
    expect(opts.settings.backoffStrategy(3)).toBe(3000);

    await processor({ data: job });
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  // The second row judges exhaustion by the budget the job was given rather
  // than by whatever today's constant happens to be.
  it.each([
    [12, 12],
    [5, 5],
  ])("gives the page back once attempt %i of %i spends the job's budget", async (made, of) => {
    const { startAlertNotificationWorker } = await importModule();
    startAlertNotificationWorker();

    workerHandlers.get("failed")?.(
      { id: "j1", attemptsMade: made, opts: { attempts: of }, data: compensableJob },
      new Error("rate limited"),
    );
    await vi.waitFor(() => expect(notifyWrites()).toHaveLength(1));

    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("COMPENSATED");
    expect(notifyWrites()[0].data.lastNotifyError).toBe("retries-exhausted");
  });

  it("gives the page back from the gap that carried it once its attempts run out", async () => {
    // Slack stayed down past the budget, and a window that read nothing has since
    // moved the rule to NO_DATA on this page's stamp. Left as it is, the rule reads
    // as paged and the breach is never announced.
    const gapSince = new Date(emission.evaluatedAt + 60_000);
    const stored: Record<string, unknown> = alertRow({
      severity: "NO_DATA",
      severityChangedAt: gapSince,
    });
    alertUpdateMany.mockImplementation(async ({ where, data }) => {
      const matches = matchesAlertWhere(stored, where);
      if (matches) Object.assign(stored, data);
      return { count: matches ? 1 : 0 };
    });
    const { startAlertNotificationWorker } = await importModule();
    const { applyAlertStateMachine } = await import("../../alerts/severity-state-machine.js");
    startAlertNotificationWorker();

    workerHandlers.get("failed")?.(
      { id: "j-gap", attemptsMade: 12, opts: { attempts: 12 }, data: compensableJob },
      new Error("service_unavailable"),
    );
    await vi.waitFor(() => expect(stored.lastNotifyError).toBe("retries-exhausted"));

    // Only the stamp goes back: NO_DATA and its clock are what the evaluations since read.
    expect(stored).toMatchObject({
      lastNotifyStatus: "COMPENSATED",
      severity: "NO_DATA",
      severityChangedAt: gapSince,
      alertedAt: null,
    });
    // With no page outstanding, the next breaching reading pages again, renotify off.
    const state = {
      severity: "NO_DATA" as const,
      severityChangedAt: stored.severityChangedAt as Date,
      alertedAt: stored.alertedAt as Date | null,
    };
    expect(
      applyAlertStateMachine(state, "ALERT", new Date(emission.evaluatedAt + 2 * 60_000), {
        mode: "OFF",
      }).emit,
    ).toBe(true);
  });

  it("leaves a replay whose attempts ran out due again, as the severity it announced", async () => {
    // The replay of a page Slack never received: the rule already read ALERT on the
    // failed page's stamp, so that is the prior state the replay's emission carries.
    const pagedAt = emission.evaluatedAt - 60 * 60_000;
    const replay = {
      ...job,
      previousSeverity: "ALERT" as const,
      emission: {
        evaluatedAt: emission.evaluatedAt,
        priorSeverity: "ALERT" as const,
        priorSeverityChangedAt: pagedAt,
        priorAlertedAt: pagedAt,
      },
    };
    const stored: Record<string, unknown> = alertRow({ severityChangedAt: new Date(pagedAt) });
    alertUpdateMany.mockImplementation(async ({ where, data }) => {
      const matches = matchesAlertWhere(stored, where);
      if (matches) Object.assign(stored, data);
      return { count: matches ? 1 : 0 };
    });

    const { startAlertNotificationWorker } = await importModule();
    const { applyAlertStateMachine } = await import("../../alerts/severity-state-machine.js");
    const { parseAlertRule } = await import("../../alerts/rule.js");
    const { redeliveryTargets } = await import("../../alerts/delivery.js");
    startAlertNotificationWorker();

    workerHandlers.get("failed")?.(
      { id: "j-replay", attemptsMade: 12, opts: { attempts: 12 }, data: replay },
      new Error("service_unavailable"),
    );
    await vi.waitFor(() => expect(stored.lastNotifyStatus).toBe("COMPENSATED"));

    expect(stored).toMatchObject({
      severity: "ALERT",
      alertedAt: new Date(pagedAt),
      lastNotifyError: "retries-exhausted",
      lastNotifySeverity: "ALERT",
    });
    const state = {
      severity: "ALERT" as const,
      severityChangedAt: stored.severityChangedAt as Date,
      alertedAt: stored.alertedAt as Date,
    };
    // A breach the state machine reads as already paged: renotify off, nothing to say.
    expect(
      applyAlertStateMachine(state, "ALERT", new Date(emission.evaluatedAt + 60_000), {
        mode: "OFF",
      }).emit,
    ).toBe(false);
    // Which is what leaves the redelivery to say it.
    const rule = parseAlertRule({
      id: "al_1",
      projectId: "proj_1",
      name: job.name,
      view: "SPANS",
      measure: job.measure,
      aggregation: job.aggregation,
      filters: [],
      window: job.window,
      thresholdOperator: job.thresholdOperator,
      threshold: job.threshold,
      renotify: { mode: "OFF" },
      noDataMode: "HOLD",
      ...state,
      lastNotifyStatus: stored.lastNotifyStatus as string,
      lastNotifyError: stored.lastNotifyError as string,
      lastNotifyAt: stored.lastNotifyAt as Date,
      lastNotifySeverity: stored.lastNotifySeverity as string,
      slackUpdatedAt: null,
    });
    expect(rule).not.toBeNull();
    expect(redeliveryTargets(rule!, "ALERT")).toEqual({ slack: "" });
  });

  it("hands a close job to the close sender, not to the page sender", async () => {
    const { startAlertNotificationWorker } = await importModule();
    startAlertNotificationWorker();

    const [, processor] = workerConstructed.mock.calls[0];
    await processor({ data: closeJob, updateData: vi.fn() });

    expect(buildAlertClosedBlocks).toHaveBeenCalledTimes(1);
    expect(buildAlertBlocks).not.toHaveBeenCalled();
    expect(postMessage).toHaveBeenCalledTimes(1);
  });

  it("puts a close back on the rule once its attempts run out, touching no delivery record", async () => {
    const { startAlertNotificationWorker } = await importModule();
    startAlertNotificationWorker();

    workerHandlers.get("failed")?.(
      { id: "j1", attemptsMade: 12, opts: { attempts: 12 }, data: closeJob },
      new Error("rate limited"),
    );
    await vi.waitFor(() => expect(closeRestores()).toHaveLength(1));

    // One delivery cycle is now counted against it.
    expect(closeRestores()[0].data.pendingClose).toEqual({ ...closeMarker, resends: 1 });
    expect(notifyWrites()).toHaveLength(0);
    expect(stateWrites()).toHaveLength(0);
  });

  it("counts each cycle a close runs out of, and gives up on it past the cap", async () => {
    const { ALERT_CLOSE_MAX_RESENDS } = await import("@traceroot/core");
    const { startAlertNotificationWorker } = await importModule();
    startAlertNotificationWorker();
    const exhaust = (resends: number) =>
      workerHandlers.get("failed")?.(
        { id: "j1", attemptsMade: 12, opts: { attempts: 12 }, data: { ...closeJob, resends } },
        new Error("rate limited"),
      );

    exhaust(ALERT_CLOSE_MAX_RESENDS - 1);
    await vi.waitFor(() => expect(closeRestores()).toHaveLength(1));
    expect(closeRestores()[0].data.pendingClose).toMatchObject({
      resends: ALERT_CLOSE_MAX_RESENDS,
    });

    // Without the cap a channel that never accepts the close is retried every
    // half hour for as long as the rule exists.
    exhaust(ALERT_CLOSE_MAX_RESENDS);
    await vi.waitFor(() =>
      expect(logError.mock.calls.some(([line]) => String(line).includes("given up"))).toBe(true),
    );
    expect(closeRestores()).toHaveLength(1);
  });

  it("puts a carried close back too when the page it rode on runs out of attempts", async () => {
    const { startAlertNotificationWorker } = await importModule();
    startAlertNotificationWorker();

    workerHandlers.get("failed")?.(
      {
        id: "j1",
        attemptsMade: 12,
        opts: { attempts: 12 },
        data: { ...compensableJob, closeFirst: closeMarker },
      },
      new Error("rate limited"),
    );
    await vi.waitFor(() => expect(notifyWrites()).toHaveLength(1));

    // The page is rolled back for the next tick to raise again, and the close
    // goes back with it so that tick sends the pair in order once more.
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("COMPENSATED");
    expect(closeRestores()).toHaveLength(1);
    expect(closeRestores()[0].data.pendingClose).toEqual({ ...closeMarker, resends: 1 });
  });

  it("leaves a job with attempts left alone, and logs the attempt as a retry", async () => {
    const { startAlertNotificationWorker } = await importModule();
    startAlertNotificationWorker();

    workerHandlers.get("failed")?.(
      { id: "j1", attemptsMade: 3, opts: { attempts: 12 }, data: compensableJob },
      new Error("rate limited"),
    );

    expect(alertUpdateMany).not.toHaveBeenCalled();
    const line = logError.mock.calls[0][0] as string;
    expect(line).toContain("j1");
    expect(line).toContain("attempt 3");
    expect(line).toContain("rate limited");
  });
});

describe("enqueueAlertClose", () => {
  it("marks the job as a close and gives every call a job id of its own", async () => {
    vi.useFakeTimers();
    try {
      const { enqueueAlertClose } = await importModule();
      const { kind: _kind, ...close } = closeJob;

      vi.setSystemTime(new Date("2026-06-23T12:32:00.000Z"));
      await enqueueAlertClose(close);
      vi.setSystemTime(new Date("2026-06-23T13:05:00.000Z"));
      await enqueueAlertClose(close);

      const [name, payload, options] = queueAdd.mock.calls[0];
      expect(payload).toEqual(closeJob);
      expect(options.jobId).toBe(name);
      // BullMQ dedupes against finished jobs too, so a close put back after
      // reaching nobody must not be swallowed by the id of its first attempt.
      expect(queueAdd.mock.calls[1][2].jobId).not.toBe(options.jobId);
      // Nor may it collide with the page the same tick enqueues for the rule.
      expect(name).toMatch(/^alert-close-al_1-/);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("sendAlertClose", () => {
  it("posts the built close, naming who made the change, and records no delivery", async () => {
    const { sendAlertClose } = await importModule();
    await sendAlertClose(closeJob);

    expect(buildAlertClosedBlocks).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj_1",
        alertId: "al_1",
        name: "Checkout p95 latency",
        reason: "edited",
        actor: "Ada",
      }),
    );
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ channel: "C_WORKSPACE", text: "[OK] rule", unfurl_links: false }),
    );
    // `lastNotify*` reports on the page the rule stands on, which a redelivery
    // reads; a close is about the page before it.
    expect(alertUpdateMany).not.toHaveBeenCalled();
  });

  it("names nobody for an account with no name, or one that is gone, and never reads an email", async () => {
    const { sendAlertClose } = await importModule();

    userFindUnique.mockResolvedValueOnce({ name: "" });
    await sendAlertClose(closeJob);
    userFindUnique.mockResolvedValueOnce(null);
    await sendAlertClose(closeJob);

    const actors = buildAlertClosedBlocks.mock.calls.map(
      ([params]) => (params as { actor: unknown }).actor,
    );
    expect(actors).toEqual([null, null]);
    // The channel's readers need not have access to the project, so the address
    // the app would fall back to is not even selected.
    expect(userFindUnique).toHaveBeenCalledWith({
      where: { id: "user_1" },
      select: { name: true },
    });
  });

  it("posts the close of a paused rule: pausing does not undo the discard", async () => {
    alertFindUnique.mockResolvedValue(alertRow({ status: "PAUSED" }));
    const { sendAlertClose } = await importModule();
    await sendAlertClose(closeJob);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(alertUpdateMany).not.toHaveBeenCalled();
  });

  it("posts an edit's close whose rule was deleted before the job ran", async () => {
    // The take cleared the marker, so the delete found no close of its own to send:
    // this job is the only close the page gets.
    alertFindUnique.mockResolvedValue(null);
    findDeleteAudit.mockResolvedValue({ actorUserId: "user_2", summary: {} });
    const { sendAlertClose } = await importModule();
    await sendAlertClose(closeJob);

    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(buildAlertClosedBlocks).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "edited" }),
    );
    expect(alertUpdateMany).not.toHaveBeenCalled();
  });

  it("drops rather than loops on a channel no retry can reach", async () => {
    const { sendAlertClose } = await importModule();

    findUnique.mockResolvedValue(noChannelRow);
    await sendAlertClose(closeJob);
    findUnique.mockResolvedValue(projectRow());
    slackRefuses();
    await sendAlertClose(closeJob);

    expect(alertUpdateMany).not.toHaveBeenCalled();
  });

  it("rethrows a failure a retry may still deliver, leaving the marker to the retry budget", async () => {
    postMessage.mockRejectedValue(slackHttpError(503));
    const { sendAlertClose } = await importModule();

    await expect(sendAlertClose(closeJob)).rejects.toMatchObject({ statusCode: 503 });
    expect(alertUpdateMany).not.toHaveBeenCalled();
  });
});

describe("processAlertJob", () => {
  const pageWithClose = { ...compensableJob, closeFirst: closeMarker };
  const posted = () =>
    postMessage.mock.calls.map(([message]) => (message as { text: string }).text);

  it("posts the carried close before the page, and drops it from the job once posted", async () => {
    const updateData = vi.fn().mockResolvedValue(undefined);
    const { processAlertJob } = await importModule();
    await processAlertJob({ data: pageWithClose, updateData });

    expect(posted()).toEqual(["[OK] rule", "[ALERT] rule"]);
    expect(buildAlertClosedBlocks).toHaveBeenCalledWith(
      expect.objectContaining({ alertId: "al_1", name: job.name, reason: "edited" }),
    );
    // A retry of the page alone must not post the close a second time.
    expect(updateData).toHaveBeenCalledWith(compensableJob);
  });

  it("does not try the page while the close is still failing, so a retry keeps the order", async () => {
    postMessage.mockRejectedValueOnce(slackHttpError(503));
    const updateData = vi.fn();
    const { processAlertJob } = await importModule();

    await expect(processAlertJob({ data: pageWithClose, updateData })).rejects.toMatchObject({
      statusCode: 503,
    });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(buildAlertBlocks).not.toHaveBeenCalled();
    expect(updateData).not.toHaveBeenCalled();
  });

  it("still pages when the close is one no retry can deliver", async () => {
    postMessage.mockRejectedValueOnce(slackPlatformError("invalid_blocks"));
    const { processAlertJob } = await importModule();
    await processAlertJob({ data: pageWithClose, updateData: vi.fn() });

    expect(posted()).toEqual(["[OK] rule", "[ALERT] rule"]);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("DELIVERED");
  });

  it("pages even when the posted close cannot be cleared from the job", async () => {
    const updateData = vi.fn().mockRejectedValue(new Error("redis down"));
    const { processAlertJob } = await importModule();
    await processAlertJob({ data: pageWithClose, updateData });

    expect(posted()).toEqual(["[OK] rule", "[ALERT] rule"]);
  });

  describe("a close that posted but could not be cleared from its job", () => {
    const stuckJob = (id: string) => ({
      id,
      data: pageWithClose,
      updateData: vi.fn().mockRejectedValue(new Error("redis down")),
    });

    it("is not posted again when the page behind it is retried", async () => {
      // The close goes out, clearing it fails, and the page then fails too: the
      // retry reads job data that still carries the close.
      postMessage.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(slackHttpError(503));
      const { processAlertJob } = await importModule();
      const job = stuckJob("stuck-retry");

      await expect(processAlertJob(job)).rejects.toMatchObject({ statusCode: 503 });
      await processAlertJob(job);

      expect(posted()).toEqual(["[OK] rule", "[ALERT] rule", "[ALERT] rule"]);
    });

    it("is not put back on the rule when that page runs out of attempts", async () => {
      postMessage.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(slackHttpError(503));
      const { processAlertJob, startAlertNotificationWorker } = await importModule();
      startAlertNotificationWorker();
      const job = stuckJob("stuck-exhausted");
      await expect(processAlertJob(job)).rejects.toMatchObject({ statusCode: 503 });

      workerHandlers.get("failed")?.(
        { ...job, attemptsMade: 12, opts: { attempts: 12 } },
        new Error("unavailable"),
      );
      await vi.waitFor(() => expect(notifyWrites()).toHaveLength(1));

      // The page is rolled back to be raised again; the close already reached
      // the channel, so restoring it would post it a second time.
      expect(closeRestores()).toHaveLength(0);
    });

    it("is forgotten once the job is done, so a later job with the same id starts clean", async () => {
      const { processAlertJob } = await importModule();
      await processAlertJob(stuckJob("stuck-reused"));
      await processAlertJob(stuckJob("stuck-reused"));

      expect(posted()).toEqual(["[OK] rule", "[ALERT] rule", "[OK] rule", "[ALERT] rule"]);
    });
  });

  it("sends a page that carries no close, and a close sent alone, as before", async () => {
    const updateData = vi.fn();
    const { processAlertJob } = await importModule();

    await processAlertJob({ data: compensableJob, updateData });
    await processAlertJob({ data: closeJob, updateData });

    expect(posted()).toEqual(["[ALERT] rule", "[OK] rule"]);
    expect(updateData).not.toHaveBeenCalled();
  });
});

describe("per-rule destinations", () => {
  const email = "oncall@example.com";
  beforeEach(() => {
    openingSmtp.mockReset();
    vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://relay.example.invalid:2525");
    vi.stubEnv("NEXT_PUBLIC_LOGO_URL", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const rule = {
    emailRecipient: email,
    slackEnabled: true,
    project: { name: "checkout", workspace: { name: "Acme" } },
  };

  function storedRule(overrides: Record<string, unknown> = {}) {
    const stored: Record<string, unknown> = alertRow({ ...rule, ...overrides });
    alertFindUnique.mockImplementation(async (args) => {
      const { select } = args as { select: Record<string, unknown> };
      return Object.fromEntries(Object.keys(select).map((field) => [field, stored[field]]));
    });
    alertUpdateMany.mockImplementation(async ({ where, data }) => {
      if (!matchesAlertWhere(stored, where)) return { count: 0 };
      for (const [field, value] of Object.entries(data)) {
        if (value !== undefined) stored[field] = value;
      }
      return { count: 1 };
    });
    return stored;
  }

  it.each([
    ["ALERT", "slack"],
    ["ALERT", "email"],
    ["OK", "slack"],
    ["OK", "email"],
  ] as const)(
    "a fresh worker skips the %s receipt for %s when Redis lost the checkpoint",
    async (severity, accepted) => {
      const stored = storedRule({
        severity,
        pageDeliveredAt: new Date(emission.evaluatedAt - 60_000),
        pageSlackChannelId: "C_WORKSPACE",
        pageEmailRecipient: email,
      });
      const successful = accepted === "slack" ? postMessage : sendEmail;
      const retrying = accepted === "slack" ? sendEmail : postMessage;
      retrying.mockRejectedValueOnce(new Error("temporary outage"));
      const data = { ...compensableJob, severity, targets: { slack: "", email } };
      const jobId = "restart-between-transports";
      const first = await importModule();
      await expect(
        first.processAlertJob({
          id: jobId,
          data,
          updateData: vi.fn().mockRejectedValue(new Error("Redis unavailable")),
        }),
      ).rejects.toThrow();
      expect(
        stored[accepted === "slack" ? "slackDeliveredEmissionAt" : "emailDeliveredEmissionAt"],
      ).toEqual(new Date(emission.evaluatedAt));

      vi.resetModules();
      const second = await importModule();
      await second.processAlertJob({ id: jobId, data, updateData: vi.fn() });
      expect(successful).toHaveBeenCalledTimes(1);
      expect(retrying).toHaveBeenCalledTimes(2);
      expect(stored.lastNotifyStatus).toBe("DELIVERED");

      if (severity === "ALERT") {
        const next = emission.evaluatedAt + 60_000;
        stored.alertedAt = new Date(next);
        await second.processAlertJob({
          data: { ...data, emission: { ...emission, evaluatedAt: next } },
          updateData: vi.fn(),
        });
        expect(successful).toHaveBeenCalledTimes(2);
        expect(retrying).toHaveBeenCalledTimes(3);
      }
    },
  );

  it.each(["email", "slack"] as const)(
    "retries only %s after the sibling delivered",
    async (failed) => {
      alertFindUnique.mockResolvedValue(alertRow(rule));
      const { processAlertJob } = await importModule();
      const route = failed === "email" ? sendEmail : postMessage;
      const sibling = failed === "email" ? postMessage : sendEmail;
      route.mockRejectedValueOnce(new Error("temporary outage"));
      const first = { ...compensableJob, targets: { email, slack: "" } };
      const save = vi.fn().mockResolvedValue(undefined);
      await expect(processAlertJob({ data: first, updateData: save })).rejects.toThrow(
        failed === "email" ? "SMTP alert delivery failed" : "temporary outage",
      );
      const retry = save.mock.lastCall?.[0];
      expect(retry.delivered).toBe(true);
      expect(Object.keys(retry.targets)).toEqual([failed]);
      if (failed === "slack") expect(retry.targets.slack).toBe("C_WORKSPACE");
      await processAlertJob({ data: retry, updateData: save });
      expect(sibling).toHaveBeenCalledTimes(1);
      expect(route).toHaveBeenCalledTimes(2);
      expect(stateWrites()).toHaveLength(0);
      expect(notifyWrites().at(-1)?.data.lastNotifyStatus).toBe("DELIVERED");
    },
  );

  it("checkpoints the Slack acceptance before entering SMTP", async () => {
    alertFindUnique.mockResolvedValue(alertRow(rule));
    const save = vi.fn().mockResolvedValue(undefined);
    sendEmail.mockImplementationOnce(async () => {
      expect(save.mock.lastCall?.[0]).toMatchObject({ targets: { email }, delivered: true });
      return true;
    });
    const { processAlertJob } = await importModule();
    await processAlertJob({
      data: { ...compensableJob, targets: { slack: "", email } },
      updateData: save,
    });
    expect(save.mock.lastCall?.[0].targets).toEqual({});
  });

  it("re-evaluates an undelivered breach if every queued destination was replaced", async () => {
    alertFindUnique.mockResolvedValue(alertRow({ ...rule, emailRecipient: "new@example.com" }));
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification({ ...compensableJob, targets: { email } });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(stateWrites()).toHaveLength(1);
    expect(notifyWrites()[0].data.lastNotifyStatus).toBe("COMPENSATED");
  });

  it.each(["page", "close"])(
    "drops a %s if the recipient changes during header rendering",
    async (kind) => {
      const stored = storedRule();
      openingSmtp.mockImplementationOnce(() => {
        queueMicrotask(() => {
          stored.emailRecipient = "replacement@example.com";
        });
      });
      const { sendAlertNotification, sendAlertClose } = await importModule();
      if (kind === "page") await sendAlertNotification({ ...compensableJob, targets: { email } });
      else await sendAlertClose({ ...closeJob, targets: { email } });
      expect(stored.emailRecipient).toBe("replacement@example.com");
      expect(sendEmail).not.toHaveBeenCalled();
      expect(deliveryWrites()).toHaveLength(0);
      if (kind === "page") expect(notifyWrites()[0].data.lastNotifyStatus).toBe("COMPENSATED");
    },
  );

  it("keeps the Slack receipt when the rule pauses during SMTP backoff", async () => {
    alertFindUnique.mockResolvedValue(alertRow(rule));
    sendEmail.mockRejectedValueOnce(new Error("temporary outage"));
    const save = vi.fn();
    const { processAlertJob } = await importModule();
    await expect(
      processAlertJob({
        data: { ...compensableJob, targets: { slack: "", email } },
        updateData: save,
      }),
    ).rejects.toThrow("SMTP alert delivery failed");
    expect(deliveryWrites()[0].data.pageSlackChannelId).toBe("C_WORKSPACE");
    const checkpoint = save.mock.lastCall?.[0];
    alertFindUnique.mockResolvedValue(alertRow({ ...rule, status: "PAUSED" }));
    await processAlertJob({ data: checkpoint, updateData: save });
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(notifyWrites().at(-1)?.data.lastNotifyStatus).toBe("DELIVERED");
    expect(stateWrites()).toHaveLength(0);
  });

  it("preserves a newer emission that lands between Slack and email", async () => {
    const stored = storedRule();
    const { processAlertJob } = await importModule();
    await processAlertJob({
      data: { ...compensableJob, targets: { slack: "", email } },
      updateData: vi.fn().mockImplementationOnce(async () => {
        expect(stored.pageSlackChannelId).toBe("C_WORKSPACE");
        Object.assign(stored, {
          alertedAt: new Date(emission.evaluatedAt + 60_000),
          lastNotifyStatus: "FAILED",
          lastNotifyError: "newer-attempt",
        });
      }),
    });
    expect(postMessage).toHaveBeenCalledOnce();
    expect(sendEmail).not.toHaveBeenCalled();
    expect(stored).toMatchObject({ lastNotifyStatus: "FAILED", lastNotifyError: "newer-attempt" });
  });

  it("mails a threshold using the shared branded card, without requiring Slack", async () => {
    alertFindUnique.mockResolvedValue(alertRow({ ...rule, slackEnabled: false }));
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification({ ...compensableJob, targets: { email }, name: "Slow <span>" });
    expect(postMessage).not.toHaveBeenCalled();
    const mail = sendEmail.mock.calls[0][0];
    expect(mail.to).toBe(email);
    expect(mail.attachments).toHaveLength(1);
    expect(mail.html).toContain(`src="cid:${mail.attachments[0].cid}"`);
    expect(mail.subject).toBe("[ALERT] Slow <span>");
    expect(mail.text).toContain("1834 ms");
    expect(mail.html).toContain("Slow &lt;span&gt;");
    expect(mail.html).toContain("Acme / checkout");
    expect(mail.html).toContain("P95 LATENCY");
    expect(deliveryWrites()[0].data.pageEmailRecipient).toBe(email);
  });

  it("reports partial delivery without rolling back the successful Slack page", async () => {
    alertFindUnique.mockResolvedValue(alertRow(rule));
    vi.stubEnv("TRACEROOT_SMTP_URL", "");
    const { sendAlertNotification } = await importModule();
    await sendAlertNotification({ ...compensableJob, targets: { email, slack: "" } });
    expect(notifyWrites()[0].data).toMatchObject({
      lastNotifyStatus: "DELIVERED",
      lastNotifyError: "partial-smtp-not-configured",
    });
    expect(stateWrites()).toHaveLength(0);
  });

  it("does not schedule an SMTP configuration retry for a recipient changed during the send", async () => {
    const stored = storedRule();
    const smtp = await import("@traceroot/core/smtp");
    vi.spyOn(smtp, "prepareSmtpEmail").mockResolvedValueOnce(async () => {
      stored.emailRecipient = "replacement@example.com";
      return false;
    });
    const { processAlertJob } = await importModule();
    await processAlertJob({
      data: { ...compensableJob, targets: { email, slack: "" } },
      updateData: vi.fn(),
    });
    expect(stored).toMatchObject({
      lastNotifyStatus: "DELIVERED",
      lastNotifyError: null,
      pageSlackChannelId: "C_WORKSPACE",
    });
    expect(notifyWrites().at(-1)?.where.emailRecipient).toBe(email);
  });

  it("honors disabled destinations and sends recovery to the original recipient alone", async () => {
    alertFindUnique.mockResolvedValue(
      alertRow({ ...rule, severity: "OK", pageEmailRecipient: email, pageDeliveredAt: new Date() }),
    );
    const { sendAlertNotification } = await importModule();
    const recovery = { ...compensableJob, severity: "OK" as const, targets: { email, slack: "" } };
    await sendAlertNotification(recovery);
    expect(postMessage).not.toHaveBeenCalled();
    expect(sendEmail).toHaveBeenCalledTimes(1);
    alertFindUnique.mockResolvedValue(
      alertRow({
        ...rule,
        severity: "OK",
        emailRecipient: "other@example.com",
        pageEmailRecipient: email,
      }),
    );
    await sendAlertNotification(recovery);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("authenticates a taken close against the delete audit after the rule is gone", async () => {
    alertFindUnique.mockResolvedValue(null);
    const { deletedAlertEmailFingerprint } = await import("@traceroot/core/email");
    const { sendAlertClose } = await importModule();
    const close = { ...closeJob, targets: { email } };
    await expect(sendAlertClose(close)).rejects.toThrow("Alert deletion not confirmed");
    expect(sendEmail).not.toHaveBeenCalled();
    findDeleteAudit.mockResolvedValue({
      actorUserId: "user_2",
      summary: {
        emailRoute: deletedAlertEmailFingerprint(close.alertId, email),
      },
    });
    await sendAlertClose(close);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][0].text).toContain("View alerts:");
    expect(userFindUnique).toHaveBeenCalledWith({
      where: { id: "user_2" },
      select: { name: true },
    });
    // Opting out or editing the address before deletion cancels that old target.
    findDeleteAudit.mockResolvedValue({ actorUserId: "user_2", summary: {} });
    await sendAlertClose(close);
    findDeleteAudit.mockResolvedValue({
      actorUserId: "user_2",
      summary: {
        emailRoute: deletedAlertEmailFingerprint(close.alertId, "other@example.com"),
      },
    });
    await sendAlertClose(close);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it("honors the last Slack selection when a taken close outlives its rule", async () => {
    alertFindUnique.mockResolvedValue(null);
    const { sendAlertClose } = await importModule();
    const routed = { ...closeJob, targets: { slack: "C_WORKSPACE" } };
    await expect(sendAlertClose(routed)).rejects.toThrow("Alert deletion not confirmed");
    findDeleteAudit.mockResolvedValue({ actorUserId: "user_2", summary: { slackEnabled: false } });
    await sendAlertClose(routed);
    await sendAlertClose(closeJob);
    expect(postMessage).not.toHaveBeenCalled();
    findDeleteAudit.mockResolvedValue({ actorUserId: "user_2", summary: { slackEnabled: true } });
    await sendAlertClose(routed);
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(buildAlertClosedBlocks).toHaveBeenCalledWith(
      expect.objectContaining({ reason: "deleted" }),
    );
  });

  it("drops the rebuilt close if the audited email route no longer matches at dispatch", async () => {
    alertFindUnique.mockResolvedValue(null);
    const { deletedAlertEmailFingerprint } = await import("@traceroot/core/email");
    const audit = (target: string) => ({
      actorUserId: "user_2",
      summary: { emailRoute: deletedAlertEmailFingerprint(closeJob.alertId, target) },
    });
    findDeleteAudit.mockResolvedValueOnce(audit(email)).mockResolvedValue(audit("new@example.com"));
    const { sendAlertClose } = await importModule();
    await sendAlertClose({ ...closeJob, targets: { email } });
    expect(findDeleteAudit).toHaveBeenCalledTimes(2);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("drops the rebuilt deletion email if the project is gone by dispatch", async () => {
    alertFindUnique.mockResolvedValue(null);
    const { deletedAlertEmailFingerprint } = await import("@traceroot/core/email");
    findDeleteAudit.mockResolvedValue({
      actorUserId: "user_2",
      summary: { emailRoute: deletedAlertEmailFingerprint(closeJob.alertId, email) },
    });
    findUnique
      .mockResolvedValueOnce(projectRow())
      .mockResolvedValue(projectRow({ deleteTime: new Date() }));
    const { sendAlertClose } = await importModule();
    await sendAlertClose({ ...closeJob, targets: { email } });
    expect(findDeleteAudit).toHaveBeenCalledOnce();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each(["email", "slack"] as const)(
    "delivers the healthy route’s new page during a %s close outage",
    async (failed) => {
      alertFindUnique.mockResolvedValue(alertRow(rule));
      const route = failed === "email" ? sendEmail : postMessage;
      const sibling = failed === "email" ? postMessage : sendEmail;
      route.mockRejectedValueOnce(new Error("outage"));
      const { processAlertJob } = await importModule();
      const save = vi.fn().mockResolvedValue(undefined);
      await expect(
        processAlertJob({
          data: {
            ...compensableJob,
            targets: { email, slack: "" },
            closeFirst: { ...closeMarker, targets: { email, slack: "C_WORKSPACE" } },
          },
          updateData: save,
        }),
      ).rejects.toThrow();
      expect(sibling).toHaveBeenCalledTimes(2); // Healthy close, then healthy breach.
      expect(route).toHaveBeenCalledTimes(1);
      const retry = save.mock.lastCall?.[0];
      expect(Object.keys(retry.targets)).toEqual([failed]);
      expect(Object.keys(retry.closeFirst.targets)).toEqual([failed]);
      await processAlertJob({ data: retry, updateData: save });
      expect(sibling).toHaveBeenCalledTimes(2);
      expect(route).toHaveBeenCalledTimes(3); // Retry close, then corresponding breach.
    },
  );

  it("a carried close retries email independently before sending the new page", async () => {
    alertFindUnique.mockResolvedValue(alertRow(rule));
    sendEmail.mockRejectedValueOnce(new Error("temporary outage"));
    const { processAlertJob } = await importModule();
    const save = vi.fn().mockResolvedValue(undefined);
    await expect(
      processAlertJob({
        data: {
          ...compensableJob,
          targets: { email },
          closeFirst: { ...closeMarker, targets: { email, slack: "C_WORKSPACE" } },
        },
        updateData: save,
      }),
    ).rejects.toThrow("SMTP alert delivery failed");
    const retry = save.mock.lastCall?.[0];
    expect(retry.closeFirst.targets).toEqual({ email });
    await processAlertJob({ data: retry, updateData: save });
    expect(postMessage).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls.map((args) => args[0].subject)).toEqual([
      "[OK] Checkout p95 latency",
      "[OK] Checkout p95 latency",
      "[ALERT] Checkout p95 latency",
    ]);
  });
});
