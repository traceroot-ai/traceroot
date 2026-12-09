import { beforeEach, describe, expect, it, vi } from "vitest";

const { send, decrypt } = vi.hoisted(() => ({ send: vi.fn(), decrypt: vi.fn() }));
vi.mock("@traceroot/core", async (orig) => ({
  ...(await orig<typeof import("@traceroot/core")>()),
  decryptKey: decrypt,
}));
vi.mock("@traceroot/core/signal-webhook", async (orig) => ({
  ...(await orig<typeof import("@traceroot/core/signal-webhook")>()),
  sendSignalWebhook: send,
}));

import { signalDeepLinkPath } from "@traceroot/core/signals";
import type { DigestItem } from "./digest.js";
import { deliverSignalWebhook } from "./webhook.js";

const item = (n: number, over: Partial<DigestItem> = {}): DigestItem => ({
  signalId: `s${n}`,
  title: `Title ${n}`,
  detectorId: "d1",
  detectorName: "Failure",
  kind: "new",
  hitCount: n,
  summary: `Summary ${n}`,
  ...over,
});
// The link the digest's Slack and email use, from the real builder (not a copy of its format).
const appBase = process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
const linkFor = (signalId: string) => `${appBase}${signalDeepLinkPath("p1", signalId)}`;
const webhook = { url: "https://hooks.example.com/in?token=URL-TOKEN", encryptedSecret: "enc" };

let logs: string[];
beforeEach(() => {
  vi.clearAllMocks();
  logs = [];
  decrypt.mockReturnValue("trwhsec_SECRET");
  send.mockResolvedValue({ ok: true, status: 200, durationMs: 5 });
  vi.spyOn(console, "log").mockImplementation((m) => void logs.push(String(m)));
  vi.spyOn(console, "error").mockImplementation((m) => void logs.push(String(m)));
});

describe("deliverSignalWebhook", () => {
  it("sends five signals as one signed request", async () => {
    const ok = await deliverSignalWebhook({
      projectId: "p1",
      webhook,
      items: [1, 2, 3, 4, 5].map((n) => item(n)),
    });
    expect(ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    const arg = send.mock.calls[0][0];
    expect(arg.url).toBe(webhook.url);
    expect(arg.secret).toBe("trwhsec_SECRET");
    const body = JSON.parse(arg.body);
    expect(body.signals).toHaveLength(5);
    expect(body.signals[0]).toEqual({
      title: "Title 1",
      summary: "Summary 1",
      hit_count: 1,
      detector: { name: "Failure" },
      kind: "new",
      url: linkFor("s1"),
    });
  });

  it("logs a failure with its class only, and does not throw", async () => {
    send.mockResolvedValue({ ok: false, status: 500, reason: "http-error", durationMs: 9 });
    const ok = await deliverSignalWebhook({ projectId: "p1", webhook, items: [item(1)] });
    expect(ok).toBe(false);
    const line = logs.find((l) => l.includes("webhook failed"));
    expect(line).toContain("project=p1");
    expect(line).toContain("reason=http-error");
    expect(line).toContain("status=500");
    for (const l of logs) {
      expect(l).not.toContain("URL-TOKEN");
      expect(l).not.toContain("hooks.example.com");
      expect(l).not.toContain("trwhsec_SECRET");
    }
  });

  it("survives the sender throwing", async () => {
    send.mockRejectedValue(new Error("boom https://hooks.example.com/in?token=URL-TOKEN"));
    await expect(
      deliverSignalWebhook({ projectId: "p1", webhook, items: [item(1)] }),
    ).resolves.toBe(false);
    for (const l of logs) expect(l).not.toContain("URL-TOKEN");
  });

  it("does not send when the secret cannot be read", async () => {
    decrypt.mockImplementation(() => {
      throw new Error("bad key trwhsec_SECRET");
    });
    const ok = await deliverSignalWebhook({ projectId: "p1", webhook, items: [item(1)] });
    expect(ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("reason=secret-unreadable");
    expect(logs.join("\n")).not.toContain("trwhsec_SECRET");
  });

  it("skips the remaining parts once the delivery budget is spent", async () => {
    vi.useFakeTimers();
    try {
      send.mockImplementation(async () => {
        vi.advanceTimersByTime(8_000); // each part takes 8 s; the budget is 15 s
        return { ok: true, status: 200, durationMs: 8_000 };
      });
      const many = Array.from({ length: 250 }, (_, i) => item(i + 1)); // 5 parts
      const ok = await deliverSignalWebhook({ projectId: "p1", webhook, items: many });
      expect(ok).toBe(false);
      expect(send).toHaveBeenCalledTimes(2);
      // Each part may only use what is left of the 15 s budget.
      expect(send.mock.calls[0][0].timeoutMs).toBe(15_000);
      expect(send.mock.calls[1][0].timeoutMs).toBe(7_000);
      expect(logs.join("\n")).toContain("reason=deadline part=3/5");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops after the first failed part", async () => {
    send.mockResolvedValueOnce({ ok: true, status: 200, durationMs: 1 });
    send.mockResolvedValueOnce({ ok: false, reason: "timeout", durationMs: 5000 });
    const many = Array.from({ length: 120 }, (_, i) => item(i + 1));
    const ok = await deliverSignalWebhook({ projectId: "p1", webhook, items: many });
    expect(ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(2); // 3 parts, the third is skipped
  });
});
