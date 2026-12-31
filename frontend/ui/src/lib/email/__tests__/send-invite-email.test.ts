import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sendMail = vi.fn();

vi.mock("nodemailer", () => ({
  default: { createTransport: () => ({ sendMail }) },
}));

vi.mock("@/env", () => ({
  env: {
    TRACEROOT_SMTP_URL: "smtp://user:pass@localhost:587",
    TRACEROOT_SMTP_MAIL_FROM: "noreply@traceroot.ai",
    BETTER_AUTH_URL: "https://app.example.com",
  },
}));

const baseParams = {
  to: "new.member@example.com",
  inviterName: "Kai",
  inviterEmail: "kai@example.com",
  workspaceName: "Acme",
  inviteId: "inv123",
  role: "MEMBER",
};

beforeEach(() => {
  vi.stubEnv("TRACEROOT_CLOUD_ENV", "production");
  vi.stubEnv("TRACEROOT_MAIL_ENV", "production");
});
afterEach(() => vi.unstubAllEnvs());

describe("sendInviteEmail", () => {
  beforeEach(() => {
    vi.resetModules();
    sendMail.mockReset();
    sendMail.mockResolvedValue(undefined);
  });

  it("only invites the exact test alias on staging", async () => {
    const allowed = "qa+test1@traceroot.ai";
    vi.stubEnv("TRACEROOT_CLOUD_ENV", "staging");
    vi.stubEnv("TRACEROOT_STAGING_EMAIL_ALLOWLIST", allowed);
    const { sendInviteEmail } = await import("../send-invite-email");
    await sendInviteEmail(baseParams);
    await sendInviteEmail({ ...baseParams, to: "qa+test2@traceroot.ai" });
    await sendInviteEmail({ ...baseParams, to: allowed });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail).toHaveBeenCalledWith(expect.objectContaining({ to: allowed }));
  });

  it("sends the branded invite with inviter, workspace, role, and accept link", async () => {
    const { sendInviteEmail } = await import("../send-invite-email");
    await sendInviteEmail(baseParams);

    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];

    expect(mail.to).toBe("new.member@example.com");
    expect(mail.subject).toBe('Kai invited you to join "Acme" on traceroot');

    expect(mail.html).toContain("Join Acme on traceroot");
    expect(mail.html).toContain("kai@example.com");
    // role is title-cased for display
    expect(mail.html).toContain("<strong>Member</strong>");
    expect(mail.html).toContain('href="https://app.example.com/invites/inv123"');
    expect(mail.html).toContain("Accept Invitation");

    // plain-text twin carries the same essentials
    expect(mail.text).toContain("https://app.example.com/invites/inv123");
    expect(mail.text).toContain("Acme");
  });

  it("escapes HTML in user-provided fields", async () => {
    const { sendInviteEmail } = await import("../send-invite-email");
    await sendInviteEmail({
      ...baseParams,
      inviterName: `<img src=x onerror=alert(1)>`,
      workspaceName: `Acme <b>&</b>`,
    });

    const mail = sendMail.mock.calls[0][0];
    expect(mail.html).not.toContain("<img src=x");
    expect(mail.html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(mail.html).toContain("Acme &lt;b&gt;&amp;&lt;/b&gt;");
  });
});
