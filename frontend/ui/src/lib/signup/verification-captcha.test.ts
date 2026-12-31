import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { it, expect, vi, onTestFinished } from "vitest";
import { verificationCaptcha } from "./verification-captcha";

it("requires a server-verified token with the right action and hostname on both mail endpoints", async () => {
  const baseURL = "https://cloud.example.test";
  const database = { user: [], account: [], session: [], verification: [] };
  const send = vi.fn(async () => {});
  const auth = betterAuth({
    baseURL,
    secret: randomUUID(),
    database: memoryAdapter(database),
    emailAndPassword: { enabled: true, requireEmailVerification: true },
    emailVerification: { sendOnSignIn: false, sendVerificationEmail: send },
    plugins: [
      ...verificationCaptcha({
        TRACEROOT_CLOUD_ENV: "staging",
        SIGNUP_GUARD_REDIS_URL: "redis://localhost",
        TURNSTILE_SITE_KEY: "site",
        TURNSTILE_SECRET_KEY: "local",
        BETTER_AUTH_URL: baseURL,
      }),
    ],
  });
  function post(path: string, token?: string) {
    return auth.handler(
      new Request(baseURL + "/api/auth/" + path, {
        method: "POST",
        headers: {
          origin: baseURL,
          "content-type": "application/json",
          ...(token ? { "x-captcha-response": token } : {}),
        },
        body: JSON.stringify({
          name: "Test",
          email: "guard@example.test",
          password: "isolated-test-password",
        }),
      }),
    );
  }
  const good = { success: true, hostname: "cloud.example.test", action: "verify_email" };
  const provider = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ...good, hostname: "wrong.test" }))
    .mockResolvedValueOnce(Response.json({ ...good, action: "other" }))
    .mockResolvedValueOnce(Response.json({ success: false }))
    .mockResolvedValueOnce(Response.json(good))
    .mockResolvedValueOnce(Response.json({ ...good, hostname: "wrong.test" }))
    .mockResolvedValueOnce(Response.json({ ...good, action: "other" }))
    .mockResolvedValueOnce(Response.json({ success: false }))
    .mockResolvedValueOnce(Response.json(good));
  vi.stubGlobal("fetch", provider);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  for (const path of ["sign-up/email", "send-verification-email"])
    expect((await post(path)).status).toBe(400);
  expect(provider).not.toHaveBeenCalled();
  for (const token of ["wrong-site", "wrong-action", "expired"])
    expect((await post("sign-up/email", token)).status).toBe(403);
  expect(database.user).toHaveLength(0);
  expect(send).not.toHaveBeenCalled();
  expect((await post("sign-up/email", "signup")).status).toBe(200);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await post("sign-in/email")).status).toBe(403);
  expect(send).toHaveBeenCalledTimes(1);
  for (const token of ["wrong-site", "wrong-action", "expired"])
    expect((await post("send-verification-email", token)).status).toBe(403);
  expect(send).toHaveBeenCalledTimes(1);
  expect((await post("send-verification-email", "resend")).status).toBe(200);
  expect(send).toHaveBeenCalledTimes(2);
  expect(provider).toHaveBeenCalledTimes(8);
  for (const path of ["sign-up/email", "send-verification-email"]) {
    provider
      .mockResolvedValueOnce(
        Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] }),
      )
      .mockResolvedValueOnce(Response.json({}))
      .mockRejectedValueOnce(new Error("offline"));
    expect((await post(path, "resend")).status).toBe(403);
    expect((await post(path, "malformed")).status).toBe(403);
    expect((await post(path, "unavailable")).status).toBe(500);
  }
  expect(send).toHaveBeenCalledTimes(2);
  expect(database.user).toHaveLength(1);
  const [url, request] = provider.mock.calls[7];
  expect(String(url)).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
  expect(JSON.parse(request.body)).toMatchObject({ secret: "local", response: "resend" });
});
