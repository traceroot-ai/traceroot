import { beforeEach, describe, expect, it, vi } from "vitest";

const { tx, root, send, resolvePublic } = vi.hoisted(() => ({
  tx: {
    workspaceMember: { findUnique: vi.fn() },
    project: { findUnique: vi.fn() },
    detectorAlertConfig: {
      upsert: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    $queryRaw: vi.fn(),
  },
  root: { auditLog: { create: vi.fn() } },
  send: vi.fn(),
  resolvePublic: vi.fn(),
}));
vi.mock("@traceroot/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core")>()),
  prisma: {
    $transaction: async (fn: (t: unknown) => unknown) => fn(tx),
    auditLog: root.auditLog,
  },
}));
vi.mock("@traceroot/core/signal-webhook", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@traceroot/core/signal-webhook")>()),
  sendSignalWebhook: send,
  resolvePublicAddresses: resolvePublic,
}));

import { decryptKey } from "@traceroot/core";
import {
  clearSignalWebhook,
  getSignalWebhook,
  saveSignalWebhook,
  testSignalWebhook,
} from "./signal-webhook";

const KEY = "ab".repeat(32);
const URL_OK = "https://hooks.example.com/in?token=URL-TOKEN";
const provenance = { transport: "ui" as const };
const base = { actorUserId: "u1", projectId: "p1", workspaceId: "w1", provenance };

function project(alertConfig: Record<string, unknown> | null) {
  tx.project.findUnique.mockResolvedValue({ workspaceId: "w1", deleteTime: null, alertConfig });
  // The row as a transaction that has locked the project reads it.
  tx.detectorAlertConfig.findUnique.mockResolvedValue(alertConfig);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("ENCRYPTION_KEY", KEY);
  tx.workspaceMember.findUnique.mockResolvedValue({ role: "ADMIN" });
  resolvePublic.mockResolvedValue({
    ok: true,
    addresses: [{ address: "93.184.216.34", family: 4 }],
  });
  // The database row, as the writes leave it.
  let row: Record<string, unknown> = {};
  tx.detectorAlertConfig.upsert.mockImplementation(async ({ create, update }) => {
    row = { ...row, ...(Object.keys(row).length ? update : create) };
    return row;
  });
  tx.detectorAlertConfig.updateMany.mockImplementation(async ({ where, data }) => {
    if (where.webhookSecretEncrypted === null && row.webhookSecretEncrypted) return { count: 0 };
    row = { ...row, ...data };
    return { count: 1 };
  });
  tx.detectorAlertConfig.findUniqueOrThrow.mockImplementation(async () => row);
  project(null);
});

