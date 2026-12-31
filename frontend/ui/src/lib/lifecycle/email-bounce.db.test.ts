import { randomUUID } from "node:crypto";
import { expect, it, onTestFinished, vi } from "vitest";
import { secret, signedRequest } from "@/app/api/email/resend/signed-request.fixture";

vi.mock("@/env", () => ({ env: process.env }));
vi.mock("@/env.client", () => ({
  clientEnv: { NEXT_PUBLIC_FOUNDERS_CAL_URL: "https://cal.example.test" },
}));

const url = process.env.TEST_DATABASE_URL;

// CI shares Postgres with other test files. Restrict both jobs to a future signup window.
it.skipIf(!url)(
  "a signed hard bounce stops only that address through D3, D7 and newsletter enrollment",
  async () => {
    const start = new Date("2081-10-10T00:00:00Z");
    const day = (n: number) => new Date(+start + n * 86_400_000);
    const fixture = randomUUID();
    const providerId = randomUUID();
    const users = [1, 2, 3].map((n) => ({
      id: randomUUID(),
      email: fixture + "+" + n + "@example.test",
      name: "Test",
      createdAt: start,
    }));
    const [blocked, control, optedOut] = users;
    const env = {
      DATABASE_URL: url,
      TRACEROOT_MAIL_ENV: "production",
      TRACEROOT_CLOUD_ENV: "production",
      RESEND_WEBHOOK_SECRET: secret,
      RESEND_API_KEY: "re_local_only",
      RESEND_PRODUCT_TOPIC_ID: "updates",
      RESEND_NEWSLETTER_SEGMENT_ID: "news",
      TRACEROOT_UPDATES_EMAIL_FROM: "sender@example.test",
      TRACEROOT_UPDATES_EMAIL_REPLY_TO: "reply@example.test",
      NEXT_PUBLIC_APP_URL: "https://app.example.test",
      NEXT_PUBLIC_LOGO_URL: "",
      LIFECYCLE_START_AT: start.toISOString(),
      LIFECYCLE_EMAILS_ENABLED: "true",
      LIFECYCLE_EMAILS_DRY_RUN: "false",
      TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET: "test-only-012345678901234567890123",
      NEWSLETTER_START_AT: start.toISOString(),
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const recipients: string[] = [];
    const members = new Set([blocked.email]);
    const calls: string[] = [];
    const provider: typeof fetch = async (input, init) => {
      const path = decodeURIComponent(new URL(String(input)).pathname);
      calls.push(init?.method + " " + path);
      if (init?.method === "POST" && path === "/emails") {
        const { to } = JSON.parse(String(init.body));
        recipients.push(...to);
        return Response.json({ id: to[0] === blocked.email ? providerId : randomUUID() });
      }
      if (init?.method === "DELETE" && path === "/contacts/" + blocked.email + "/segments/news") {
        if (!members.delete(blocked.email)) return new Response(null, { status: 404 });
        return Response.json({ deleted: true });
      }
      if (init?.method === "GET" && path === "/contacts/" + control.email)
        return Response.json({ unsubscribed: false });
      if (init?.method === "GET" && path === "/contacts/" + control.email + "/topics")
        return Response.json({ data: [{ id: "updates", subscription: "opt_in" }] });
      if (init?.method === "POST" && path === "/contacts/" + control.email + "/segments/news") {
        members.add(control.email);
        return Response.json({ id: "news" });
      }
      throw new Error("unexpected provider call " + path);
    };
    vi.stubGlobal("fetch", provider);
    const { prisma } = await import("@traceroot/core");
    const ids = users.map((u) => u.id);
    onTestFinished(async () => {
      try {
        await prisma.user.deleteMany({ where: { id: { in: ids } } });
        await prisma.productEmailBounce.deleteMany({ where: { providerId } });
        await prisma.$disconnect();
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });
    const { POST } = await import("@/app/api/email/resend/route");
    const { runFollowUps } = await import("./follow-up-job");
    const { sendOnce, hasHardBounce, runNewsletterAudience } =
      await import("@traceroot/core/email");
    const { sendScheduledWelcome } = await import("@/lib/email/welcome/welcome-schedule");
    await prisma.user.createMany({ data: users });
    await prisma.userOnboarding.createMany({
      data: users.map((u) => ({
        userId: u.id,
        welcomeDueAt: start,
        unsubscribedAt: u === optedOut ? start : null,
      })),
    });
    const preferences = () =>
      prisma.userOnboarding.findMany({
        where: { userId: { in: ids } },
        orderBy: { userId: "asc" },
        select: {
          userId: true,
          unsubscribedAt: true,
          followUpsPausedAt: true,
          emailPreferenceAt: true,
          emailPreferenceVersion: true,
        },
      });
    const before = await preferences();
    const bounce = (to: string, id = providerId) =>
      POST(
        signedRequest({
          type: "email.bounced",
          data: { email_id: id, to: [to], bounce: { type: "Permanent" } },
        }),
      );
    const sendWelcome = (user: typeof blocked) =>
      sendOnce(
        prisma,
        { kind: "product", campaign: "welcome", userId: user.id },
        () => ({ kind: "product", to: user.email, text: "Welcome", subject: "Welcome" }),
        {
          fetchImpl: async (input, init) => {
            if (user === blocked) expect((await bounce(user.email)).status).toBe(503);
            return provider(input, init);
          },
        },
      );
    for (const user of [blocked, control])
      expect(await sendWelcome(user)).toMatchObject({ status: "sent" });
    await prisma.emailSend.updateMany({
      where: { userId: { in: ids }, campaign: "welcome" },
      data: { sentAt: start },
    });
    expect((await bounce(control.email)).status).toBe(204);
    expect((await bounce(blocked.email, randomUUID())).status).toBe(204);
    expect(await hasHardBounce(prisma, blocked.email)).toBe(false);
    const corrected = fixture + "+corrected@example.test";
    await prisma.user.update({ where: { id: blocked.id }, data: { email: corrected } });
    expect((await bounce(corrected)).status).toBe(204);
    expect(await hasHardBounce(prisma, corrected)).toBe(false);
    expect((await bounce(blocked.email.toUpperCase())).status).toBe(204);
    expect(await hasHardBounce(prisma, blocked.email)).toBe(true);
    expect(await hasHardBounce(prisma, corrected)).toBe(false);
    await prisma.user.update({ where: { id: blocked.id }, data: { email: blocked.email } });
    expect((await bounce(blocked.email)).status).toBe(204);
    expect(await prisma.productEmailBounce.count({ where: { providerId } })).toBe(1);
    expect(await hasHardBounce(prisma, blocked.email)).toBe(true);
    expect(await hasHardBounce(prisma, control.email)).toBe(false);
    expect(members.size).toBe(0);
    calls.length = 0;
    recipients.length = 0;
    expect(await sendScheduledWelcome(blocked.id)).toMatchObject({
      status: "skipped",
      reason: "hard-bounce",
    });
    const preview = () =>
      runFollowUps({
        now: day(3),
        environment: {
          LIFECYCLE_START_AT: env.LIFECYCLE_START_AT,
          LIFECYCLE_EMAILS_DRY_RUN: "true",
        },
      });
    vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", undefined);
    expect(await preview()).toMatchObject({
      sent: 0,
      due: { setup_help: 2 },
      hardBounceCheckSkipped: true,
    });
    expect(await runFollowUps({ now: day(3) })).toMatchObject({ considered: 0, sent: 0 });
    vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", env.TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET);
    const checked = await preview();
    expect(checked).toMatchObject({ sent: 0, due: { setup_help: 1 }, notDue: { hard_bounce: 1 } });
    expect(checked.hardBounceCheckSkipped).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(await runFollowUps({ now: day(3) })).toMatchObject({
      sent: 1,
      notDue: { hard_bounce: 1 },
    });
    expect(await runFollowUps({ now: day(7) })).toMatchObject({
      sent: 1,
      notDue: { hard_bounce: 1 },
    });
    expect(recipients).toEqual([control.email, control.email]);
    expect(
      await runNewsletterAudience(prisma, {
        mode: { kind: "scheduled", now: day(14) },
        limit: 1,
        apply: true,
        minIntervalMs: 0,
      }),
    ).toMatchObject({ added: 1, excluded: { hard_bounce: 1, unsubscribed: 1 } });
    expect([...members]).toEqual([control.email]);
    expect(
      calls.some(
        (c) => c.includes(blocked.email) || c.includes(optedOut.email) || c.startsWith("PATCH"),
      ),
    ).toBe(false);
    expect(await preferences()).toEqual(before);
  },
  20000,
);

it.skipIf(!url)(
  "matches a legacy provider ID after an address edit and keeps the original block across rotation",
  async () => {
    const id = randomUUID();
    const providerId = randomUUID();
    const email = id + "+old@example.test";
    const corrected = id + "+new@example.test";
    vi.stubEnv("DATABASE_URL", url);
    vi.stubEnv("TRACEROOT_CLOUD_ENV", "production");
    vi.stubEnv("TRACEROOT_MAIL_ENV", "production");
    vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", "legacy-test");
    vi.stubEnv("RESEND_WEBHOOK_SECRET", secret);
    vi.stubEnv("RESEND_NEWSLETTER_SEGMENT_ID", "news");
    vi.stubEnv("RESEND_PRODUCT_TOPIC_ID", "updates");
    vi.stubEnv("RESEND_API_KEY", "re_local_only");
    const provider = vi.fn(async () => Response.json({ deleted: true }));
    vi.stubGlobal("fetch", provider);
    const { prisma } = await import("@traceroot/core");
    onTestFinished(async () => {
      try {
        await prisma.user.deleteMany({ where: { id } });
        await prisma.productEmailBounce.deleteMany({ where: { providerId } });
        await prisma.$disconnect();
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });
    const { POST } = await import("@/app/api/email/resend/route");
    const { hasHardBounce } = await import("@traceroot/core/email");
    await prisma.user.create({ data: { id, email, name: "Legacy" } });
    await prisma.emailSend.create({
      data: {
        userId: id,
        kind: "product",
        campaign: "welcome",
        providerId,
        sentAt: new Date(),
        recipientHash: null,
      },
    });
    await prisma.user.update({ where: { id }, data: { email: corrected } });
    const post = () =>
      POST(
        signedRequest({
          type: "email.bounced",
          data: { email_id: providerId, to: [email], bounce: { type: "Permanent" } },
        }),
      );
    expect((await post()).status).toBe(204);
    expect(await hasHardBounce(prisma, email)).toBe(true);
    vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", "new-test,legacy-test");
    expect((await post()).status).toBe(204);
    expect(await hasHardBounce(prisma, email)).toBe(true);
    expect(await hasHardBounce(prisma, corrected)).toBe(false);
    expect(await prisma.productEmailBounce.count({ where: { providerId } })).toBe(1);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith(
      "https://api.resend.com/contacts/" + encodeURIComponent(email) + "/segments/news",
      expect.objectContaining({ method: "DELETE" }),
    );
  },
  20000,
);

it.skipIf(!url)(
  "drains failed removals with enrollment off, without retargeting or changing consent",
  async () => {
    const id = randomUUID(),
      email = id + "+bounced@example.test";
    const env = {
      DATABASE_URL: url,
      TRACEROOT_CLOUD_ENV: "production",
      TRACEROOT_MAIL_ENV: "production",
      TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET: randomUUID(),
      RESEND_WEBHOOK_SECRET: secret,
      RESEND_NEWSLETTER_SEGMENT_ID: "news",
      RESEND_PRODUCT_TOPIC_ID: "updates",
      RESEND_API_KEY: randomUUID(),
      NEWSLETTER_SEGMENT_ENABLED: "false",
      NEWSLETTER_START_AT: "",
      NEWSLETTER_SEGMENT_DRY_RUN: "false",
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const transport = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "300" } }))
      .mockImplementation(async () => Response.json({ deleted: true }));
    vi.stubGlobal("fetch", transport);
    const { prisma } = await import("@traceroot/core");
    onTestFinished(async () => {
      try {
        await prisma.productEmailBounce.deleteMany({ where: { providerId: id } });
        await prisma.$disconnect();
      } finally {
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
      }
    });
    const { POST } = await import("@/app/api/email/resend/route");
    const { runNewsletterJob } = await import("../newsletter-job");
    const post = () =>
      POST(
        signedRequest({
          type: "email.bounced",
          data: {
            email_id: id,
            to: [email],
            bounce: { type: "Permanent" },
            tags: {
              category: "transactional",
              template: "verify-email",
              traceroot_env: "production",
            },
          },
        }),
      );
    const row = () => prisma.productEmailBounce.findFirstOrThrow({ where: { providerId: id } });
    const now = Date.now();
    expect((await post()).status).toBe(503);
    await post();
    await runNewsletterJob();
    expect(transport).toHaveBeenCalledTimes(1);
    expect((await row()).nextRemovalAt!.getTime()).toBeGreaterThanOrEqual(now + 300000);
    const due = async () =>
      prisma.productEmailBounce.updateMany({
        where: { providerId: id },
        data: { nextRemovalAt: new Date(0) },
      });
    await due();
    for (const [name, value] of Object.entries({
      NEWSLETTER_SEGMENT_DRY_RUN: "true",
      TRACEROOT_MAIL_ENV: "staging",
      RESEND_NEWSLETTER_SEGMENT_ID: "other",
      RESEND_API_KEY: "",
      NEWSLETTER_REMOVALS_PAUSED: "true",
    })) {
      const before = process.env[name];
      vi.stubEnv(name, value);
      await runNewsletterJob();
      vi.stubEnv(name, before);
    }
    expect(transport).toHaveBeenCalledTimes(1);
    expect((await row()).pendingRemovalEmail).toBe(email);
    await Promise.all([runNewsletterJob(), runNewsletterJob()]);
    await runNewsletterJob();
    expect(transport).toHaveBeenCalledTimes(2);
    for (const [input, init] of transport.mock.calls) {
      expect(init?.method).toBe("DELETE");
      expect(decodeURIComponent(new URL(String(input)).pathname)).toBe(
        "/contacts/" + email + "/segments/news",
      );
    }
    expect(await row()).toMatchObject({
      pendingRemovalEmail: null,
      pendingSegmentId: null,
      nextRemovalAt: null,
    });
  },
);
