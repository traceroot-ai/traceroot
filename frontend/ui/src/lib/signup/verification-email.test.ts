import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isVerificationMailConfigured,
  renderVerificationEmail,
  sendVerificationEmail,
  VERIFICATION_SUBJECT,
} from "./verification-email";

const user = { id: "u1", email: "kai@acme.io" };
const url = "https://app.traceroot.ai/api/auth/verify-email?token=abc&callbackURL=%2Fonboarding";
const asEnv = (vars: Record<string, string>) => vars as NodeJS.ProcessEnv;
const env = asEnv({ RESEND_API_KEY: "re_test", TRACEROOT_UPDATES_EMAIL_FROM: "hi@traceroot.ai" });

describe("isVerificationMailConfigured", () => {
  it("needs an API key and a sender, and nothing product-mail specific", () => {
    expect(isVerificationMailConfigured(env)).toBe(true);
    expect(isVerificationMailConfigured(asEnv({ ...env, RESEND_API_KEY: " " }))).toBe(false);
    expect(isVerificationMailConfigured(asEnv({ RESEND_API_KEY: "re_test" }))).toBe(false);
    expect(
      isVerificationMailConfigured(
        asEnv({ RESEND_API_KEY: "re_test", TRACEROOT_SMTP_MAIL_FROM: "a@b.io" }),
      ),
    ).toBe(true);
  });
});

describe("renderVerificationEmail", () => {
  it("escapes each query separator once in HTML and keeps the plain-text URL intact", () => {
    const link = `${url}&lang=en`;
    const { text, html } = renderVerificationEmail(link);
    expect(text).toContain(link);
    expect(html).toContain(
      'href="https://app.traceroot.ai/api/auth/verify-email?token=abc&amp;callbackURL=%2Fonboarding&amp;lang=en"',
    );
  });

  it("encodes quotes and angle brackets in the button URL", () => {
    const link = `${url}&label="Sam's <device>"`;
    const { text, html } = renderVerificationEmail(link);
    expect(text).toContain(link);
    expect(html).toContain("&amp;label=&quot;Sam&#39;s &lt;device&gt;&quot;");
    expect(html).not.toContain(link);
  });
});

describe("sendVerificationEmail", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(["staging", "production"])(
    "tags %s verification requests without adding product email headers",
    async (deployment) => {
      const recipient = { ...user, email: "qa+signup@traceroot.ai" };
      const fetchImpl = vi.fn(async () => Response.json({ id: "email-1" }));
      await sendVerificationEmail(
        { user: recipient, url },
        {
          env: asEnv({
            ...env,
            TRACEROOT_SMTP_MAIL_FROM: " noreply@example.org ",
            TRACEROOT_CLOUD_ENV: deployment,
            TRACEROOT_STAGING_EMAIL_ALLOWLIST: recipient.email,
            TRACEROOT_UPDATES_EMAIL_REPLY_TO: "product@example.org",
          }),
          fetchImpl,
        },
      );
      expect(fetchImpl).toHaveBeenCalledOnce();
      const body = JSON.parse(
        (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body as string,
      );
      expect(body).toMatchObject({
        from: "traceroot <noreply@example.org>",
        to: [recipient.email],
        subject: VERIFICATION_SUBJECT,
      });
      expect(body.reply_to).toBeUndefined();
      expect(body.tags).toContainEqual({ name: "traceroot_env", value: deployment });
      expect(body.topic_id).toBeUndefined();
      expect(body.headers).toBeUndefined();
      expect(body.text).toContain(url);
    },
  );

  it("never rejects when the provider fails", async () => {
    const fetchImpl = vi.fn(async () => new Response("boom", { status: 500 }));
    await expect(sendVerificationEmail({ user, url }, { env, fetchImpl })).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  it("logs a skip when mail is unconfigured", async () => {
    const fetchImpl = vi.fn();
    await sendVerificationEmail({ user, url }, { env: asEnv({}), fetchImpl });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("no-api-key"));
  });
});
