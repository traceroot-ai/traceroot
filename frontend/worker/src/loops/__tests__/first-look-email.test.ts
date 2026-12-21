/**
 * First look's one-time email with Postgres faked by a table of run rows: each
 * fake statement is applied atomically, as Postgres applies one UPDATE to a
 * row, so two senders racing for a run see what two replicas would. The same
 * statements run against Postgres in first-look-email.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Row {
  id: string;
  projectId: string;
  loopId: string;
  trigger: string;
  status: string;
  summary: string | null;
  findingKeys: string[];
  finishedAt: Date;
  metadata: Record<string, unknown>;
}

interface FakeUser {
  id: string;
  email: string;
  name: string | null;
  onboarding: { unsubscribedAt: Date | null } | null;
}

const { rows, users, mockRecipients, mockSendEmail, mockProductSend, db } = vi.hoisted(() => {
  const rows = new Map<string, Row>();
  const users: FakeUser[] = [];
  const sql = (strings: TemplateStringsArray) => strings.join("?");
  const before = (iso: unknown) => new Date(String(iso));
  const attemptsOf = (r: Row) => (r.metadata.firstLookEmailAttempts as number | undefined) ?? 0;
  /** The statements bind the marker keys rather than spell them out. */
  const boundKeys = (text: string, values: unknown[]) => {
    if (text.includes("'firstLookEmail")) throw new Error(`key written into SQL: ${text}`);
    if (!values.includes("firstLookEmail")) throw new Error(`key not bound: ${text}`);
  };
  const db = {
    // readersFor: users whose address equals a recipient's, case-insensitively.
    user: {
      findMany: vi.fn(async (args: { where: { OR: { email: { equals: string } }[] } }) =>
        users
          .filter((u) =>
            args.where.OR.some((c) => c.email.equals.toLowerCase() === u.email.toLowerCase()),
          )
          .sort((a, b) => a.id.localeCompare(b.id)),
      ),
    },
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql(strings);
      boundKeys(text, values);
      // [key, key, cutoff]
      if (text.includes(`'"gave_up"'`)) {
        const out: { id: string }[] = [];
        for (const r of rows.values()) {
          if (
            r.trigger === "first_look" &&
            r.metadata.firstLookEmail === "pending" &&
            r.finishedAt < before(values[2])
          ) {
            r.metadata = { ...r.metadata, firstLookEmail: "gave_up" };
            out.push({ id: r.id });
          }
        }
        return out;
      }
      // [key, runId, key, attemptsKey]
      if (text.includes(`'"sent"'`)) {
        const r = rows.get(values[1] as string);
        if (!r || r.metadata.firstLookEmail !== "pending") return [];
        r.metadata = { ...r.metadata, firstLookEmail: "sent" };
        return [
          {
            id: r.id,
            projectId: r.projectId,
            loopId: r.loopId,
            loopName: "First look",
            status: r.status,
            summary: r.summary,
            findingKeys: r.findingKeys,
            agentStatus: (r.metadata.agentStatus as string | undefined) ?? null,
            attempts: attemptsOf(r),
          },
        ];
      }
      // [key, cutoff, attemptsKey, batch]
      if (text.startsWith("\n    SELECT id FROM loop_runs")) {
        return [...rows.values()]
          .filter(
            (r) =>
              r.trigger === "first_look" &&
              r.metadata.firstLookEmail === "pending" &&
              r.metadata.pendingFindings === undefined &&
              r.finishedAt < before(values[1]),
          )
          .sort(
            (a, b) =>
              attemptsOf(a) - attemptsOf(b) || a.finishedAt.getTime() - b.finishedAt.getTime(),
          )
          .slice(0, values[3] as number)
          .map((r) => ({ id: r.id }));
      }
      throw new Error(`unexpected query: ${text}`);
    }),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = sql(strings);
      boundKeys(text, values);
      // recordReached: [toKey, addresses (JSON), runId, key], only on "sent"
      if (text.includes("::jsonb)")) {
        const [toKey, json, id] = values as [string, string, string];
        if (toKey !== "firstLookEmailTo") throw new Error(`unexpected key ${toKey}`);
        const r = rows.get(id);
        if (!r || r.metadata.firstLookEmail !== "sent") return 0;
        r.metadata = { ...r.metadata, firstLookEmailTo: JSON.parse(json) };
        return 1;
      }
      // settle: [attemptsKey, attempts, key, to, runId, key], only from "sent"
      const [, attempts, , to, id] = values as [string, number, string, string, string];
      const r = rows.get(id);
      if (!r || r.metadata.firstLookEmail !== "sent") return 0;
      r.metadata = { ...r.metadata, firstLookEmail: to, firstLookEmailAttempts: attempts };
      return 1;
    }),
  };
  return {
    rows,
    users,
    mockRecipients: vi.fn(),
    mockSendEmail: vi.fn(),
    mockProductSend: vi.fn(),
    db,
  };
});

vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: db,
}));
vi.mock("../../notifications/digest-recipients.js", () => ({ resolveRecipients: mockRecipients }));
vi.mock("../../notifications/email.js", () => ({ sendEmail: mockSendEmail }));
vi.mock("@traceroot/core/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core/email")>()),
  sendEmail: mockProductSend,
}));

import { verifyUnsubscribeToken } from "@traceroot/core/email";
import { FIRST_LOOK_COPY } from "@traceroot/core/loops";

import {
  FIRST_LOOK_EMAIL_GIVE_UP_MS,
  FIRST_LOOK_EMAIL_MAX_ATTEMPTS,
  FIRST_LOOK_EMAIL_SEND_TIMEOUT_MS,
  firstLookEmailMark,
  greetingName,
  sendFirstLookEmail,
  sendFirstLookEmails,
} from "../first-look-email.js";

const NOW = new Date("2026-12-01T12:00:00Z");
const MIN = 60_000;

function addRun(id: string, over: Partial<Row> = {}): Row {
  const row: Row = {
    id,
    projectId: "proj_1",
    loopId: "loop_1",
    trigger: "first_look",
    status: "succeeded",
    summary: "2 fixes worth making.\nWhat to fix first:\n1. [Setup] A.\n2. [Cost] B.",
    findingKeys: ["a", "b"],
    finishedAt: new Date(NOW.getTime() - 10 * MIN),
    metadata: { agentStatus: "submitted", firstLookEmail: "pending" },
    ...over,
  };
  rows.set(id, row);
  return row;
}
const mark = (id: string) => rows.get(id)!.metadata.firstLookEmail;

const recipients = {
  projectName: "Shop",
  workspaceId: "ws",
  slackChannelId: null,
  encryptedBotToken: null,
  emailAddresses: ["owner@example.com"],
  webhook: null,
};

const SECRET = "test-unsubscribe-secret";
const owner = (over: Partial<FakeUser> = {}): FakeUser => ({
  id: "u_owner",
  email: "Owner@Example.com",
  name: "Ada Lovelace",
  onboarding: null,
  ...over,
});
/** The unsubscribe link in a sent email's text, and the address it opts out. */
function unsubscribedBy(text: string): string | null {
  const token = /unsubscribe\?t=(\S+)/.exec(text)?.[1];
  const check = token ? verifyUnsubscribeToken(token, [SECRET]) : { valid: false as const };
  return check.valid ? check.email : null;
}

