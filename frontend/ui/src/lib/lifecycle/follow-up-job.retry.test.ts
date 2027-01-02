import { afterEach, beforeEach, expect, it, vi } from "vitest";

const HOUR = 3_600_000;
const signedUp = new Date("2026-12-01T12:00:00Z");
const user = { id: "u1", email: "sam@example.invalid", name: "Sam", createdAt: signedUp };
type Claim = { userId: string; campaign: string; claimedAt: Date };
type Send = Claim & { id: string; sentAt: Date | null; providerId: string | null };
const sends: Send[] = [];

vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: {
    user: { findUnique: async () => user, findMany: async () => [user] },
    userOnboarding: { findUnique: async () => null },
    workspaceMember: { findMany: async () => [] },
    workspace: { findFirst: async () => null },
    project: { findMany: async () => [], findFirst: async () => null },
    gitHubInstallation: { count: async () => 0 },
    slackIntegration: { count: async () => 0 },
    evaluationRun: { count: async () => 0 },
    productEmailBounce: { findUnique: async () => null },
    emailSend: {
      findMany: async () => [{ campaign: "welcome", sentAt: signedUp }, ...sends],
      create: async ({ data }: { data: Claim }) => {
        const id = "claim";
        sends.push({ ...data, id, sentAt: null, providerId: null });
        return { id };
      },
      deleteMany: async ({ where }: { where: { id: string } }) => {
        const index = sends.findIndex((row) => row.id === where.id && !row.sentAt);
        if (index < 0) return { count: 0 };
        sends.splice(index, 1);
        return { count: 1 };
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: { sentAt: Date; providerId: string };
      }) => {
        const row = sends.find((send) => send.id === where.id && !send.sentAt);
        if (row) Object.assign(row, data);
        return { count: row ? 1 : 0 };
      },
    },
  },
}));
vi.mock("@/lib/server/cloud", () => ({ isCloud: () => true }));
vi.mock("@/env", () => ({ env: { NEXT_PUBLIC_APP_URL: "https://app.example" } }));
vi.mock("@/env.client", () => ({
  clientEnv: { NEXT_PUBLIC_FOUNDERS_CAL_URL: "https://cal.example" },
}));
vi.mock("@/lib/demo-workspace", () => ({
  demoWorkspaceId: () => null,
  userMembershipWhere: (userId: string) => ({ userId }),
}));

beforeEach(() => {
  sends.length = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubGlobal("fetch", () => {
    throw new Error("unexpected network request");
  });
  vi.stubEnv("NEXT_PUBLIC_LOGO_URL", "");
  vi.stubEnv("RESEND_API_KEY", "fixture");
  vi.stubEnv("RESEND_PRODUCT_TOPIC_ID", "updates");
  vi.stubEnv("TRACEROOT_UPDATES_EMAIL_FROM", "sender@example.invalid");
  vi.stubEnv("TRACEROOT_UPDATES_EMAIL_REPLY_TO", "reply@example.invalid");
  vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", "fixture");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// Start each tick with an empty module cache. Only the database and provider
// retain state across workers. Setup help stays due from day three until day six.
async function tick(hours: number, fetchImpl: typeof fetch) {
  vi.setSystemTime(+signedUp + (72 + hours) * HOUR);
  vi.resetModules();
  const { runFollowUps } = await import("./follow-up-job");
  return runFollowUps({
    environment: { LIFECYCLE_EMAILS_ENABLED: "true", LIFECYCLE_START_AT: signedUp.toISOString() },
    fetchImpl,
  });
}

it("records a successful setup email and skips the next tick", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ id: "original" }));
  expect(await tick(0, fetchImpl)).toMatchObject({ sent: 1, due: { setup_help: 1 } });
  expect(await tick(1, fetchImpl)).toMatchObject({
    sent: 0,
    failed: 0,
    notDue: { nothing_due: 1 },
  });
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(sends).toMatchObject([{ campaign: "setup_help", providerId: "original" }]);
});

it("recovers a lost response on a fresh worker and sends nothing after the 24h key expires", async () => {
  const accepted: { key: string | null; body: string; at: number; id: string }[] = [];
  const fetchImpl = vi.fn<typeof fetch>(async (_, init) => {
    const key = new Headers(init?.headers).get("Idempotency-Key");
    const body = String(init?.body);
    const prior = accepted.find(
      (email) => key && email.key === key && Date.now() - email.at < 24 * HOUR,
    );
    if (prior) {
      return prior.body === body
        ? Response.json({ id: prior.id })
        : new Response("Idempotency key reused with different body", { status: 409 });
    }
    const id = "message-" + (accepted.length + 1);
    accepted.push({ key, body, at: Date.now(), id });
    if (accepted.length === 1) throw new Error("response lost after acceptance");
    return Response.json({ id });
  });

  vi.doMock("../../../../packages/core/src/lib/email/header-png.ts", () => ({
    renderHeaderPng: async () => {
      throw new Error("renderer unavailable");
    },
  }));
  try {
    expect(await tick(0, fetchImpl)).toMatchObject({ failed: 1 });
  } finally {
    vi.doUnmock("../../../../packages/core/src/lib/email/header-png.ts");
  }
  const replay = await tick(1, fetchImpl);
  const afterExpiry = await tick(25, fetchImpl);
  expect(accepted).toHaveLength(1);
  expect(accepted[0].key).toBe("setup_help/u1");
  expect(JSON.parse(accepted[0].body).attachments).toMatchObject([
    { filename: "header.png", content: expect.stringMatching(/^iVBORw0KGgo/) },
  ]);
  expect(fetchImpl).toHaveBeenCalledTimes(2);
  expect(replay).toMatchObject({ sent: 1, failed: 0 });
  expect(afterExpiry).toMatchObject({ sent: 0, failed: 0, notDue: { nothing_due: 1 } });
  expect(sends).toMatchObject([
    {
      userId: "u1",
      campaign: "setup_help",
      sentAt: new Date(+signedUp + 73 * HOUR),
      providerId: "message-1",
    },
  ]);
});
