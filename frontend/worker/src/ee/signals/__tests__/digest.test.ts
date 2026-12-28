import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockAdd, mockRecipients, mockSlack, mockEmail, mockAlertConfig, mockWebhook, mockClient } =
  vi.hoisted(() => ({
    mockAdd: vi.fn(),
    mockWebhook: vi.fn(),
    mockRecipients: vi.fn(),
    mockSlack: vi.fn(),
    mockEmail: vi.fn(),
    mockAlertConfig: vi.fn(),
    mockClient: { value: undefined as Promise<unknown> | undefined },
  }));
vi.mock("../webhook.js", () => ({ deliverSignalWebhook: mockWebhook }));
vi.mock("../../../notifications/digest-schedule.js", () => ({
  getDigestQueue: () => ({ add: mockAdd, client: mockClient.value }),
  // The real token table is in core; these are the windows the tests use.
  alertWindowMs: (w: string | null | undefined) =>
    ({ "1m": 60_000, "30m": 1_800_000 })[w ?? ""] ?? 600_000,
}));
vi.mock("../../../notifications/digest-recipients.js", () => ({
  resolveRecipients: mockRecipients,
}));
vi.mock("../../../notifications/slack.js", () => ({ postSlackMessage: mockSlack }));
vi.mock("../../../notifications/email.js", () => ({ sendEmail: mockEmail }));
vi.mock("@traceroot/core", () => ({
  EMAIL_COLORS: {
    ink: "#0B1015",
    muted: "#5F646B",
    border: "#DFDFDF",
    surface: "#F4F4F6",
    white: "#FFFFFF",
    accent: "#14B8B0",
  },
  prisma: { detectorAlertConfig: { findUnique: mockAlertConfig } },
  escapeHtml: (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"),
  emailHeaderLines: { signals: () => ({ line1: "", line2: "" }) },
  renderEmailCard: (p: { title: string; bodyHtml: string }) =>
    `<card>${p.title}${p.bodyHtml}</card>`,
}));

import {
  SIGNAL_DIGEST_BACKOFF_BASE_MS,
  SIGNAL_DIGEST_MAX_RETRIES,
  enqueueSignalDigest,
  flushSignalDigest,
  loadDigestInput,
  nextRetryDelayMs,
  planSignalDigest,
  recordDigest,
  resetSignalDigestRetryStateForTests,
  sweepSignalDigests,
  type PendingSignal,
} from "../digest.js";

const T0 = Date.parse("2026-09-30T12:00:00Z");
const MIN = 60_000;

const sig = (over: Partial<PendingSignal> = {}): PendingSignal => ({
  id: "s1",
  title: "Timeout swallowed",
  criteriaCovers: "A tool timeout is reported to the user as a success.",
  detectorId: "d1",
  status: "open",
  hitCount: 3,
  runIds: ["r1", "r2", "r3"],
  reopenSeq: 0,
  notifiedReopenSeq: null,
  notifiedHitCount: 0,
  mergedIntoId: null,
  ...over,
});
const detectors = new Map([["d1", "Failure"]]);
const plan = (signals: PendingSignal[]) =>
  planSignalDigest({ signals, groupingDetectors: detectors });

beforeEach(() => {
  vi.clearAllMocks();
  mockClient.value = undefined;
  resetSignalDigestRetryStateForTests();
  vi.stubEnv("OPENAI_API_KEY", "sk");
  mockAdd.mockResolvedValue(undefined);
  mockSlack.mockResolvedValue(true);
  mockEmail.mockResolvedValue(true);
  mockWebhook.mockResolvedValue(true);
  mockAlertConfig.mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

describe("planSignalDigest", () => {
  it("announces a new signal with its summary, not anything about its RCA", () => {
    const p = plan([sig()]);
    expect(p.items).toEqual([
      {
        kind: "new",
        signalId: "s1",
        title: "Timeout swallowed",
        detectorId: "d1",
        detectorName: "Failure",
        hitCount: 3,
        summary: "A tool timeout is reported to the user as a success.",
      },
    ]);
    expect(p.consumed).toEqual([
      { id: "s1", reopenSeq: 0, hitCount: 3, runIds: ["r1", "r2", "r3"], sent: true },
    ]);
  });

  it("labels a reopening, with its summary", () => {
    const p = plan([sig({ reopenSeq: 2, notifiedReopenSeq: 1, notifiedHitCount: 3, hitCount: 4 })]);
    expect(p.items[0]).toMatchObject({
      kind: "reopened",
      hitCount: 4,
      summary: "A tool timeout is reported to the user as a success.",
    });
  });

  it("counts more hits on an announced signal silently", () => {
    const p = plan([
      sig(),
      sig({ id: "s2", notifiedReopenSeq: 0, notifiedHitCount: 10, hitCount: 14 }),
    ]);
    expect(p.items.map((i) => [i.signalId, i.kind])).toEqual([["s1", "new"]]);
    expect(p.consumed.map((c) => [c.id, c.sent, c.hitCount])).toEqual([
      ["s1", true, 3],
      ["s2", false, 14],
    ]);
    expect(plan([sig({ notifiedReopenSeq: 0, notifiedHitCount: 1, hitCount: 5 })]).items).toEqual(
      [],
    );
  });

  it("counts dismissed, resolved, merged and no-longer-grouping signals silently", () => {
    const p = plan([
      sig({ id: "a", status: "dismissed" }),
      sig({ id: "b", status: "resolved" }),
      sig({ id: "c", mergedIntoId: "x" }),
      sig({ id: "d", detectorId: "switched-off" }),
    ]);
    expect(p.items).toEqual([]);
    expect(p.consumed.map((c) => [c.id, c.sent])).toEqual([
      ["a", false],
      ["b", false],
      ["c", false],
      ["d", false],
    ]);
  });

  it("records a drop in hits (a hit moved away) without reporting it", () => {
    const p = plan([sig({ notifiedReopenSeq: 0, notifiedHitCount: 5, hitCount: 4 })]);
    expect(p.items).toEqual([]);
    expect(p.consumed).toEqual([
      { id: "s1", reopenSeq: 0, hitCount: 4, runIds: ["r1", "r2", "r3"], sent: false },
    ]);
  });
});

function fakeDb(signals: PendingSignal[]) {
  const updates: unknown[] = [];
  const raws: { sql: string; values: unknown[] }[] = [];
  const queries: string[] = [];
  const db = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      queries.push(sql);
      if (sql.includes("SELECT DISTINCT signal_id")) return [{ signalId: "moved-target" }];
      if (sql.includes("GROUP BY s.project_id"))
        return [
          // Default 10-minute window: due after 11 minutes, not after 5.
          { projectId: "p1", oldest: new Date(T0 - 11 * MIN), alertWindow: null },
          { projectId: "p2", oldest: new Date(T0 - 5 * MIN), alertWindow: null },
          // A 1-minute window: due after 2 minutes.
          { projectId: "p3", oldest: new Date(T0 - 2 * MIN), alertWindow: "1m" },
        ];
      return signals;
    }),
    $executeRaw: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
      const op = { sql: strings.join("?"), values };
      raws.push(op);
      if (op.sql.includes("SET notified_reopen_seq")) updates.push(op);
      return op;
    }),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(db)),
    detector: {
      findMany: vi.fn(async () => [
        { id: "d1", name: "Failure", enableSignals: true },
        { id: "d2", name: "Logic", enableSignals: false },
      ]),
    },
    signal: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        signals
          .filter((s) => where.id.in.includes(s.id))
          .map((s) => ({ projectId: "p1", detectorId: s.detectorId })),
      ),
    },
    signalHit: {
      findMany: vi.fn(async () => [{ signalId: "moved-target" }]),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  };
  return { db, updates, raws, queries };
}

