import { describe, expect, it, vi } from "vitest";
import { providerState } from "../lib/email/newsletter.ts";
import {
  PRODUCT_FOOTER_SLOT,
  ensureContact,
  isProductMailConfigured,
  sendEmail,
  setTopicSubscription,
} from "../lib/email/resend.ts";

const env = {
  RESEND_API_KEY: "re_test_key_000",
  RESEND_PRODUCT_TOPIC_ID: "topic-123",
  TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET: "unsub-secret-0123456789",
  TRACEROOT_UPDATES_EMAIL_FROM: "Lucas <lucas@traceroot.ai>",
  TRACEROOT_UPDATES_EMAIL_REPLY_TO: "lucas@traceroot.ai",
} as NodeJS.ProcessEnv;
const email = { to: "a@x.io", subject: "Hi", text: "hello", kind: "product" as const };

function mockResend(status: number, body: unknown, overrides: NodeJS.ProcessEnv = {}) {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  const sent = () => {
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    return { url, init, headers, body: JSON.parse(init.body as string) as Record<string, unknown> };
  };
  return { fetchImpl: fetchImpl as unknown as typeof fetch, env: { ...env, ...overrides }, sent };
}

vi.spyOn(console, "warn").mockImplementation(() => {});

describe("cloud mail isolation", () => {
  const to = "qa+one@traceroot.ai";
  const staging = {
    TRACEROOT_CLOUD_ENV: "staging",
    TRACEROOT_STAGING_EMAIL_ALLOWLIST: " QA+one@traceroot.ai,qa+two@traceroot.ai, a@x.io",
    RESEND_STAGING_PRODUCT_TOPIC_ID: "topic-test",
  } as NodeJS.ProcessEnv;

  it.each([
    "a@x.io",
    "qa@traceroot.ai",
    "qa+other@traceroot.ai",
    "qa+one@traceroot.ai.example",
    "qa+one@traceroot.ai,other@example.org",
    "qa+one@traceroot.ai\r\nBcc: other@example.org",
  ])("blocks all calls for %s, even if an external address is listed", async (address) => {
    const api = mockResend(200, { id: "unused" }, staging);
    for (const kind of ["transactional", "product"] as const) {
      expect(await sendEmail({ ...email, to: address, kind }, api)).toEqual({
        sent: false,
        reason: "recipient-blocked",
      });
    }
    expect(await ensureContact({ email: address }, api)).toEqual({ ok: false });
    expect(await setTopicSubscription(address, "opt_in", api)).toEqual({
      ok: false,
      rejected: true,
    });
    expect(await setTopicSubscription(address, "opt_out", api)).toEqual({
      ok: false,
      rejected: true,
    });
    expect(
      await providerState(address, { ...api, apiKey: "key", productTopicId: "topic-test" }),
    ).toBe("unknown");
    expect(api.fetchImpl).not.toHaveBeenCalled();
  });

  it("enforces staging mail rules in Compose without enabling cloud authentication", async () => {
    const api = mockResend(
      200,
      { id: "ok" },
      {
        ...staging,
        TRACEROOT_CLOUD_ENV: undefined,
        TRACEROOT_MAIL_ENV: "staging",
      },
    );
    expect(await sendEmail({ ...email, kind: "transactional" }, api)).toEqual({
      sent: false,
      reason: "recipient-blocked",
    });
    expect(api.fetchImpl).not.toHaveBeenCalled();
    expect((await sendEmail({ ...email, to }, api)).sent).toBe(true);
    expect(api.sent().body.topic_id).toBe("topic-test");
  });

  it("uses existing QA contacts without enrolling new ones in default topics", async () => {
    for (const status of [200, 404]) {
      const api = mockResend(status, {}, staging);
      expect(await ensureContact({ email: to }, api)).toEqual({ ok: status === 200 });
      expect(api.fetchImpl).toHaveBeenCalledOnce();
      expect(api.fetchImpl).toHaveBeenCalledWith(
        "https://api.resend.com/contacts/qa%2Bone%40traceroot.ai",
        expect.objectContaining({ method: "GET" }),
      );
    }
  });

  it("fails closed without a list, or without a distinct staging topic", async () => {
    const empty = mockResend(200, {}, { ...staging, TRACEROOT_STAGING_EMAIL_ALLOWLIST: undefined });
    expect((await sendEmail({ ...email, to, kind: "transactional" }, empty)).sent).toBe(false);
    expect(empty.fetchImpl).not.toHaveBeenCalled();
    for (const topic of [undefined, "", env.RESEND_PRODUCT_TOPIC_ID]) {
      const api = mockResend(
        200,
        { id: "ok" },
        { ...staging, RESEND_STAGING_PRODUCT_TOPIC_ID: topic },
      );
      expect(isProductMailConfigured(api.env)).toBe(false);
      expect((await sendEmail({ ...email, to }, api)).sent).toBe(false);
      expect((await ensureContact({ email: to }, api)).ok).toBe(false);
      expect((await setTopicSubscription(to, "opt_out", api)).ok).toBe(false);
      expect(api.fetchImpl).not.toHaveBeenCalled();
      expect((await sendEmail({ ...email, to, kind: "transactional" }, api)).sent).toBe(true);
      expect(api.sent().body).not.toHaveProperty("topic_id");
    }
  });

  it.each([
    ["staging", to, "topic-test"],
    ["staging", "qa+two@traceroot.ai", "topic-test"],
    ["production", email.to, "topic-123"],
  ])(
    "uses only the %s topic for mail and both preference writes to %s",
    async (cloud, address, topic) => {
      const config = { ...staging, TRACEROOT_CLOUD_ENV: cloud };
      const api = mockResend(200, { id: "ok" }, config);
      expect((await sendEmail({ ...email, to: address }, api)).sent).toBe(true);
      expect(api.sent().body).toMatchObject({ to: [address], topic_id: topic });
      for (const subscription of ["opt_in", "opt_out"] as const) {
        const change = mockResend(200, {}, config);
        expect(await setTopicSubscription(address, subscription, change)).toEqual({ ok: true });
        expect(change.sent().init.method).toBe("PATCH");
        expect(change.sent().url).toBe(
          "https://api.resend.com/contacts/" + encodeURIComponent(address) + "/topics",
        );
        expect(change.sent().body).toEqual([{ id: topic, subscription }]);
      }
    },
  );
});

