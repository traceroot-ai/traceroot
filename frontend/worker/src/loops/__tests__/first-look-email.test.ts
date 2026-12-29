/**
 * First look's one-time email with Postgres faked by a table of run rows: each
 * fake statement is applied atomically, as Postgres applies one UPDATE to a
 * row, so two senders racing for a run see what two replicas would.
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
  const attemptsOf = (r: Row) => (r.metadata.firstLookEmailAttempts as number | undefined) ?? 0;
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
      if (!text.includes("RETURNING id")) throw Error("unexpected statement");
      const [lease, until, id, cutoff, now] = values as [string, number, string, string, number];
      const r = rows.get(id);
      if (
        !r ||
        r.trigger !== "first_look" ||
        !["quiet", "succeeded"].includes(r.status) ||
        r.finishedAt < new Date(cutoff)
      )
        return [];
      const m = r.metadata;
      if (
        m.firstLookEmail !== "pending" &&
        !(m.firstLookEmail === "sending" && Number(m.firstLookEmailUntil) <= now)
      )
        return [];
      r.metadata = {
        ...m,
        firstLookEmail: "sending",
        firstLookEmailLease: lease,
        firstLookEmailUntil: until,
      };
      return [{ ...r, tracesRead: 12, attempts: attemptsOf(r) }];
    }),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const [id, lease] = values.slice(-2) as string[];
      const r = rows.get(id);
      if (!r || r.metadata.firstLookEmailLease !== lease) return 0;
      if (sql(strings).includes("jsonb_set")) {
        const field = String(values[0]);
        const current = (r.metadata[field] ?? []) as string[];
        r.metadata = { ...r.metadata, [field]: [...current, values[2]] };
      } else {
        r.metadata = {
          ...r.metadata,
          firstLookEmail: values[0],
          firstLookEmailAttempts: values[1],
        };
        delete r.metadata.firstLookEmailLease;
        delete r.metadata.firstLookEmailUntil;
      }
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
  FIRST_LOOK_EMAIL_MAX_ATTEMPTS,
  FIRST_LOOK_EMAIL_SEND_TIMEOUT_MS,
  greetingName,
  sendFirstLookEmail,
} from "../first-look-email.js";

const NOW = new Date();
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
  vi.stubEnv("FIRST_LOOK_EMAIL_ENABLED", "true");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3000");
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
    expect(email.text).toContain(
      "View report: http://localhost:3000/projects/proj_1/loops/loop_1?report=r1",
    );
    expect(email.text).toContain("989 Market St");
    expect(email.html).toContain("989 Market St");
    expect(email.text).toContain(
      "Unsubscribe from product emails: http://localhost:3000/api/email/unsubscribe?t=",
    );
    expect(unsubscribedBy(email.text)).toBe("owner@example.com");
    expect(mockProductSend).not.toHaveBeenCalled();
    expect(mockSendEmail.mock.calls[0][1]).toBe(FIRST_LOOK_EMAIL_SEND_TIMEOUT_MS);
    expect(mark("r1")).toBe("sent");
  });

  it("uses the same signed URL in HTTPS one-click headers and the body", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://example.test");
    addRun("r1");
    await sendFirstLookEmail("r1");
    const { headers, text } = mockSendEmail.mock.calls[0][0];
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    expect(headers["List-Unsubscribe"]).toBe(
      "<" + text.match(/https:\/\/example.test\/api\/email\/unsubscribe\?t=\S+/)?.[0] + ">",
    );
  });

  it("uses saved blocks and never includes the private prompt or raw metadata", async () => {
    addRun("r1", {
      summary: "Conflicting text.",
      metadata: {
        firstLookEmail: "pending",
        reportV1: {
          version: 1,
          blocks: [
            {
              kind: "item",
              item: {
                number: "1",
                area: "Speed",
                lines: ["Repeated requests."],
                fix: ["Private instruction."],
              },
            },
          ],
        },
        extra: "Sensitive payload.",
      },
    });
    await sendFirstLookEmail("r1");
    const { html, text } = mockSendEmail.mock.calls[0][0];
    for (const part of [html, text]) {
      expect(part).toContain("Repeated requests.");
      expect(part).not.toMatch(/Private instruction|Sensitive payload|Conflicting text/);
    }
  });

  it("does not claim while disabled", async () => {
    addRun("r1");
    vi.stubEnv("FIRST_LOOK_EMAIL_ENABLED", "false");
    expect(await sendFirstLookEmail("r1")).toBe("taken");
    expect(mark("r1")).toBe("pending");
  });

  it("reclaims an abandoned lease without resending checkpointed copies", async () => {
    const run = addRun("r1");
    db.$executeRaw
      .mockImplementationOnce(db.$executeRaw.getMockImplementation()!)
      .mockRejectedValueOnce(new Error("interrupted"));
    await expect(sendFirstLookEmail("r1")).rejects.toThrow("interrupted");
    expect(await sendFirstLookEmail("r1")).toBe("taken");
    run.metadata.firstLookEmailUntil = 0;
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it.each(["", "invalid", "http://example.test", "https://example.test/?query=1", "file:///path"])(
    "skips unusable app origin %s",
    async (origin) => {
      addRun("r1");
      vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
      expect(await sendFirstLookEmail("r1")).toBe("skipped");
      expect(mockSendEmail).not.toHaveBeenCalled();
    },
  );

  it("accepts an HTTPS origin with mixed case and the default port", async () => {
    addRun("r1");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "HTTPS://Example.Test:443/");
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mockSendEmail.mock.calls[0][0].headers["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click",
    );
  });

  it.each([
    ["production", "http://localhost:3000"],
    [undefined, "http://localhost:3000"],
    [undefined, "https://127.0.0.2"],
    ["production", "https://[::1]"],
    ["staging", "https://app.localhost."],
  ] as const)(
    "blocks loopback SMTP links outside development and test (%s, %s)",
    async (mode, origin) => {
      addRun("r1");
      vi.stubEnv("NODE_ENV", mode);
      vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
      expect(await sendFirstLookEmail("r1")).toBe("skipped");
      expect(mockSendEmail).not.toHaveBeenCalled();
    },
  );

  it("rejects loopback links for the product provider", async () => {
    addRun("r1");
    vi.stubEnv("RESEND_API_KEY", "test");
    vi.stubEnv("TRACEROOT_UPDATES_EMAIL_FROM", "updates@example.test");
    vi.stubEnv("TRACEROOT_UPDATES_EMAIL_REPLY_TO", "reply@example.test");
    vi.stubEnv("RESEND_PRODUCT_TOPIC_ID", "topic");
    expect(await sendFirstLookEmail("r1")).toBe("skipped");
    expect(mockProductSend).not.toHaveBeenCalled();
  });

  it("tries deferred readers before retrying slow ones, with three tries per reader", async () => {
    addRun("r1");
    const emails = Array.from({ length: 12 }, (_, i) => `r${i}@example.test`);
    users.splice(0, users.length, ...emails.map((email) => owner({ id: email, email })));
    mockRecipients.mockResolvedValue({ ...recipients, emailAddresses: emails });
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    mockSendEmail.mockImplementation(async () => {
      await Promise.resolve();
      now += 60_001;
      throw new Error("slow");
    });
    for (let i = 0; i < 12 && mark("r1") === "pending"; i++) await sendFirstLookEmail("r1");
    const tried = mockSendEmail.mock.calls.map(([mail]) => mail.to[0]);
    expect(new Set(tried.slice(0, emails.length))).toEqual(new Set(emails));
    expect(emails.map((email) => tried.filter((to) => to === email).length)).toEqual(
      emails.map(() => 3),
    );
    expect(mark("r1")).toBe("gave_up");
  });

  it("fails closed on a partial product mail configuration", async () => {
    addRun("r1");
    vi.stubEnv("RESEND_API_KEY", "test");
    vi.stubEnv("RESEND_PRODUCT_TOPIC_ID", "");
    expect(await sendFirstLookEmail("r1")).toBe("skipped");
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it.each([
    [422, "gave_up"],
    [429, "retry"],
    [503, "retry"],
  ])("handles provider status %i without logging the response", async (status, outcome) => {
    addRun("r1");
    vi.stubEnv("RESEND_API_KEY", "test");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://example.test");
    vi.stubEnv("TRACEROOT_UPDATES_EMAIL_FROM", "updates@example.test");
    vi.stubEnv("TRACEROOT_UPDATES_EMAIL_REPLY_TO", "reply@example.test");
    vi.stubEnv("RESEND_PRODUCT_TOPIC_ID", "topic");
    mockProductSend.mockRejectedValueOnce(
      Object.assign(new Error("private@example.test"), { status }),
    );
    expect(await sendFirstLookEmail("r1")).toBe(outcome);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("code=" + status));
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain("private@");
  });

  it("logs the claim and the send, and never an address", async () => {
    addRun("r1");
    await sendFirstLookEmail("r1");
    const lines = vi.mocked(console.log).mock.calls.map((c) => c.join(" "));
    expect(lines).toEqual(["[First look] run=r1 email claimed", "[First look] run=r1 email sent"]);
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
    expect(lines).toContain("[First look] run=r1 send failed (code=550)");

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
    expect(await sendFirstLookEmail("r1")).toBe("retry");
    expect(mark("r1")).toBe("pending");
    expect(await sendFirstLookEmail("r1")).toBe("sent");
    expect(mockSendEmail.mock.calls.map(([mail]) => mail.to)).toEqual([
      ["Owner@Example.com"],
      ["two@example.com"],
      ["two@example.com"],
    ]);
  });

  it("sends nothing to a user who unsubscribed from product email, as the follow-ups do", async () => {
    addRun("r1");
    users.splice(0, users.length, owner({ onboarding: { unsubscribedAt: new Date() } }));
    expect(await sendFirstLookEmail("r1")).toBe("skipped");
    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(mockProductSend).not.toHaveBeenCalled();
    expect(mark("r1")).toBe("skipped");
    const lines = vi.mocked(console.log).mock.calls.map((c) => c.join(" "));
    expect(lines).toContain("[First look] run=r1 email skipped");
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
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://example.test");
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
      /^<mailto:reply@example\.test\?subject=unsubscribe>, <https:\/\/example\.test\/api\/email\/unsubscribe\?t=/,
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
    expect(logged).toContain("[First look] run=r1 send failed (code=550)");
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