beforeEach(() => {
  rows.clear();
  users.splice(0, users.length, owner());
  vi.clearAllMocks();
  vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", SECRET);
  // Product mail is not configured unless a test sets it up: the SMTP transport sends.
  vi.stubEnv("RESEND_API_KEY", "");
  // No signals unless a test sets their key.
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  mockRecipients.mockResolvedValue(recipients);
  mockSendEmail.mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("firstLookEmailMark", () => {
  it("queues the email for a First look run that ended quiet or succeeded", () => {
    expect(firstLookEmailMark("first_look", "quiet")).toEqual({ firstLookEmail: "pending" });
    expect(firstLookEmailMark("first_look", "succeeded")).toEqual({ firstLookEmail: "pending" });
  });

  it("queues nothing for a failed or timed-out run, or for any other trigger", () => {
    for (const status of ["failed", "timed_out", "skipped_no_traces"] as const) {
      expect(firstLookEmailMark("first_look", status)).toEqual({});
    }
    for (const trigger of ["manual", "schedule"] as const) {
      expect(firstLookEmailMark(trigger, "succeeded")).toEqual({});
      expect(firstLookEmailMark(trigger, "quiet")).toEqual({});
    }
  });
});

describe("sendFirstLookEmail", () => {
  it("sends the run's report to the digest's recipients and marks it sent", async () => {
    addRun("r1");
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mockRecipients).toHaveBeenCalledWith("proj_1");
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const email = mockSendEmail.mock.calls[0][0];
    // The user's own address, as their account holds it.
    expect(email.to).toEqual(["Owner@Example.com"]);
    expect(email.subject).toBe(FIRST_LOOK_COPY.email.subject.findings);
    expect(email.html).toContain(">Hi Ada,</p>");
    expect(email.html).toContain("<strong>1. Setup</strong>");
    // It ends at the project's Loops page.
    expect(email.html).toContain('href="http://localhost:3000/projects/proj_1/loops"');
    // Its one button: the Loop page, as this deployment makes no signals.
    expect(email.text).toContain(
      "View the results: http://localhost:3000/projects/proj_1/loops/loop_1\n",
    );
    expect(email.text).toContain(
      "Unsubscribe from product emails: http://localhost:3000/api/email/unsubscribe?t=",
    );
    expect(unsubscribedBy(email.text)).toBe("owner@example.com");
    expect(mockProductSend).not.toHaveBeenCalled();
    expect(mockSendEmail.mock.calls[0][1]).toBe(FIRST_LOOK_EMAIL_SEND_TIMEOUT_MS);
    expect(mark("r1")).toBe("sent");
    // Who it reached, lowercased, for the signal digest.
    expect(rows.get("r1")!.metadata.firstLookEmailTo).toEqual(["owner@example.com"]);
  });

  it("points its button at the Loop's signals, by the Loop's name, where findings make signals", async () => {
    vi.stubEnv("OPENAI_API_KEY", "sk-test");
    addRun("r1");
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    const { text } = mockSendEmail.mock.calls[0][0];
    expect(text).toContain(
      `View the results: http://localhost:3000/projects/proj_1/signals?${new URLSearchParams({
        filters: '[{"field":"loop","op":"in","value":["First look"]}]',
      })}\n`,
    );
  });

  it("records nobody when the email named only some of the run's problems", async () => {
    // Three recorded, two listed: the email says "+1 more", so the digest still announces them.
    addRun("r1", { findingKeys: ["a", "b", "c"] });
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mockSendEmail.mock.calls[0][0].text).toContain(FIRST_LOOK_COPY.email.more(1));
    expect(mark("r1")).toBe("sent");
    expect(rows.get("r1")!.metadata.firstLookEmailTo).toBeUndefined();
  });

  it("stays sent when recording who it reached fails, so nobody gets it twice", async () => {
    addRun("r1");
    const original = db.$executeRaw.getMockImplementation()!;
    db.$executeRaw.mockImplementation(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (strings.join("?").includes("::jsonb)")) throw new Error("connection reset");
        return original(strings, ...values);
      },
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mark("r1")).toBe("sent");
    expect(rows.get("r1")!.metadata.firstLookEmailTo).toBeUndefined();
    expect(await sendFirstLookEmail("r1")).toBe("taken");
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    db.$executeRaw.mockImplementation(original);
  });

  it("logs the claim and the send, and never an address", async () => {
    addRun("r1");
    await sendFirstLookEmail("r1");
    const lines = vi.mocked(console.log).mock.calls.map((c) => c.join(" "));
    expect(lines).toEqual([
      "[First look] run=r1 email claimed",
      "[First look] run=r1 email sent (findings) to 1 of 1 recipients (0 unsubscribed)",
    ]);
  });

  it("greets by the first word of a name that reads as one", () => {
    expect(greetingName("Ada Lovelace")).toBe("Ada");
    expect(greetingName("José")).toBe("José");
    expect(greetingName("user_123 x")).toBe(null);
    expect(greetingName("Mary-Jane Ng")).toBe("Mary-Jane");
    expect(greetingName("  ")).toBe(null);
    expect(greetingName(null)).toBe(null);
  });

  it("sends each user their own copy, and nothing to an address with no account", async () => {
    addRun("r1");
    users.push(owner({ id: "u_two", email: "two@example.com", name: null }));
    mockRecipients.mockResolvedValueOnce({
      ...recipients,
      emailAddresses: ["owner@example.com", "two@example.com", "list@example.com"],
    });
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    const sent = mockSendEmail.mock.calls.map((c) => c[0]);
    expect(sent.map((e) => e.to)).toEqual([["Owner@Example.com"], ["two@example.com"]]);
    expect(sent.map((e) => unsubscribedBy(e.text))).toEqual([
      "owner@example.com",
      "two@example.com",
    ]);
    expect(sent[1].text.startsWith("Hi,\n")).toBe(true);
  });

  it("sends the others their copy when the server rejects one address, and gives up only when nobody got it", async () => {
    addRun("r1");
    users.push(owner({ id: "u_two", email: "two@example.com" }));
    mockRecipients.mockResolvedValue({
      ...recipients,
      emailAddresses: ["owner@example.com", "two@example.com"],
    });
    mockSendEmail.mockRejectedValueOnce(Object.assign(new Error("550"), { responseCode: 550 }));
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mockSendEmail.mock.calls.map((c) => c[0].to)).toEqual([
      ["Owner@Example.com"],
      ["two@example.com"],
    ]);
    const lines = vi.mocked(console.log).mock.calls.map((c) => c.join(" "));
    expect(lines).toContain(
      "[First look] run=r1 email sent (findings) to 1 of 2 recipients (0 unsubscribed); 1 failed (code=550)",
    );

    addRun("r2");
    mockSendEmail
      .mockReset()
      .mockRejectedValue(Object.assign(new Error("550"), { responseCode: 550 }));
    expect(await sendFirstLookEmail("r2")).toBe("gave_up");
  });

  it("never sends a reader a second copy after a partial failure", async () => {
    addRun("r1");
    users.push(owner({ id: "u_two", email: "two@example.com" }));
    mockRecipients.mockResolvedValue({
      ...recipients,
      emailAddresses: ["owner@example.com", "two@example.com"],
    });
    mockSendEmail.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error("timeout"));
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mark("r1")).toBe("sent");
    expect(await sendFirstLookEmail("r1")).toBe("taken");
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
  });

  it("sends nothing to a user who unsubscribed from product email, as the follow-ups do", async () => {
    addRun("r1");
    users.splice(0, users.length, owner({ onboarding: { unsubscribedAt: new Date() } }));
    expect(await sendFirstLookEmail("r1")).toBe("skipped");
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockProductSend).not.toHaveBeenCalled();
    expect(mark("r1")).toBe("skipped");
    const lines = vi.mocked(console.log).mock.calls.map((c) => c.join(" "));
    expect(lines).toContain(
      "[First look] run=r1 email skipped: no recipient takes product email (1 unsubscribed, 0 without an account)",
    );
  });

  it("still sends to the recipients who did not unsubscribe", async () => {
    addRun("r1");
    users.push(
      owner({ id: "u_out", email: "out@example.com", onboarding: { unsubscribedAt: new Date() } }),
    );
    mockRecipients.mockResolvedValueOnce({
      ...recipients,
      emailAddresses: ["owner@example.com", "out@example.com"],
    });
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mockSendEmail.mock.calls.map((c) => c[0].to)).toEqual([["Owner@Example.com"]]);
  });

  it("skips when no unsubscribe link can be signed", async () => {
    addRun("r1");
    vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", "");
    expect(await sendFirstLookEmail("r1")).toBe("skipped");
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mark("r1")).toBe("skipped");
  });

  it("sends as product mail where product mail is configured", async () => {
    addRun("r1");
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("TRACEROOT_UPDATES_EMAIL_FROM", "updates@example.test");
    vi.stubEnv("TRACEROOT_UPDATES_EMAIL_REPLY_TO", "reply@example.test");
    vi.stubEnv("RESEND_PRODUCT_TOPIC_ID", "topic_1");
    mockProductSend.mockResolvedValueOnce({ sent: true, id: "em_1" });
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mockSendEmail).not.toHaveBeenCalled();
    const email = mockProductSend.mock.calls[0][0];
    expect(email).toMatchObject({
      to: "Owner@Example.com",
      kind: "product",
      replyTo: "reply@example.test",
      idempotencyKey: "first_look/r1/u_owner",
      tags: { category: "product", template: "first_look", variant: "findings" },
    });
    expect(email.headers["List-Unsubscribe"]).toMatch(
      /^<mailto:reply@example\.test\?subject=unsubscribe>, <http:\/\/localhost:3000\/api\/email\/unsubscribe\?t=/,
    );
  });

  it("sends once when two senders race for the same run", async () => {
    addRun("r1");
    let release: (v: boolean) => void = () => {};
    mockSendEmail.mockReturnValueOnce(new Promise<boolean>((r) => (release = r)));
    const first = sendFirstLookEmail("r1");
    const second = sendFirstLookEmail("r1");
    expect(await second).toBe("taken");
    release(true);
    expect(await first).toBe("sent");
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect(mark("r1")).toBe("sent");
    expect(await sendFirstLookEmail("r1")).toBe("taken");
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it("puts a run whose send threw back to pending, and the next try sends it", async () => {
    addRun("r1");
    mockSendEmail.mockRejectedValueOnce(new Error("smtp down"));
    expect(await sendFirstLookEmail("r1")).toBe("retry");
    expect(mark("r1")).toBe("pending");
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
  });

  it("gives up after three failed sends, counting each one", async () => {
    addRun("r1");
    mockSendEmail.mockRejectedValue(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }));
    expect(await sendFirstLookEmail("r1")).toBe("retry");
    expect(rows.get("r1")!.metadata.firstLookEmailAttempts).toBe(1);
    expect(await sendFirstLookEmail("r1")).toBe("retry");
    expect(await sendFirstLookEmail("r1")).toBe("gave_up");
    expect(mockSendEmail).toHaveBeenCalledTimes(FIRST_LOOK_EMAIL_MAX_ATTEMPTS);
    expect(rows.get("r1")!.metadata).toMatchObject({
      firstLookEmail: "gave_up",
      firstLookEmailAttempts: 3,
    });
    expect(await sendFirstLookEmail("r1")).toBe("taken");
  });

  it("gives up at once when the mail server rejects the email for good, without logging it", async () => {
    addRun("r1");
    mockSendEmail.mockRejectedValueOnce(
      Object.assign(new Error("550 owner@example.com: mailbox unavailable"), {
        responseCode: 550,
      }),
    );
    expect(await sendFirstLookEmail("r1")).toBe("gave_up");
    expect(rows.get("r1")!.metadata).toMatchObject({
      firstLookEmail: "gave_up",
      firstLookEmailAttempts: 1,
    });
    const logged = [
      ...vi.mocked(console.log).mock.calls,
      ...vi.mocked(console.error).mock.calls,
    ].map((c) => c.map(String).join(" "));
    expect(logged).toContain(
      "[First look] run=r1 email gave up: rejected by the mail server (code=550)",
    );
    expect(logged.join("\n")).not.toContain("example.com");
  });

  it("retries a 4xx reply like any other passing failure", async () => {
    addRun("r1");
    mockSendEmail.mockRejectedValueOnce(Object.assign(new Error("busy"), { responseCode: 421 }));
    expect(await sendFirstLookEmail("r1")).toBe("retry");
    expect(mark("r1")).toBe("pending");
  });

  it("puts the run back to pending when its recipients cannot be read", async () => {
    addRun("r1");
    mockRecipients.mockRejectedValueOnce(new Error("db down"));
    expect(await sendFirstLookEmail("r1")).toBe("retry");
    expect(mark("r1")).toBe("pending");
  });

  it("skips a project with no recipients, or with Slack only", async () => {
    addRun("r1");
    addRun("r2");
    mockRecipients.mockResolvedValueOnce(null);
    mockRecipients.mockResolvedValueOnce({
      ...recipients,
      emailAddresses: [],
      slackChannelId: "C1",
    });
    expect(await sendFirstLookEmail("r1")).toBe("skipped");
    expect(await sendFirstLookEmail("r2")).toBe("skipped");
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect([mark("r1"), mark("r2")]).toEqual(["skipped", "skipped"]);
  });

  it("skips when email is not configured (sendEmail has no transport)", async () => {
    addRun("r1");
    mockSendEmail.mockResolvedValueOnce(false);
    expect(await sendFirstLookEmail("r1")).toBe("skipped");
    expect(mark("r1")).toBe("skipped");
  });

  it("does nothing for a run without the mark", async () => {
    addRun("r1", { metadata: { agentStatus: "submitted" } });
    expect(await sendFirstLookEmail("r1")).toBe("taken");
    expect(mockRecipients).not.toHaveBeenCalled();
  });
});