describe("loadDigestInput", () => {
  it("reads unreported signals with their summaries, and the grouping detectors", async () => {
    // No RCA table in the fake: the digest must not read RCAs at all.
    const { db, queries } = fakeDb([sig(), sig({ id: "s2", detectorId: "d2" })]);
    const input = await loadDigestInput(db as never, "p1");
    expect(queries[0]).toContain("notified_reopen_seq IS DISTINCT FROM reopen_seq");
    expect(queries[0]).toContain('criteria_covers AS "criteriaCovers"');
    expect([...input.groupingDetectors]).toEqual([["d1", "Failure"]]);
    expect(Object.keys(input)).toEqual(["signals", "groupingDetectors"]);
  });

  it("names a loop's signals by the loop, or a deleted one, as the signal page does", async () => {
    const { db } = fakeDb([
      sig(),
      sig({ id: "s2", detectorId: "loop-det" }),
      sig({ id: "s3", detectorId: "gone-det" }),
    ]);
    db.detector.findMany.mockResolvedValue([
      { id: "d1", name: "Failure", owner: "user", enableSignals: true, loop: null },
      {
        id: "loop-det",
        name: "loop:loop-det",
        owner: "loop",
        enableSignals: true,
        loop: { id: "l1", name: "Coding agents" },
      },
      // A deleted Loop's detector, kept without its Loop.
      {
        id: "gone-det",
        name: "loop:gone-det",
        owner: "loop",
        enableSignals: true,
        loop: null,
      },
    ] as never);
    const input = await loadDigestInput(db as never, "p1");
    expect(input.groupingDetectors.get("loop-det")).toBe("Found by loop Coding agents");
    expect(input.groupingDetectors.get("gone-det")).toBe("Found by a deleted loop");
    expect(input.groupingDetectors.get("d1")).toBe("Failure");
  });

  it("treats every detector as not grouping without the signals key", async () => {
    vi.stubEnv("OPENAI_API_KEY", "");
    const { db } = fakeDb([sig()]);
    expect((await loadDigestInput(db as never, "p1")).groupingDetectors.size).toBe(0);
  });
});

