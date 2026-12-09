import { beforeEach, describe, expect, it, vi } from "vitest";

const { findFirst } = vi.hoisted(() => ({ findFirst: vi.fn() }));
vi.mock("@traceroot/core", () => ({ prisma: { project: { findFirst } } }));

import { resolveRecipients } from "../digest-recipients.js";

const project = (over: {
  alertConfig?: Record<string, unknown> | null;
  slack?: { channelId: string | null; botToken: string } | null;
}) => ({
  name: "Shop",
  rcaModel: null,
  rcaProvider: null,
  rcaSource: null,
  alertConfig: over.alertConfig ?? null,
  workspace: {
    id: "ws",
    billingPlan: "free",
    rcaBlocked: false,
    slackIntegration: over.slack ?? null,
  },
});

const hook = {
  webhookEnabled: true,
  webhookUrl: "https://hooks.example.com/in",
  webhookSecretEncrypted: "enc-secret",
};

beforeEach(() => vi.clearAllMocks());

describe("resolveRecipients webhook", () => {
  it("returns a webhook-only project (no email, no Slack) as having a channel", async () => {
    findFirst.mockResolvedValue(
      project({ alertConfig: { emailAddresses: [], slackChannelId: null, ...hook } }),
    );
    const r = await resolveRecipients("p1");
    expect(r).not.toBeNull();
    expect(r?.webhook).toEqual({ url: hook.webhookUrl, encryptedSecret: "enc-secret" });
    expect(r?.slackChannelId).toBeNull();
    expect(r?.emailAddresses).toEqual([]);
  });

  it("still has nowhere to send when the webhook is switched off", async () => {
    findFirst.mockResolvedValue(
      project({
        alertConfig: { emailAddresses: [], slackChannelId: null, ...hook, webhookEnabled: false },
      }),
    );
    expect(await resolveRecipients("p1")).toBeNull();
  });

  it.each([
    ["no url", { webhookUrl: null }],
    ["no secret", { webhookSecretEncrypted: null }],
  ])("ignores an enabled webhook with %s", async (_n, over) => {
    findFirst.mockResolvedValue(
      project({ alertConfig: { emailAddresses: [], slackChannelId: null, ...hook, ...over } }),
    );
    expect(await resolveRecipients("p1")).toBeNull();
  });

  it("keeps the project's automatic recipient next to the webhook", async () => {
    findFirst.mockResolvedValue(
      project({
        alertConfig: {
          emailAddresses: [],
          slackChannelId: null,
          autoRecipientMemberId: "m1",
          autoRecipientEmail: "creator@example.test",
          ...hook,
        },
      }),
    );
    const r = await resolveRecipients("p1");
    expect(r?.emailAddresses).toEqual(["creator@example.test"]);
    expect(r?.webhook).toEqual({ url: hook.webhookUrl, encryptedSecret: "enc-secret" });
  });

  it("asks for the automatic recipient fields and the webhook fields together", async () => {
    findFirst.mockResolvedValue(null);
    await resolveRecipients("p1");
    expect(findFirst.mock.calls[0][0].select.alertConfig.select).toMatchObject({
      autoRecipientMemberId: true,
      autoRecipientEmail: true,
      webhookEnabled: true,
      webhookUrl: true,
      webhookSecretEncrypted: true,
    });
  });

  it("keeps email and Slack as they were, with no webhook", async () => {
    findFirst.mockResolvedValue(
      project({
        alertConfig: { emailAddresses: ["a@example.com"], slackChannelId: null },
        slack: { channelId: "C1", botToken: "enc" },
      }),
    );
    const r = await resolveRecipients("p1");
    expect(r).toMatchObject({
      slackChannelId: "C1",
      emailAddresses: ["a@example.com"],
      webhook: null,
    });
  });

  it("returns null for a project that is gone", async () => {
    findFirst.mockResolvedValue(null);
    expect(await resolveRecipients("p1")).toBeNull();
  });
});
