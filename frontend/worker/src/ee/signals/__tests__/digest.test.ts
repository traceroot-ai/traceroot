import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockAdd, mockRecipients, mockSlack, mockEmail, mockAlertConfig, mockWebhook } = vi.hoisted(
  () => ({
    mockAdd: vi.fn(),
    mockWebhook: vi.fn(),
    mockRecipients: vi.fn(),
    mockSlack: vi.fn(),
    mockEmail: vi.fn(),
    mockAlertConfig: vi.fn(),
  }),
);
const { mockFirstLook, mockEnabled } = vi.hoisted(() => ({
  mockFirstLook: vi.fn(),
  mockEnabled: vi.fn(),
}));
vi.mock("../../../loops/first-look-email.js", () => ({
  FIRST_LOOK_EMAIL_KEY: "firstLookEmail",
  FIRST_LOOK_EMAIL_TO_KEY: "firstLookEmailTo",
  recipientKey: (email: string) => "key-" + email.toLowerCase(),
  firstLookEmailEnabled: mockEnabled,
  sendFirstLookEmail: mockFirstLook,
}));
vi.mock("../webhook.js", () => ({ deliverSignalWebhook: mockWebhook }));
vi.mock("../../../notifications/digest-schedule.js", () => ({
  getDigestQueue: () => ({ add: mockAdd }),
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
  enqueueSignalDigest,
  flushSignalDigest,
  loadDigestInput,
  planSignalDigest,
  recordDigest,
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
  groupKey: null,
  firstSeenAt: new Date(T0),
  lastSeenAt: new Date(T0),
  ...over,
});
const detectors = new Map([["d1", "Failure"]]);
const plan = (signals: PendingSignal[]) =>
  planSignalDigest({ signals, groupingDetectors: detectors });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("OPENAI_API_KEY", "sk");
  mockEnabled.mockReturnValue(true);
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

type FirstLookRun = {
  state?: string;
  id?: string;
  detectorId: string;
  findingKeys: string[];
  emailedTo: unknown;
  reportKeys?: string[];
};

function fakeDb(signals: PendingSignal[], firstLookRuns: FirstLookRun[] = []) {
  const updates: unknown[] = [];
  const raws: { sql: string; values: unknown[] }[] = [];
  const queries: string[] = [];
  const db = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?");
      queries.push(sql);
      if (sql.includes("SELECT DISTINCT signal_id")) return [{ signalId: "moved-target" }];
      if (sql.includes("trigger = 'first_look'"))
        return structuredClone(firstLookRuns.map((run) => ({ finishedAt: new Date(T0), ...run })));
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

describe("First look's own email", () => {
  const loopSig = (over: Partial<PendingSignal> = {}) =>
    sig({
      detectorId: "loop-det",
      groupKey: "loop:no-session-ids",
      title: "Setup: most runs have no session id",
      ...over,
    });
  const loopDetectors = new Map([
    ["d1", "Failure"],
    ["loop-det", "Found by loop First look"],
  ]);
  const flagged = new Map([["loop-det\u0000loop:no-session-ids", new Set(["key-a@example.com"])]]);

  it("leaves a new signal First look's email covers out of the email only, for whom it reached", () => {
    const p = planSignalDigest({
      signals: [loopSig({ id: "fl" }), sig({ id: "other" })],
      groupingDetectors: loopDetectors,
      firstLookEmailed: flagged,
    });
    expect(p.items.map((i) => i.signalId)).toEqual(["fl", "other"]);
    expect(p.emailOmitted).toEqual([{ signalId: "fl", recipientKeys: ["key-a@example.com"] }]);
    // Still recorded as reported, so it is never announced later either.
    expect(p.consumed.map((c) => [c.id, c.sent])).toEqual([
      ["fl", true],
      ["other", true],
    ]);
  });

  it("still emails a reopened signal, and keys of other runs or Loops", () => {
    const p = planSignalDigest({
      signals: [
        loopSig({ id: "reopened", reopenSeq: 1, notifiedReopenSeq: 0 }),
        loopSig({ id: "reopened-before-digest", reopenSeq: 1, notifiedReopenSeq: null }),
        loopSig({ id: "other-key", groupKey: "loop:slow-search" }),
        sig({ id: "other-detector", detectorId: "d1", groupKey: "loop:no-session-ids" }),
      ],
      groupingDetectors: loopDetectors,
      firstLookEmailed: flagged,
    });
    expect(p.items).toHaveLength(4);
    expect(p.emailOmitted).toEqual([]);
  });

  it("excludes nothing without marked First look runs", () => {
    const p = planSignalDigest({ signals: [loopSig()], groupingDetectors: loopDetectors });
    expect(p.emailOmitted).toEqual([]);
  });

  it("uses only recorded recipients, including partial success before interruption", async () => {
    const { db } = fakeDb(
      [loopSig({ detectorId: "d1" })],
      [
        {
          detectorId: "d1",
          state: "sending",
          findingKeys: ["no-session-ids"],
          reportKeys: ["no-session-ids"],
          emailedTo: ["key-a", null],
        },
        {
          detectorId: "d1",
          state: "gave_up",
          findingKeys: ["no-session-ids"],
          reportKeys: ["no-session-ids"],
          emailedTo: ["key-b"],
        },
        { detectorId: "d1", state: "sent", findingKeys: ["slow-search"], emailedTo: null },
        { detectorId: "d1", state: "sent", findingKeys: ["bad-data"], emailedTo: [42] },
      ],
    );
    const input = await loadDigestInput(db as never, "p1");
    expect([...input.firstLookEmailed]).toEqual([
      ["d1\u0000loop:no-session-ids", new Set(["key-a", "key-b"])],
    ]);
    expect(mockFirstLook).not.toHaveBeenCalled();
  });

  describe("flush", () => {
    const recipients = {
      projectName: "Shop",
      workspaceId: "ws",
      slackChannelId: "C1",
      encryptedBotToken: "enc",
      emailAddresses: ["a@example.com"],
      webhook: { url: "https://hooks.example.com/in", encryptedSecret: "enc" },
    };
    const marked = [
      {
        detectorId: "loop-det",
        findingKeys: ["no-session-ids"],
        state: "sent",
        reportKeys: ["no-session-ids"],
        emailedTo: ["key-a@example.com"],
      },
    ];
    beforeEach(() => {
      mockRecipients.mockResolvedValue(recipients);
      vi.spyOn(console, "log").mockImplementation(() => {});
    });
    afterEach(() => vi.restoreAllMocks());
    const withLoop = (db: ReturnType<typeof fakeDb>["db"]) => {
      db.detector.findMany.mockResolvedValue([
        { id: "d1", name: "Failure", enableSignals: true },
        { id: "loop-det", name: "loop:loop-det", enableSignals: true },
      ] as never);
      return db;
    };

    it.each([T0, T0 + MIN])(
      "keeps the same key with a later hit (first seen %i)",
      async (first) => {
        const { db } = fakeDb(
          [loopSig({ firstSeenAt: new Date(first), lastSeenAt: new Date(T0 + MIN) })],
          marked,
        );
        await flushSignalDigest("p1", T0, withLoop(db) as never);
        expect(mockEmail.mock.calls[0][0].html).toContain("Setup: most runs");
      },
    );

    it("keeps a key with no matching report item even when the counts match", async () => {
      const { db } = fakeDb([loopSig()], [{ ...marked[0], reportKeys: ["different-key"] }]);
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(mockEmail.mock.calls[0][0].html).toContain("Setup: most runs");
    });

    it("emails only the other signals; Slack and the webhook get every one", async () => {
      const { db, updates } = fakeDb([loopSig({ id: "fl" }), sig({ id: "other" })], marked);
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(mockEmail).toHaveBeenCalledTimes(1);
      expect(mockEmail.mock.calls[0][0].subject).toContain("1 new");
      expect(mockEmail.mock.calls[0][0].html).not.toContain("Setup: most runs");
      expect(mockEmail.mock.calls[0][0].html).toContain("Timeout swallowed");
      expect(JSON.stringify(mockSlack.mock.calls[0][0].blocks)).toContain("Setup: most runs");
      expect(mockSlack.mock.calls[0][0].text).toContain("2 new");
      expect(
        mockWebhook.mock.calls[0][0].items.map((i: { signalId: string }) => i.signalId),
      ).toEqual(["fl", "other"]);
      expect(updates).toHaveLength(2);
    });

    it("sends no email when every signal is First look's, and still records them", async () => {
      const { db, updates } = fakeDb([loopSig({ id: "fl" })], marked);
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(mockEmail).not.toHaveBeenCalled();
      expect(mockSlack).toHaveBeenCalledTimes(1);
      expect(updates).toHaveLength(1);
    });

    it("records them when email is the only channel and nothing is left to send", async () => {
      mockRecipients.mockResolvedValue({
        ...recipients,
        slackChannelId: null,
        encryptedBotToken: null,
        webhook: null,
      });
      const { db, updates } = fakeDb([loopSig({ id: "fl" })], marked);
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(mockEmail).not.toHaveBeenCalled();
      expect(updates).toHaveLength(1);
    });

    it("emails them as usual when no First look run carries the mark", async () => {
      const { db } = fakeDb([loopSig({ id: "fl" })], []);
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(mockEmail).toHaveBeenCalledTimes(1);
    });

    it.each(["B@example.com", "b@example.com"])(
      "sends one filtered digest to the first address when repeated as %s",
      async (duplicate) => {
        mockRecipients.mockResolvedValue({
          ...recipients,
          emailAddresses: ["A@example.com", "B@example.com", duplicate],
        });
        const { db } = fakeDb([loopSig()], marked);
        await flushSignalDigest("p1", T0, withLoop(db) as never);
        expect(mockEmail.mock.calls.map(([mail]) => mail.to)).toEqual([["B@example.com"]]);
      },
    );

    it("sends uncovered items separately even for readers with identical content", async () => {
      mockRecipients.mockResolvedValue({
        ...recipients,
        emailAddresses: ["A@example.com", "team@example.com", "b@example.com"],
      });
      const { db, updates } = fakeDb([loopSig({ id: "fl" }), sig({ id: "other" })], marked);
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(mockFirstLook).not.toHaveBeenCalled();
      expect(mockEmail).toHaveBeenCalledTimes(3);
      const [[covered], [uncovered], [other]] = mockEmail.mock.calls;
      expect(covered.to).toEqual(["A@example.com"]);
      expect(covered.text).not.toContain("Setup: most runs");
      expect(covered.text).toContain("Timeout swallowed");
      expect(uncovered.to).toEqual(["team@example.com"]);
      expect(other.to).toEqual(["b@example.com"]);
      expect(other.text).toBe(uncovered.text);
      expect(uncovered.text).toContain("Setup: most runs");
      expect(uncovered.text).toContain("Timeout swallowed");
      expect(updates).toHaveLength(2);
      expect(mockSlack).toHaveBeenCalledTimes(1);
      expect(mockWebhook).toHaveBeenCalledTimes(1);
    });

    it("keeps other keys, unrelated signals and reopenings in their original sections", async () => {
      const { db } = fakeDb(
        [
          sig({ id: "other", title: "Unrelated" }),
          loopSig({ id: "fl" }),
          loopSig({
            id: "reopen",
            title: "Repeated failure",
            groupKey: "loop:recurrence",
            reopenSeq: 1,
            notifiedReopenSeq: 0,
          }),
          loopSig({ id: "extra", title: "Other key", groupKey: "loop:other" }),
        ],
        [{ ...marked[0], findingKeys: ["no-session-ids", "recurrence"] }],
      );
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      const { subject, text } = mockEmail.mock.calls[0][0];
      expect(subject).toContain("2 new, 1 reopened");
      expect(text).toMatch(
        /New:[\s\S]*Unrelated[\s\S]*Other key[\s\S]*Reopened:[\s\S]*Repeated failure/,
      );
      expect(text).not.toContain("Setup: most runs");
      expect(mockSlack.mock.calls[0][0].text).toContain("3 new, 1 reopened");
      expect(mockWebhook.mock.calls[0][0].items).toHaveLength(4);
    });

    it.each([
      { slack: "disabled", records: 1 },
      { slack: "delivered", records: 1 },
      { slack: "failed", records: 0 },
    ])("handles a filtered SMTP 550 with Slack $slack", async ({ slack, records }) => {
      mockRecipients.mockResolvedValue({
        ...recipients,
        slackChannelId: slack === "disabled" ? null : recipients.slackChannelId,
        emailAddresses: ["a@example.com", "team@example.com"],
      });
      const { db, updates } = fakeDb([loopSig()], marked);
      vi.spyOn(console, "error").mockImplementation(() => {});
      if (slack === "failed") mockSlack.mockRejectedValueOnce(new Error("Slack unavailable"));
      mockEmail.mockRejectedValueOnce({ responseCode: 550 });
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(mockEmail.mock.calls.map(([mail]) => mail.to)).toEqual([["team@example.com"]]);
      expect(mockSlack).toHaveBeenCalledTimes(slack === "disabled" ? 0 : 1);
      expect(updates).toHaveLength(records);
      expect(mockWebhook).toHaveBeenCalledTimes(records);
    });

    it("keeps a mixed 550 and 451 pending until only permanent refusals remain", async () => {
      mockRecipients.mockResolvedValue({
        ...recipients,
        slackChannelId: null,
        emailAddresses: ["a@example.com", "b@example.com", "c@example.com"],
      });
      const { db, updates } = fakeDb([loopSig()], marked);
      vi.spyOn(console, "error").mockImplementation(() => {});
      mockEmail
        .mockRejectedValueOnce({ responseCode: 550 })
        .mockRejectedValueOnce({ responseCode: 451 });
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(mockEmail.mock.calls.map(([mail]) => mail.to)).toEqual([
        ["b@example.com"],
        ["c@example.com"],
      ]);
      expect(updates).toHaveLength(0);
      expect(mockWebhook).not.toHaveBeenCalled();

      mockEmail.mockClear().mockRejectedValue({ responseCode: 550 });
      await flushSignalDigest("p1", T0 + MIN, withLoop(db) as never);
      expect(mockEmail).toHaveBeenCalledWith(expect.objectContaining({ to: ["c@example.com"] }));
      expect(updates).toHaveLength(1);
      expect(mockWebhook).toHaveBeenCalledTimes(1);
    });

    it.each([
      { slack: true, email: false, records: 1 },
      { slack: false, email: true, records: 1 },
      { slack: false, email: false, records: 0 },
    ])(
      "handles a filtered 451 with Slack success=$slack and email success=$email",
      async ({ slack, email, records }) => {
        mockRecipients.mockResolvedValue({
          ...recipients,
          emailAddresses: ["a@example.com", "b@example.com", "B@example.com", "team@example.com"],
        });
        const { db, updates } = fakeDb([loopSig()], marked);
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        if (!slack) mockSlack.mockRejectedValueOnce(new Error("Slack unavailable"));
        if (email) mockEmail.mockResolvedValueOnce(true);
        else mockEmail.mockRejectedValueOnce({ responseCode: 451 });
        mockEmail.mockRejectedValueOnce(
          Object.assign(new Error("team@example.com temporarily unavailable"), {
            responseCode: 451,
          }),
        );
        await flushSignalDigest("p1", T0, withLoop(db) as never);
        expect(JSON.stringify(log.mock.calls)).not.toContain("team@example.com");
        expect(mockEmail.mock.calls.map(([mail]) => mail.to)).toEqual([
          ["b@example.com"],
          ["team@example.com"],
        ]);
        expect(mockSlack).toHaveBeenCalledTimes(1);
        expect(updates).toHaveLength(records);
        expect(mockWebhook).toHaveBeenCalledTimes(records);
      },
    );

    it.each(["pending", "sending"])(
      "uses the shared claim for a %s review before the digest and rereads receipts",
      async (state) => {
        const run = { ...marked[0], id: "r1", state, emailedTo: [] as string[] };
        const { db } = fakeDb([loopSig()], [run]);
        mockFirstLook.mockImplementationOnce(async () => {
          run.emailedTo = ["key-a@example.com"];
          return "sent";
        });
        await flushSignalDigest("p1", T0, withLoop(db) as never);
        expect(mockFirstLook).toHaveBeenCalledExactlyOnceWith("r1");
        expect(mockEmail).not.toHaveBeenCalled();
        expect(mockSlack).toHaveBeenCalledTimes(1);
        expect(mockWebhook).toHaveBeenCalledTimes(1);
      },
    );

    it("keeps uncovered recipients after a partial send even if the worker failed", async () => {
      mockRecipients.mockResolvedValue({
        ...recipients,
        emailAddresses: ["a@example.com", "team@example.com"],
      });
      const run = { ...marked[0], id: "r1", state: "pending", emailedTo: [] as string[] };
      const { db } = fakeDb([loopSig()], [run]);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      mockFirstLook.mockImplementationOnce(async () => {
        run.emailedTo = ["key-a@example.com"];
        throw new Error("a@example.com");
      });
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(JSON.stringify(log.mock.calls)).not.toContain("a@example.com");
      expect(mockEmail.mock.calls.map(([m]) => m.to)).toEqual([["team@example.com"]]);
    });

    it.each(["sent", "retry", "taken"])(
      "keeps the digest without a receipt even if sender returned %s",
      async (outcome) => {
        const { db } = fakeDb(
          [loopSig()],
          [{ ...marked[0], id: "r1", state: "pending", emailedTo: null }],
        );
        mockFirstLook.mockResolvedValueOnce(outcome);
        await flushSignalDigest("p1", T0, withLoop(db) as never);
        expect(mockFirstLook).toHaveBeenCalledExactlyOnceWith("r1");
        expect(mockEmail.mock.calls[0][0].html).toContain("Setup: most runs");
      },
    );

    it.each([
      [false, "loop:no-session-ids"],
      [true, "loop:other"],
    ] as const)("does not dispatch paused or unrelated reviews", async (enabled, groupKey) => {
      mockEnabled.mockReturnValue(enabled);
      const { db } = fakeDb(
        [loopSig({ groupKey })],
        [{ ...marked[0], id: "r1", state: "pending", emailedTo: null }],
      );
      await flushSignalDigest("p1", T0, withLoop(db) as never);
      expect(mockFirstLook).not.toHaveBeenCalled();
      expect(mockEmail).toHaveBeenCalledTimes(1);
    });
  });
});

describe("loadDigestInput", () => {
  it("reads unreported signals with their summaries, and the grouping detectors", async () => {
    // No RCA table in the fake: the digest must not read RCAs at all.
    const { db, queries } = fakeDb([sig(), sig({ id: "s2", detectorId: "d2" })]);
    const input = await loadDigestInput(db as never, "p1");
    expect(queries[0]).toContain("notified_reopen_seq IS DISTINCT FROM reopen_seq");
    expect(queries[0]).toContain('criteria_covers AS "criteriaCovers"');
    expect([...input.groupingDetectors]).toEqual([["d1", "Failure"]]);
    expect(Object.keys(input)).toEqual(["signals", "groupingDetectors", "firstLookEmailed"]);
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
        emailOmitted: [],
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