describe("recordDigest", () => {
  it("marks only the snapshot hits, follows moves, and recounts their current owners", async () => {
    const { db, raws } = fakeDb([
      sig({ id: "a", detectorId: "d2" }),
      sig({ id: "b", detectorId: "d1" }),
      sig({ id: "unconsumed", detectorId: "d3" }),
    ]);
    await recordDigest(
      db as never,
      {
        items: [],
        consumed: [
          { id: "a", reopenSeq: 1, hitCount: 7, runIds: ["reported-before-move"], sent: true },
          { id: "b", reopenSeq: 0, hitCount: 2, runIds: ["silent"], sent: false },
        ],
      },
      new Date(T0),
    );
    expect(raws.find((r) => r.sql.includes("UPDATE signal_hits"))).toEqual({
      sql: expect.stringContaining("AND reported_at IS NULL"),
      values: [new Date(T0), ["reported-before-move", "silent"]],
    });
    expect(
      raws.filter((r) => r.sql.includes("pg_advisory_xact_lock")).map((r) => r.values),
    ).toEqual([
      ["p1", "d1"],
      ["p1", "d2"],
    ]);
    expect(
      raws.filter((r) => r.sql.includes("SET notified_reopen_seq")).map((r) => r.values),
    ).toEqual([
      [1, true, new Date(T0), "a"],
      [0, false, new Date(T0), "b"],
    ]);
    // Counted down from hit_count, so hits deleted since don't leave it behind.
    expect(raws.at(-1)).toEqual({
      sql: expect.stringMatching(
        /notified_hit_count = signals\.hit_count - \([\s\S]*h\.reported_at IS NULL/,
      ),
      values: [["a", "b", "moved-target"]],
    });
  });
});

describe("flushSignalDigest", () => {
  const recipients = {
    projectName: "Shop",
    workspaceId: "ws",
    slackChannelId: "C1",
    encryptedBotToken: "enc",
    emailAddresses: ["a@example.com"],
  };

  it("sends to Slack and email, then records what it reported", async () => {
    mockRecipients.mockResolvedValue(recipients);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { db, updates } = fakeDb([sig()]);
    const p = await flushSignalDigest("p1", T0, db as never);
    expect(p?.items).toHaveLength(1);
    expect(mockSlack).toHaveBeenCalledWith(
      expect.objectContaining({ channelId: "C1", text: "Signals in Shop: 1 new" }),
    );
    expect(mockEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ["a@example.com"],
        subject: "[traceroot] Signals in Shop: 1 new",
      }),
    );
    expect(updates).toHaveLength(1);
    log.mockRestore();
  });

  it("records changes without sending when the project has no channels", async () => {
    mockRecipients.mockResolvedValue(null);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { db, updates } = fakeDb([sig()]);
    await flushSignalDigest("p1", T0, db as never);
    expect(mockSlack).not.toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    log.mockRestore();
  });

  it("keeps going when one channel fails", async () => {
    mockRecipients.mockResolvedValue(recipients);
    mockSlack.mockRejectedValue(new Error("slack down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { db, updates } = fakeDb([sig()]);
    await flushSignalDigest("p1", T0, db as never);
    expect(mockEmail).toHaveBeenCalled();
    expect(updates).toHaveLength(1);
    error.mockRestore();
    log.mockRestore();
  });

  it("leaves the changes unreported when every send fails, for the sweeper to retry", async () => {
    mockRecipients.mockResolvedValue(recipients);
    mockSlack.mockRejectedValue(new Error("slack down"));
    mockEmail.mockRejectedValue(new Error("smtp down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { db, updates } = fakeDb([sig()]);
    await flushSignalDigest("p1", T0, db as never);
    expect(updates).toHaveLength(0);
    error.mockRestore();
    log.mockRestore();
  });

  it("records the changes when no channel is set up to deliver (no SMTP, no Slack plan)", async () => {
    mockRecipients.mockResolvedValue(recipients);
    mockSlack.mockResolvedValue(false);
    mockEmail.mockResolvedValue(false);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { db, updates } = fakeDb([sig()]);
    await flushSignalDigest("p1", T0, db as never);
    expect(updates).toHaveLength(1);
    log.mockRestore();
  });

  describe("signal webhook", () => {
    const webhook = { url: "https://hooks.example.com/in", encryptedSecret: "enc" };
    const withHook = { ...recipients, webhook };
    const quiet = () => [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
    ];

    it("sends the announced signals to the webhook alongside Slack and email", async () => {
      mockRecipients.mockResolvedValue(withHook);
      const spies = quiet();
      const { db, updates } = fakeDb([sig(), sig({ id: "s2", title: "Second" })]);
      await flushSignalDigest("p1", T0, db as never);
      expect(mockSlack).toHaveBeenCalled();
      expect(mockEmail).toHaveBeenCalled();
      expect(mockWebhook).toHaveBeenCalledTimes(1);
      expect(mockWebhook.mock.calls[0][0]).toMatchObject({ projectId: "p1", webhook });
      expect(mockWebhook.mock.calls[0][0].items.map((i: { title: string }) => i.title)).toEqual([
        "Timeout swallowed",
        "Second",
      ]);
      expect(updates).toHaveLength(2); // one recorded update per announced signal
      spies.forEach((s) => s.mockRestore());
    });

    it("does not call a webhook the project does not have", async () => {
      mockRecipients.mockResolvedValue({ ...recipients, webhook: null });
      const spies = quiet();
      const { db } = fakeDb([sig()]);
      await flushSignalDigest("p1", T0, db as never);
      expect(mockWebhook).not.toHaveBeenCalled();
      spies.forEach((s) => s.mockRestore());
    });

    it("still delivers a webhook-only project and records its changes", async () => {
      mockRecipients.mockResolvedValue({
        ...recipients,
        slackChannelId: null,
        encryptedBotToken: null,
        emailAddresses: [],
        webhook,
      });
      const spies = quiet();
      const { db, updates } = fakeDb([sig()]);
      await flushSignalDigest("p1", T0, db as never);
      expect(mockSlack).not.toHaveBeenCalled();
      expect(mockEmail).not.toHaveBeenCalled();
      expect(mockWebhook).toHaveBeenCalledTimes(1);
      expect(updates).toHaveLength(1);
      spies.forEach((s) => s.mockRestore());
    });

    it("lets Slack, email and the digest finish when the webhook fails", async () => {
      mockRecipients.mockResolvedValue(withHook);
      mockWebhook.mockResolvedValue(false);
      const spies = quiet();
      const { db, updates } = fakeDb([sig()]);
      await flushSignalDigest("p1", T0, db as never);
      expect(mockSlack).toHaveBeenCalled();
      expect(mockEmail).toHaveBeenCalled();
      expect(updates).toHaveLength(1);
      spies.forEach((s) => s.mockRestore());
    });

    it("records the digest even if the webhook sender throws", async () => {
      mockRecipients.mockResolvedValue(withHook);
      mockWebhook.mockRejectedValue(new Error("unexpected"));
      const spies = quiet();
      const { db, updates } = fakeDb([sig()]);
      await flushSignalDigest("p1", T0, db as never);
      expect(updates).toHaveLength(1);
      spies.forEach((s) => s.mockRestore());
    });

    it("records a webhook-only project even when its webhook fails (no retry)", async () => {
      mockRecipients.mockResolvedValue({
        ...recipients,
        slackChannelId: null,
        encryptedBotToken: null,
        emailAddresses: [],
        webhook,
      });
      mockWebhook.mockResolvedValue(false);
      const spies = quiet();
      const { db, updates } = fakeDb([sig()]);
      await flushSignalDigest("p1", T0, db as never);
      expect(updates).toHaveLength(1);
      expect(mockWebhook).toHaveBeenCalledTimes(1);
      spies.forEach((s) => s.mockRestore());
    });

    it("waits for the sweeper retry before sending to the webhook, so it never gets a repeat", async () => {
      mockRecipients.mockResolvedValue(withHook);
      mockSlack.mockRejectedValue(new Error("slack down"));
      mockEmail.mockRejectedValue(new Error("smtp down"));
      const spies = quiet();
      const { db, updates } = fakeDb([sig()]);
      await flushSignalDigest("p1", T0, db as never);
      expect(updates).toHaveLength(0);
      expect(mockWebhook).not.toHaveBeenCalled();
      spies.forEach((s) => s.mockRestore());
    });

    it("backs off retries across failures, skips sweeps before nextRetryAt, and stops after max retries", async () => {
      mockRecipients.mockResolvedValue(withHook);
      mockSlack.mockRejectedValue(new Error("slack down"));
      mockEmail.mockRejectedValue(new Error("smtp down"));
      const spies = quiet();
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      // Attempts 1..4 back off exponentially and are skipped by sweepSignalDigests until due.
      let now = T0;
      for (let attempt = 1; attempt < SIGNAL_DIGEST_MAX_RETRIES; attempt++) {
        mockAdd.mockClear();
        const { db, updates } = fakeDb([sig()]);
        await flushSignalDigest("p1", now, db as never);
        expect(updates).toHaveLength(0);
        expect(mockWebhook).not.toHaveBeenCalled();
        const expectedDelay = nextRetryDelayMs(attempt);
        expect(expectedDelay).toBe(SIGNAL_DIGEST_BACKOFF_BASE_MS * 2 ** (attempt - 1));
        expect(mockAdd).not.toHaveBeenCalled();

        // Sweeping before nextRetryAt skips p1; sweeping at nextRetryAt enqueues the single base job.
        mockAdd.mockClear();
        const { db: sweepDb } = fakeDb([]);
        await sweepSignalDigests(sweepDb as never, now + expectedDelay - 1_000);
        expect(mockAdd.mock.calls.map((c) => c[1].projectId)).not.toContain("p1");

        mockAdd.mockClear();
        await sweepSignalDigests(sweepDb as never, now + expectedDelay);
        expect(mockAdd.mock.calls.map((c) => c[1].projectId)).toContain("p1");

        now += expectedDelay;
      }

      // Attempt 5 (SIGNAL_DIGEST_MAX_RETRIES): escalates to console.error, records digest,
      // delivers the enabled webhook once after recording, and stops retrying.
      mockAdd.mockClear();
      const callOrder: string[] = [];
      const { db: finalDb, updates: finalUpdates } = fakeDb([sig()]);
      const origTransaction = finalDb.$transaction;
      finalDb.$transaction = vi.fn(async (fn: (tx: unknown) => unknown) => {
        callOrder.push("recordDigest");
        return origTransaction(fn);
      });
      mockWebhook.mockImplementationOnce(async () => {
        callOrder.push("webhook");
        return true;
      });
      await flushSignalDigest("p1", now, finalDb as never);
      expect(finalUpdates).toHaveLength(1);
      expect(mockWebhook).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual(["recordDigest", "webhook"]);
      expect(mockAdd).not.toHaveBeenCalled();
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          `[Digest] signals project=p1 failed after ${SIGNAL_DIGEST_MAX_RETRIES} attempts; stopping retries`,
        ),
      );
      expect(spies[0]).not.toHaveBeenCalledWith(expect.stringContaining("[Digest] sent signals"));

      errSpy.mockRestore();
      warnSpy.mockRestore();
      spies.forEach((s) => s.mockRestore());
    });

    it("delivers the enabled webhook once on give-up when Slack fails and email is not configured", async () => {
      mockRecipients.mockResolvedValue({ ...withHook, emailAddresses: [] });
      mockSlack.mockRejectedValue(new Error("channel_archived"));
      mockEmail.mockResolvedValue(false);
      const spies = quiet();
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      let now = T0;
      for (let attempt = 1; attempt < SIGNAL_DIGEST_MAX_RETRIES; attempt++) {
        const { db, updates } = fakeDb([sig()]);
        await flushSignalDigest("p1", now, db as never);
        expect(updates).toHaveLength(0);
        expect(mockWebhook).not.toHaveBeenCalled();
        now += nextRetryDelayMs(attempt);
      }

      const { db: finalDb, updates: finalUpdates } = fakeDb([sig()]);
      await flushSignalDigest("p1", now, finalDb as never);
      expect(finalUpdates).toHaveLength(1);
      expect(mockWebhook).toHaveBeenCalledTimes(1);
      expect(mockWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ projectId: "p1", webhook: withHook.webhook }),
      );

      errSpy.mockRestore();
      warnSpy.mockRestore();
      spies.forEach((s) => s.mockRestore());
    });

    it("clears retry state once a subsequent digest send succeeds", async () => {
      mockRecipients.mockResolvedValue(withHook);
      mockSlack.mockRejectedValueOnce(new Error("slack down"));
      mockEmail.mockRejectedValueOnce(new Error("smtp down"));
      const spies = quiet();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const { db: db1 } = fakeDb([sig()]);
      await flushSignalDigest("p1", T0, db1 as never);

      // Succeed on next attempt -> clears backoff, so a later failure starts at attempt 1 again.
      mockSlack.mockResolvedValue(true);
      mockEmail.mockResolvedValue(true);
      const { db: db2, updates } = fakeDb([sig()]);
      await flushSignalDigest("p1", T0 + 600_000, db2 as never);
      expect(updates).toHaveLength(1);

      mockSlack.mockRejectedValueOnce(new Error("slack down"));
      mockEmail.mockRejectedValueOnce(new Error("smtp down"));
      const { db: db3 } = fakeDb([sig()]);
      await flushSignalDigest("p1", T0 + 1_200_000, db3 as never);
      // At attempt 1 again -> sweep skips before +5m and enqueues at +5m.
      mockAdd.mockClear();
      await sweepSignalDigests(
        fakeDb([]).db as never,
        T0 + 1_200_000 + SIGNAL_DIGEST_BACKOFF_BASE_MS - 1_000,
      );
      expect(mockAdd.mock.calls.map((c) => c[1].projectId)).not.toContain("p1");
      mockAdd.mockClear();
      await sweepSignalDigests(
        fakeDb([]).db as never,
        T0 + 1_200_000 + SIGNAL_DIGEST_BACKOFF_BASE_MS,
      );
      expect(mockAdd.mock.calls.map((c) => c[1].projectId)).toContain("p1");

      warnSpy.mockRestore();
      spies.forEach((s) => s.mockRestore());
    });

    it("clears retry state when recorded with no configured recipients", async () => {
      mockRecipients.mockResolvedValue(withHook);
      mockSlack.mockRejectedValueOnce(new Error("slack down"));
      mockEmail.mockRejectedValueOnce(new Error("smtp down"));
      const spies = quiet();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      await flushSignalDigest("p1", T0, fakeDb([sig()]).db as never);

      // Channels removed -> terminal record clears prior retry state.
      mockRecipients.mockResolvedValue(null);
      await flushSignalDigest("p1", T0 + 60_000, fakeDb([sig()]).db as never);

      // Re-added and failing -> starts at attempt 1 again (5m backoff, not 10m).
      mockRecipients.mockResolvedValue(withHook);
      mockSlack.mockRejectedValueOnce(new Error("slack down"));
      mockEmail.mockRejectedValueOnce(new Error("smtp down"));
      await flushSignalDigest("p1", T0 + 120_000, fakeDb([sig()]).db as never);
      mockAdd.mockClear();
      await sweepSignalDigests(
        fakeDb([]).db as never,
        T0 + 120_000 + SIGNAL_DIGEST_BACKOFF_BASE_MS,
      );
      expect(mockAdd.mock.calls.map((c) => c[1].projectId)).toContain("p1");

      warnSpy.mockRestore();
      spies.forEach((s) => s.mockRestore());
    });

    it("persists retry state in Redis when configured and fails closed on Redis errors", async () => {
      vi.stubEnv("REDIS_URL", "redis://localhost:6379");
      const store = new Map<string, string>();
      const redis = {
        get: vi.fn(async (k: string) => store.get(k) ?? null),
        set: vi.fn(async (k: string, v: string) => {
          store.set(k, v);
          return "OK";
        }),
        del: vi.fn(async (k: string) => store.delete(k)),
      };
      mockClient.value = Promise.resolve(redis);
      mockRecipients.mockResolvedValue(withHook);
      mockSlack.mockRejectedValue(new Error("slack down"));
      mockEmail.mockRejectedValue(new Error("smtp down"));
      const spies = quiet();
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      await flushSignalDigest("p1", T0, fakeDb([sig()]).db as never);
      expect(redis.set).toHaveBeenCalledWith(
        "signal-digest:retry:p1",
        JSON.stringify({ attempts: 1, nextRetryAt: T0 + SIGNAL_DIGEST_BACKOFF_BASE_MS }),
        "PX",
        7 * 24 * 3_600_000,
      );

      // Redis read error fails closed (preserves in-memory / near-cap state, never resets to 0).
      mockAdd.mockClear();
      redis.get.mockRejectedValueOnce(new Error("redis read error"));
      await sweepSignalDigests(fakeDb([]).db as never, T0 + 1_000);
      expect(mockAdd.mock.calls.map((c) => c[1].projectId)).not.toContain("p1");

      // Redis write + del errors do not crash; terminal record still cleans up.
      redis.set.mockRejectedValueOnce(new Error("redis write error"));
      await flushSignalDigest("p1", T0 + 600_000, fakeDb([sig()]).db as never);
      redis.del.mockRejectedValueOnce(new Error("redis del error"));
      mockSlack.mockResolvedValue(true);
      mockEmail.mockResolvedValue(true);
      await flushSignalDigest("p1", T0 + 1_200_000, fakeDb([sig()]).db as never);
      expect(redis.del).toHaveBeenCalledWith("signal-digest:retry:p1");

      // Expired Redis key (redis.get returns null) is not resurrected from fallbackRetryState.
      await flushSignalDigest("p1", T0 + 2_000_000, fakeDb([sig()]).db as never);
      store.clear();
      mockAdd.mockClear();
      await sweepSignalDigests(fakeDb([]).db as never, T0 + 2_001_000);
      expect(mockAdd.mock.calls.map((c) => c[1].projectId)).toContain("p1");

      errSpy.mockRestore();
      warnSpy.mockRestore();
      spies.forEach((s) => s.mockRestore());
    });

    it("records the digest first, then sends to the webhook, after Slack and email have settled", async () => {
      mockRecipients.mockResolvedValue(withHook);
      let release: (v: boolean) => void = () => {};
      mockSlack.mockReturnValue(new Promise<boolean>((r) => (release = r)));
      const spies = quiet();
      const { db, updates } = fakeDb([sig()]);
      let recordedWhenSent = -1;
      mockWebhook.mockImplementation(async () => {
        recordedWhenSent = updates.length;
        return true;
      });
      const flushed = flushSignalDigest("p1", T0, db as never);
      await new Promise((r) => setTimeout(r, 20));
      expect(mockWebhook).not.toHaveBeenCalled(); // Slack has not settled
      release(true);
      await flushed;
      expect(mockWebhook).toHaveBeenCalledTimes(1);
      expect(recordedWhenSent).toBe(1); // the digest was already recorded
      spies.forEach((s) => s.mockRestore());
    });

    it("does not send to the webhook when recording the digest fails", async () => {
      mockRecipients.mockResolvedValue(withHook);
      const spies = quiet();
      const { db } = fakeDb([sig()]);
      db.$transaction.mockRejectedValueOnce(new Error("db down"));
      await expect(flushSignalDigest("p1", T0, db as never)).rejects.toThrow("db down");
      expect(mockWebhook).not.toHaveBeenCalled();
      spies.forEach((s) => s.mockRestore());
    });
  });

  it("does nothing when no signal changed", async () => {
    const { db } = fakeDb([]);
    expect(await flushSignalDigest("p1", T0, db as never)).toBe(null);
    expect(mockRecipients).not.toHaveBeenCalled();
  });
});

describe("scheduling", () => {
  it("enqueues one digest job per project, one notification window out", async () => {
    await enqueueSignalDigest("p1");
    expect(mockAlertConfig).toHaveBeenCalledWith(
      expect.objectContaining({ where: { projectId: "p1" } }),
    );
    expect(mockAdd).toHaveBeenCalledWith(
      "signal-digest-p1",
      { kind: "signals", projectId: "p1" },
      expect.objectContaining({
        jobId: "signal-digest-p1",
        delay: 600_000,
        removeOnComplete: true,
      }),
    );
  });

  it("uses the project's alert window when one is set", async () => {
    mockAlertConfig.mockResolvedValue({ alertWindow: "30m" });
    await enqueueSignalDigest("p1");
    expect(mockAdd.mock.calls[0][2].delay).toBe(1_800_000);
  });

  it("sweeps projects whose oldest unreported change is older than their window", async () => {
    const { db, queries } = fakeDb([]);
    expect(await sweepSignalDigests(db as never, T0)).toBe(2);
    expect(queries[0]).toContain("detector_alert_configs");
    expect(mockAdd.mock.calls.map((c) => [c[1].projectId, c[2].delay])).toEqual([
      ["p1", 0],
      ["p3", 0],
    ]);
  });
});