describe("sendEmail", () => {
  it.each([
    ["no-api-key", { RESEND_API_KEY: "" }],
    ["product-requires-topic", { RESEND_PRODUCT_TOPIC_ID: undefined }],
    ["product-requires-reply-to", { TRACEROOT_UPDATES_EMAIL_REPLY_TO: " " }],
  ])("skips with %s and calls nothing", async (reason, override) => {
    const api = mockResend(200, { id: "x" }, override);
    expect(await sendEmail(email, api)).toEqual({ sent: false, reason });
    expect(api.fetchImpl).not.toHaveBeenCalled();
    expect(isProductMailConfigured(api.env)).toBe(false);
  });

  it("takes a per-message reply-to over the configured one", async () => {
    const api = mockResend(200, { id: "x" }, { TRACEROOT_UPDATES_EMAIL_REPLY_TO: undefined });
    await sendEmail({ ...email, replyTo: "hi@traceroot.ai" }, api);
    expect(api.sent().body.reply_to).toBe("hi@traceroot.ai");
  });

  it("is configured only with key, sender, reply-to, topic and unsubscribe secret all set", () => {
    expect(isProductMailConfigured(env)).toBe(true);
    expect(isProductMailConfigured({ ...env, TRACEROOT_UNSUBSCRIBE_TOKEN_SECRET: " " })).toBe(
      false,
    );
    expect(isProductMailConfigured({ ...env, TRACEROOT_UPDATES_EMAIL_FROM: undefined })).toBe(
      false,
    );
  });

  it("sends product mail with topic, idempotency key, headers, sanitized tags and footer", async () => {
    const api = mockResend(
      200,
      { id: "email-1" },
      {
        TRACEROOT_SMTP_MAIL_FROM: "noreply@example.org",
      },
    );
    const headers = { "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
    const html = "<body><p>hello</p></body>";
    const product = { ...email, html, idempotencyKey: "w/u1", tags: { t: "a b" }, headers };
    expect(await sendEmail(product, api)).toEqual({ sent: true, id: "email-1" });
    const { url, headers: h, body } = api.sent();
    expect([url, h.Authorization, h["Idempotency-Key"]]).toEqual([
      "https://api.resend.com/emails",
      "Bearer re_test_key_000",
      "w/u1",
    ]);
    expect(body).toEqual({
      from: "Lucas <lucas@traceroot.ai>",
      reply_to: "lucas@traceroot.ai",
      to: ["a@x.io"],
      subject: "Hi",
      text: "hello\n\ntraceroot, Inc. · 989 Market St, San Francisco, CA 94103",
      html: '<body><p>hello</p><p style="font-size:12px;color:#5F646B">traceroot, Inc. · 989 Market St, San Francisco, CA 94103</p></body>',
      topic_id: "topic-123",
      headers,
      tags: [{ name: "t", value: "a_b" }],
    });
  });

  it("puts the postal address in the layout's own slot when there is one, once", async () => {
    const api = mockResend(200, { id: "email-3" });
    const html = `<body><div><p style="font-size:12px">${PRODUCT_FOOTER_SLOT}</p></div></body>`;
    await sendEmail({ ...email, html }, api);
    const { body } = api.sent();
    expect(body.html).toBe(
      '<body><div><p style="font-size:12px">traceroot, Inc. · 989 Market St, San Francisco, CA 94103</p></div></body>',
    );
    expect(body.text).toBe("hello\n\ntraceroot, Inc. · 989 Market St, San Francisco, CA 94103");
  });

  it("sends transactional mail with no topic, no reply-to and the text unchanged", async () => {
    const api = mockResend(200, { id: "email-2" }, { TRACEROOT_SMTP_MAIL_FROM: "  " });
    await sendEmail({ ...email, kind: "transactional" }, api);
    const { body } = api.sent();
    expect(body.from).toBe(env.TRACEROOT_UPDATES_EMAIL_FROM);
    expect(body.text).toBe("hello");
    expect(body).not.toHaveProperty("topic_id");
    expect(body).not.toHaveProperty("reply_to");
  });

  it("keeps a formatted transactional sender intact", async () => {
    const from = "Support <noreply@example.org>";
    const api = mockResend(200, { id: "email-4" }, { TRACEROOT_SMTP_MAIL_FROM: from });
    await sendEmail({ ...email, kind: "transactional" }, api);
    expect(api.sent().body.from).toBe(from);
  });

  it("throws on a non-2xx with the status and never the key", async () => {
    const api = mockResend(422, { message: "Invalid `from` field" });
    const error = String(await sendEmail(email, api).catch((e: Error) => e));
    expect(error).toMatch(/^Error: Resend send failed \(422\)/);
    expect(error).not.toContain("re_test_key_000");
  });
});

describe("ensureContact", () => {
  const replies = (...statuses: number[]) =>
    statuses.reduce(
      (fn, status) => fn.mockResolvedValueOnce(new Response("{}", { status })),
      vi.fn(),
    ) as unknown as typeof fetch;
  const call = (fetchImpl: typeof fetch, n: number) => {
    const [url, init] = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[n] as [
      string,
      RequestInit,
    ];
    return {
      url,
      method: init.method,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    };
  };

  it("looks the contact up and leaves an existing one untouched", async () => {
    const fetchImpl = replies(200);
    expect(await ensureContact({ email: " Ada@X.io ", name: "Ada" }, { fetchImpl, env })).toEqual({
      ok: true,
    });
    expect(call(fetchImpl, 0)).toEqual({
      url: "https://api.resend.com/contacts/ada%40x.io",
      method: "GET",
      body: undefined,
    });
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("creates a missing contact with the split name", async () => {
    const fetchImpl = replies(404, 201);
    expect(
      await ensureContact({ email: "Ada@X.io", name: "Ada Lovelace" }, { fetchImpl, env }),
    ).toEqual({ ok: true });
    expect(call(fetchImpl, 1)).toEqual({
      url: "https://api.resend.com/contacts",
      method: "POST",
      body: { email: "ada@x.io", first_name: "Ada", last_name: "Lovelace" },
    });
  });

  it.each([
    ["lookup fails", [500]],
    ["create fails", [404, 422]],
  ])("is ok:false when the %s", async (_label, statuses) => {
    expect(
      await ensureContact({ email: "a@x.io" }, { fetchImpl: replies(...statuses), env }),
    ).toEqual({ ok: false });
  });

  it("is ok:false, silently, without an API key", async () => {
    vi.mocked(console.warn).mockClear();
    const fetchImpl = replies();
    const noKey = { ...env, RESEND_API_KEY: undefined };
    expect(await ensureContact({ email: "a@x.io" }, { fetchImpl, env: noKey })).toEqual({
      ok: false,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("setTopicSubscription", () => {
  it("PATCHes a root-level array to the contact's topics, or ok:false without a topic", async () => {
    const api = mockResend(200, { data: [] });
    expect(await setTopicSubscription(" A+B@X.io", "opt_out", api)).toEqual({ ok: true });
    const { url, init, body } = api.sent();
    expect(url).toBe("https://api.resend.com/contacts/a%2Bb%40x.io/topics");
    expect(init.method).toBe("PATCH");
    expect(body).toEqual([{ id: "topic-123", subscription: "opt_out" }]);
    const noTopic = mockResend(200, {}, { RESEND_PRODUCT_TOPIC_ID: undefined });
    expect(await setTopicSubscription("a@x.io", "opt_in", noTopic)).toEqual({
      ok: false,
      rejected: true,
    });
    expect(noTopic.fetchImpl).not.toHaveBeenCalled();
  });
});