describe("access", () => {
  it.each([
    ["get", () => getSignalWebhook(base)],
    ["save", () => saveSignalWebhook({ ...base, enabled: true, url: URL_OK })],
    ["clear", () => clearSignalWebhook(base)],
    ["test", () => testSignalWebhook(base)],
  ])("%s needs ADMIN", async (_n, run) => {
    tx.workspaceMember.findUnique.mockResolvedValue({ role: "MEMBER" });
    const r = await run();
    expect(r).toMatchObject({ ok: false, status: 403 });
    expect(tx.detectorAlertConfig.upsert).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("answers a non-member like a missing project", async () => {
    tx.workspaceMember.findUnique.mockResolvedValue(null);
    expect(await getSignalWebhook(base)).toMatchObject({ ok: false, status: 404 });
  });
});

describe("getSignalWebhook", () => {
  it("returns the config without the secret", async () => {
    project({
      webhookEnabled: true,
      webhookUrl: URL_OK,
      webhookSecretEncrypted: "cipher",
      webhookSecretLast4: "beef",
    });
    const r = await getSignalWebhook(base);
    expect(r).toEqual({
      ok: true,
      data: { enabled: true, url: URL_OK, secret_last4: "beef" },
    });
    expect(JSON.stringify(r)).not.toContain("cipher");
  });

  it("returns an empty config for a project that never set one up", async () => {
    expect(await getSignalWebhook(base)).toEqual({
      ok: true,
      data: { enabled: false, url: null, secret_last4: null },
    });
  });
});

describe("saveSignalWebhook", () => {
  it("creates the secret on first save, encrypted, and returns it once", async () => {
    const r = await saveSignalWebhook({ ...base, enabled: true, url: URL_OK });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data.secret).toMatch(/^trwhsec_[0-9a-f]{64}$/);
    expect(r.data.config).toEqual({
      enabled: true,
      url: URL_OK,
      secret_last4: r.data.secret!.slice(-4),
    });
    const stored = tx.detectorAlertConfig.updateMany.mock.calls[0][0].data;
    expect(stored.webhookSecretEncrypted).not.toContain(r.data.secret);
    expect(decryptKey(stored.webhookSecretEncrypted)).toBe(r.data.secret);
    expect(stored.webhookSecretLast4).toBe(r.data.secret!.slice(-4));
    expect(JSON.stringify(r.data.config)).not.toContain(r.data.secret!);
  });

  it("keeps the existing secret on a later save and does not return one", async () => {
    project({
      webhookEnabled: true,
      webhookUrl: URL_OK,
      webhookSecretEncrypted: "cipher",
      webhookSecretLast4: "beef",
    });
    const r = await saveSignalWebhook({
      ...base,
      enabled: false,
      url: "https://other.example.com/in",
    });
    expect(r.ok && r.data.secret).toBeUndefined();
    const update = tx.detectorAlertConfig.upsert.mock.calls[0][0].update;
    expect(update).toMatchObject({
      webhookEnabled: false,
      webhookUrl: "https://other.example.com/in",
    });
    expect(update).not.toHaveProperty("webhookSecretEncrypted");
  });

  it("when two admins save at once, only the one whose write wins returns a secret", async () => {
    // The other admin's secret landed between our read and our write.
    tx.detectorAlertConfig.updateMany.mockResolvedValueOnce({ count: 0 });
    tx.detectorAlertConfig.findUniqueOrThrow.mockResolvedValueOnce({
      webhookEnabled: true,
      webhookUrl: URL_OK,
      webhookSecretEncrypted: "theirs",
      webhookSecretLast4: "9999",
    });
    const r = await saveSignalWebhook({ ...base, enabled: true, url: URL_OK });
    expect(r).toEqual({
      ok: true,
      data: { config: { enabled: true, url: URL_OK, secret_last4: "9999" } },
    });
    expect(tx.detectorAlertConfig.updateMany.mock.calls[0][0].where).toEqual({
      projectId: "p1",
      webhookSecretEncrypted: null,
    });
  });

  it("answers a race on the first insert with a retryable 409", async () => {
    tx.detectorAlertConfig.upsert.mockRejectedValueOnce(
      Object.assign(new Error("x"), { code: "P2002" }),
    );
    expect(await saveSignalWebhook({ ...base, enabled: true, url: URL_OK })).toMatchObject({
      ok: false,
      status: 409,
    });
  });

  it("can switch off without sending a url", async () => {
    project({
      webhookEnabled: true,
      webhookUrl: URL_OK,
      webhookSecretEncrypted: "cipher",
      webhookSecretLast4: "beef",
    });
    const r = await saveSignalWebhook({ ...base, enabled: false });
    expect(r.ok).toBe(true);
    expect(resolvePublic).not.toHaveBeenCalled();
  });

  it("switches off even when the saved url's host name no longer resolves", async () => {
    resolvePublic.mockResolvedValue({ ok: false, reason: "dns-failure" });
    project({
      webhookEnabled: true,
      webhookUrl: URL_OK,
      webhookSecretEncrypted: "cipher",
      webhookSecretLast4: "beef",
    });
    // With the unchanged url in the body, and without it.
    expect(await saveSignalWebhook({ ...base, enabled: false, url: URL_OK })).toMatchObject({
      ok: true,
    });
    expect(await saveSignalWebhook({ ...base, enabled: false })).toMatchObject({ ok: true });
    expect(resolvePublic).not.toHaveBeenCalled();
    expect(tx.detectorAlertConfig.upsert).toHaveBeenCalledTimes(2);
    // Both writes persist the switch as off and keep the saved url as it was.
    for (const call of tx.detectorAlertConfig.upsert.mock.calls) {
      expect(call[0].update).toEqual({ webhookEnabled: false, webhookUrl: URL_OK });
    }
  });

  it("still checks a changed url when its host name does not resolve", async () => {
    resolvePublic.mockResolvedValue({ ok: false, reason: "dns-failure" });
    project({
      webhookEnabled: true,
      webhookUrl: URL_OK,
      webhookSecretEncrypted: "cipher",
      webhookSecretLast4: "beef",
    });
    const r = await saveSignalWebhook({
      ...base,
      enabled: true,
      url: "https://other.example.com/in",
    });
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect(tx.detectorAlertConfig.upsert).not.toHaveBeenCalled();
  });

  it("refuses to enable without a url", async () => {
    expect(await saveSignalWebhook({ ...base, enabled: true })).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it.each([
    "http://hooks.example.com/in",
    "https://127.0.0.1/in",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.5/in",
    "https://user:pw@hooks.example.com/in",
    "not a url",
  ])("rejects %s without storing anything", async (url) => {
    const r = await saveSignalWebhook({ ...base, enabled: true, url });
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect(tx.detectorAlertConfig.upsert).not.toHaveBeenCalled();
  });

  it("rejects a hostname that resolves to a private address", async () => {
    resolvePublic.mockResolvedValue({ ok: false, reason: "blocked-address" });
    const r = await saveSignalWebhook({ ...base, enabled: true, url: URL_OK });
    expect(r).toMatchObject({ ok: false, status: 400 });
    expect(tx.detectorAlertConfig.upsert).not.toHaveBeenCalled();
  });

  it("does not wait longer than a send would for a resolver that never answers", async () => {
    vi.useFakeTimers();
    try {
      resolvePublic.mockReturnValue(new Promise(() => undefined));
      const pending = saveSignalWebhook({ ...base, enabled: true, url: URL_OK });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toMatchObject({ ok: false, status: 400 });
      expect(tx.detectorAlertConfig.upsert).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never puts the url or a secret in an error", async () => {
    const r = await saveSignalWebhook({
      ...base,
      enabled: true,
      url: "https://127.0.0.1/in?token=URL-TOKEN",
    });
    expect(JSON.stringify(r)).not.toContain("URL-TOKEN");
  });

  it("audits what changed without the url or the secret", async () => {
    await saveSignalWebhook({ ...base, enabled: true, url: URL_OK });
    const entry = root.auditLog.create.mock.calls[0][0].data;
    expect(entry.operation).toBe("update_signal_webhook");
    const text = JSON.stringify(entry);
    expect(text).not.toContain("URL-TOKEN");
    expect(text).not.toContain("trwhsec_");
    expect(entry.summary.changed).toEqual(
      expect.arrayContaining(["webhook_enabled", "webhook_url", "webhook_secret"]),
    );
  });

  it("fails clearly when the server has no encryption key", async () => {
    vi.stubEnv("ENCRYPTION_KEY", "");
    const r = await saveSignalWebhook({ ...base, enabled: true, url: URL_OK });
    expect(r).toMatchObject({ ok: false, status: 503 });
    expect(tx.detectorAlertConfig.upsert).not.toHaveBeenCalled();
  });
});

const CONFIGURED = {
  webhookEnabled: false,
  webhookUrl: URL_OK,
  webhookSecretEncrypted: "cipher",
  webhookSecretLast4: "beef",
};
const REMOVED = {
  webhookEnabled: false,
  webhookUrl: null,
  webhookSecretEncrypted: null,
  webhookSecretLast4: null,
};

describe("enabling and removing at the same time", () => {
  it("answers a save that started before a removal with 409 and writes nothing", async () => {
    // Admin A starts enabling the existing webhook and reads it as configured ...
    project(CONFIGURED);
    // ... admin B removes it, and by the time A's write takes the lock the row is cleared.
    tx.detectorAlertConfig.findUnique.mockResolvedValue(REMOVED);
    const r = await saveSignalWebhook({ ...base, enabled: true });
    expect(r).toMatchObject({ ok: false, status: 409 });
    // Never the broken state: enabled with a URL and no signing secret.
    expect(tx.detectorAlertConfig.upsert).not.toHaveBeenCalled();
    expect(tx.detectorAlertConfig.updateMany).not.toHaveBeenCalled();
  });

  it("answers a save that started before another admin changed the url with 409", async () => {
    project(CONFIGURED);
    tx.detectorAlertConfig.findUnique.mockResolvedValue({
      ...CONFIGURED,
      webhookUrl: "https://changed.example.com/in",
    });
    expect(await saveSignalWebhook({ ...base, enabled: true })).toMatchObject({
      ok: false,
      status: 409,
    });
    expect(tx.detectorAlertConfig.upsert).not.toHaveBeenCalled();
  });

  it("takes the project lock before it reads or writes the config", async () => {
    project(CONFIGURED);
    await saveSignalWebhook({ ...base, enabled: true });
    const order = (m: { mock: { invocationCallOrder: number[] } }) => m.mock.invocationCallOrder[0];
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(String(tx.$queryRaw.mock.calls[0][0])).toContain("FOR NO KEY UPDATE");
    expect(order(tx.$queryRaw)).toBeLessThan(order(tx.detectorAlertConfig.findUnique));
    expect(order(tx.$queryRaw)).toBeLessThan(order(tx.detectorAlertConfig.upsert));
  });

  it("makes a removal wait for the same lock", async () => {
    project(CONFIGURED);
    await clearSignalWebhook(base);
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.detectorAlertConfig.updateMany.mock.invocationCallOrder[0],
    );
  });

  it("decides on the secret from the locked row, so a fresh secret is made when none is stored", async () => {
    // Snapshot says configured, the locked row (same url) has lost its secret: still not enabled without one.
    project(CONFIGURED);
    tx.detectorAlertConfig.findUnique.mockResolvedValue({
      ...CONFIGURED,
      webhookSecretEncrypted: null,
    });
    expect(await saveSignalWebhook({ ...base, enabled: true })).toMatchObject({
      ok: false,
      status: 409,
    });
  });
});

describe("clearSignalWebhook", () => {
  it("removes url, secret and the switch", async () => {
    project({
      webhookEnabled: true,
      webhookUrl: URL_OK,
      webhookSecretEncrypted: "cipher",
      webhookSecretLast4: "beef",
    });
    const r = await clearSignalWebhook(base);
    expect(r.ok).toBe(true);
    expect(tx.detectorAlertConfig.updateMany).toHaveBeenCalledWith({
      where: { projectId: "p1" },
      data: {
        webhookEnabled: false,
        webhookUrl: null,
        webhookSecretEncrypted: null,
        webhookSecretLast4: null,
      },
    });
  });
});

describe("testSignalWebhook", () => {
  const secret = "trwhsec_" + "5".repeat(64);
  async function configured() {
    const { encryptKey } = await import("@traceroot/core");
    project({
      webhookEnabled: false,
      webhookUrl: URL_OK,
      webhookSecretEncrypted: encryptKey(secret),
      webhookSecretLast4: "5555",
    });
  }

  it("sends a test event to the saved url, even when the switch is off", async () => {
    await configured();
    send.mockResolvedValue({ ok: true, status: 200, durationMs: 12 });
    const r = await testSignalWebhook(base);
    expect(r).toEqual({ ok: true, data: { ok: true, status: 200, duration_ms: 12 } });
    const arg = send.mock.calls[0][0];
    expect(arg.url).toBe(URL_OK);
    expect(arg.secret).toBe(secret);
    expect(JSON.parse(arg.body)).toMatchObject({ type: "signals.test", project_id: "p1" });
  });

  it("shows the status or the classified reason, never raw errors", async () => {
    await configured();
    send.mockResolvedValue({ ok: false, status: 500, reason: "http-error", durationMs: 7 });
    expect(await testSignalWebhook(base)).toEqual({
      ok: true,
      data: { ok: false, status: 500, reason: "http-error", duration_ms: 7 },
    });
    send.mockResolvedValue({ ok: false, reason: "blocked-address", durationMs: 1 });
    const r = await testSignalWebhook(base);
    expect(r).toMatchObject({ ok: true, data: { ok: false, reason: "blocked-address" } });
  });

  it("says the stored secret cannot be read, not that encryption is missing", async () => {
    project({
      webhookEnabled: true,
      webhookUrl: URL_OK,
      webhookSecretEncrypted: "not-a-valid-ciphertext",
      webhookSecretLast4: "5555",
    });
    const r = await testSignalWebhook(base);
    expect(r).toMatchObject({ ok: false, status: 503 });
    expect(JSON.stringify(r)).toContain("cannot be read");
    expect(JSON.stringify(r)).not.toContain("not configured");
    expect(send).not.toHaveBeenCalled();
  });

  it("does nothing when no webhook is set up", async () => {
    expect(await testSignalWebhook(base)).toMatchObject({ ok: false, status: 400 });
    expect(send).not.toHaveBeenCalled();
  });
});
