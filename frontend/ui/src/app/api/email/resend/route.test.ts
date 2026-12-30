import { addressHashes } from "@traceroot/core/email";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { signedRequest, secret } from "./signed-request.fixture";

const db = vi.hoisted(() => ({
  emailSend: { findMany: vi.fn() },
  productEmailBounce: {
    findUnique: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
}));
vi.mock("@traceroot/core", () => ({ prisma: db }));

const provider = vi.fn<typeof fetch>();
const address = "sam+1@example.test";
const keyring = { ...process.env, TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET: "product-key" };
const send = {
  sentAt: new Date(),
  recipientHash: addressHashes(address, keyring)[0],
};
const permanent = {
  type: "email.bounced",
  data: { email_id: randomUUID(), to: [address.toUpperCase()], bounce: { type: "Permanent" } },
};
const post = (change: Record<string, unknown> = {}) =>
  POST(signedRequest({ ...permanent, data: { ...permanent.data, ...change } }));
const saved = db.productEmailBounce.createMany;

beforeEach(() => {
  vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", keyring.TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET);
  vi.stubEnv("TRACEROOT_CLOUD_ENV", "production");
  vi.stubEnv("TRACEROOT_MAIL_ENV", undefined);
  vi.stubEnv("RESEND_WEBHOOK_SECRET", secret);
  vi.stubEnv("RESEND_PRODUCT_TOPIC_ID", "updates");
  vi.stubEnv("RESEND_API_KEY", "re_local_only");
  vi.stubEnv("RESEND_NEWSLETTER_SEGMENT_ID", "newsletter");
  vi.stubGlobal("fetch", provider);
  db.emailSend.findMany.mockResolvedValue([send]);
  saved.mockResolvedValue({ count: 1 });
  db.productEmailBounce.update.mockResolvedValue({ removalAttempt: 1 });
  provider.mockImplementation(async () => Response.json({ deleted: true }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("Resend delivery events", () => {
  it("requires a configured cloud endpoint", async () => {
    vi.stubEnv("TRACEROOT_MAIL_ENV", "staging");
    expect((await post()).status).toBe(404);
    vi.stubEnv("TRACEROOT_CLOUD_ENV", undefined);
    expect((await post()).status).toBe(404);
    vi.stubEnv("TRACEROOT_CLOUD_ENV", "staging");
    vi.stubEnv("RESEND_WEBHOOK_SECRET", " ");
    expect((await post()).status).toBe(404);
    expect(saved).not.toHaveBeenCalled();
  });

  it("rejects unsigned, altered, expired and oversized requests before querying the ledger", async () => {
    const request = signedRequest(permanent);
    const withBody = (body: string) =>
      new Request(request.url, { method: "POST", headers: request.headers, body });
    expect((await POST(new Request(request.url, { method: "POST" }))).status).toBe(400);
    expect((await POST(withBody(JSON.stringify(permanent)))).status).toBe(400);
    expect((await POST(signedRequest(permanent, new Date(Date.now() - 3600000)))).status).toBe(400);
    expect((await POST(withBody("x".repeat(256 * 1024 + 1)))).status).toBe(413);
    expect(db.emailSend.findMany).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it("ignores other events and non-permanent bounces and rejects ambiguous recipients", async () => {
    expect((await POST(signedRequest({ ...permanent, type: "email.delivered" }))).status).toBe(204);
    for (const type of ["Temporary", "Transient", "Undetermined"]) {
      expect((await post({ bounce: { type } })).status).toBe(204);
    }
    expect((await post({ to: [address, "someone@example.test"] })).status).toBe(400);
    expect((await post({ email_id: null })).status).toBe(400);
    expect(db.emailSend.findMany).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it("only accepts the exact local send and recipient, retrying if still in flight", async () => {
    db.emailSend.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([send, send])
      .mockResolvedValueOnce([{ ...send, sentAt: null }]);
    expect((await post()).status).toBe(204);
    expect((await post()).status).toBe(204);
    expect((await post()).status).toBe(503);
    expect(db.emailSend.findMany).toHaveBeenLastCalledWith({
      where: {
        kind: "product",
        OR: [
          { providerId: permanent.data.email_id, sentAt: { not: null } },
          { sentAt: null, user: { email: { equals: address, mode: "insensitive" } } },
        ],
      },
      select: { sentAt: true, recipientHash: true },
      orderBy: { sentAt: { sort: "desc", nulls: "last" } },
      take: 2,
    });
    expect((await post({ to: ["sam+2@example.test"] })).status).toBe(204);
    expect(saved).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it("persists before removing only the newsletter membership, retrying failed deletes", async () => {
    provider
      .mockImplementationOnce(async () => Response.json({}, { status: 429 }))
      .mockImplementationOnce(async () => new Response(null, { status: 404 }));
    expect((await post()).status).toBe(503);
    expect(saved.mock.invocationCallOrder[0]).toBeLessThan(provider.mock.invocationCallOrder[0]);
    const where = { addressHash: saved.mock.calls[0][0].data[0].addressHash };
    expect(db.productEmailBounce.update).toHaveBeenLastCalledWith({
      where,
      data: { pendingRemovalEmail: address, removalAttempt: { increment: 1 } },
      select: { removalAttempt: true },
    });
    expect(db.productEmailBounce.updateMany).not.toHaveBeenCalled();
    saved.mockResolvedValue({ count: 0 });
    db.productEmailBounce.update.mockResolvedValueOnce({ removalAttempt: 2 });
    expect((await post()).status).toBe(204);
    expect(db.productEmailBounce.updateMany).toHaveBeenLastCalledWith({
      where: { ...where, removalAttempt: 2 },
      data: { pendingRemovalEmail: null },
    });
    expect(saved).toHaveBeenCalledWith({
      data: [
        {
          addressHash: expect.stringMatching(/^[a-f0-9]{64}$/),
          providerId: permanent.data.email_id,
        },
      ],
      skipDuplicates: true,
    });
    expect(provider).toHaveBeenCalledTimes(2);
    for (const [url, init] of provider.mock.calls) {
      expect(new URL(String(url)).pathname).toBe(
        "/contacts/sam%2B1%40example.test/segments/newsletter",
      );
      expect(init?.method).toBe("DELETE");
    }
  });

  it("uses the signed recipient only for one completed legacy send without a snapshot", async () => {
    const legacy = { sentAt: send.sentAt, recipientHash: null };
    db.emailSend.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([legacy, legacy])
      .mockResolvedValueOnce([legacy]);
    expect((await post()).status).toBe(204);
    expect((await post()).status).toBe(204);
    expect(saved).not.toHaveBeenCalled();
    expect((await post()).status).toBe(204);
    expect(saved).toHaveBeenCalledExactlyOnceWith({
      data: [{ addressHash: send.recipientHash, providerId: permanent.data.email_id }],
      skipDuplicates: true,
    });
  });

  it("matches a snapshot and retries the original removal during key rotation", async () => {
    vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", "new-key,product-key");
    expect(addressHashes(address)[0]).not.toBe(send.recipientHash);
    db.productEmailBounce.findUnique.mockResolvedValue({ addressHash: send.recipientHash });
    expect((await post()).status).toBe(204);
    expect(saved).toHaveBeenCalledWith({
      data: [{ addressHash: send.recipientHash, providerId: permanent.data.email_id }],
      skipDuplicates: true,
    });
    expect(db.productEmailBounce.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { addressHash: send.recipientHash } }),
    );
  });

  it("does not acknowledge a permanent bounce without the product signing key", async () => {
    vi.stubEnv("TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET", "");
    expect((await post()).status).toBe(503);
    expect(saved).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  });

  it("requests replay on local failure without touching the provider", async () => {
    saved.mockRejectedValueOnce(new Error("temporary DB failure"));
    expect((await post()).status).toBe(503);
    expect(provider).not.toHaveBeenCalled();
  });

  it("scopes verification bounces to their deployment, including when both environments share an account", async () => {
    const tags = { category: "transactional", template: "verify-email", traceroot_env: "staging" };
    expect((await post({ tags })).status).toBe(204);
    expect(saved).not.toHaveBeenCalled();
    vi.stubEnv("TRACEROOT_CLOUD_ENV", "staging");
    expect((await post({ tags })).status).toBe(204);
    expect(db.emailSend.findMany).not.toHaveBeenCalled();
    expect(saved).toHaveBeenCalledOnce();
    expect(provider).not.toHaveBeenCalled();
  });

  it("checks broadcast ownership, retries on failure and ignores other segments or topics", async () => {
    const id = randomUUID();
    const event = { broadcast_id: id };
    const broadcast = { id, segment_id: "newsletter", topic_id: "updates" };
    provider
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ ...broadcast, segment_id: "other" }))
      .mockResolvedValueOnce(Response.json({ ...broadcast, topic_id: "other" }))
      .mockResolvedValueOnce(Response.json(broadcast));
    expect((await post(event)).status).toBe(503);
    expect((await post(event)).status).toBe(204);
    expect((await post(event)).status).toBe(204);
    expect(saved).not.toHaveBeenCalled();
    expect((await post(event)).status).toBe(204);
    expect(saved).toHaveBeenCalledOnce();
    expect(provider).toHaveBeenCalledWith(
      "https://api.resend.com/broadcasts/" + id,
      expect.objectContaining({ method: "GET" }),
    );
    expect(provider).toHaveBeenCalledTimes(5);
    vi.stubEnv("TRACEROOT_CLOUD_ENV", "staging");
    expect((await post(event)).status).toBe(204);
    expect(provider).toHaveBeenCalledTimes(5);
    expect(saved).toHaveBeenCalledOnce();
  });
});