describe("sendFirstLookEmails", () => {
  it("sends due runs, leaves runs too fresh or still publishing, and ignores unmarked ones", async () => {
    addRun("due");
    addRun("fresh", { finishedAt: new Date(NOW.getTime() - 30_000) });
    addRun("publishing", { metadata: { firstLookEmail: "pending", pendingFindings: {} } });
    addRun("old-run", { metadata: { agentStatus: "submitted" } });
    addRun("manual", { trigger: "manual" });
    expect(await sendFirstLookEmails(NOW)).toEqual({ sent: 1, skipped: 0, retry: 0, gave_up: 0 });
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    expect([mark("due"), mark("fresh"), mark("publishing"), mark("old-run")]).toEqual([
      "sent",
      "pending",
      "pending",
      undefined,
    ]);
  });

  it("sends a run once across two ticks running at the same time", async () => {
    addRun("r1");
    addRun("r2");
    const [a, b] = await Promise.all([sendFirstLookEmails(NOW), sendFirstLookEmails(NOW)]);
    expect(a.sent + b.sent).toBe(2);
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
    expect([mark("r1"), mark("r2")]).toEqual(["sent", "sent"]);
  });

  it("tries runs with fewer failed sends first, so a failing one never starves a newer one", async () => {
    addRun("failing", {
      finishedAt: new Date(NOW.getTime() - 60 * MIN),
      metadata: { firstLookEmail: "pending", firstLookEmailAttempts: 2 },
    });
    addRun("newer", { finishedAt: new Date(NOW.getTime() - 5 * MIN) });
    expect(await sendFirstLookEmails(NOW, { batch: 1 })).toMatchObject({ sent: 1 });
    expect([mark("failing"), mark("newer")]).toEqual(["pending", "sent"]);
  });

  it("gives up on a run still pending a day after its finish", async () => {
    addRun("stale", { finishedAt: new Date(NOW.getTime() - FIRST_LOOK_EMAIL_GIVE_UP_MS - MIN) });
    expect(await sendFirstLookEmails(NOW)).toEqual({ sent: 0, skipped: 0, retry: 0, gave_up: 1 });
    expect(mark("stale")).toBe("gave_up");
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it("keeps going past a run whose claim fails", async () => {
    addRun("a", { finishedAt: new Date(NOW.getTime() - 20 * MIN) });
    addRun("b");
    db.$queryRaw.mockImplementationOnce(db.$queryRaw.getMockImplementation()!); // give up
    db.$queryRaw.mockImplementationOnce(db.$queryRaw.getMockImplementation()!); // due
    db.$queryRaw.mockRejectedValueOnce(new Error("deadlock")); // claim of "a"
    expect((await sendFirstLookEmails(NOW)).sent).toBe(1);
    expect([mark("a"), mark("b")]).toEqual(["pending", "sent"]);
  });
});
