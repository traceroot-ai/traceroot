import { randomUUID } from "node:crypto";
import { createAuthMiddleware } from "better-auth/api";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, it, expect, vi, onTestFinished } from "vitest";
import Redis from "ioredis";
import { screenMailbox } from "./mailbox-risk";
import { verificationCaptcha } from "./verification-captcha";
import { verificationLimiter } from "./verification-limit";

const config = {
  TRACEROOT_CLOUD_ENV: "staging",
  BETTER_AUTH_SECRET: randomUUID(),
  SIGNUP_TRUST_INGRESS: "true",
  SIGNUP_GUARD_REDIS_URL: "redis://localhost",
};
const baseURL = "https://cloud.example.test";
function fixture(
  db: Redis,
  {
    screening = false,
    enabled = true,
    disableIpTracking = false,
    stagingList,
    mail,
  }: {
    screening?: boolean;
    enabled?: boolean;
    disableIpTracking?: boolean;
    stagingList?: string;
    mail?: string;
  } = {},
) {
  const settings = {
    ...config,
    BETTER_AUTH_URL: baseURL,
    TRACEROOT_CLOUD_ENV: screening && stagingList === undefined ? "production" : "staging",
    TRACEROOT_MAIL_ENV: mail,
    TRACEROOT_STAGING_EMAIL_ALLOWLIST: stagingList,
    ...(screening
      ? {
          SIGNUP_MAILBOX_SCREENING_ENABLED: enabled ? "true" : undefined,
          SIGNUP_ZEROBOUNCE_API_KEY: "local-only",
          TURNSTILE_SITE_KEY: "site",
          TURNSTILE_SECRET_KEY: "demo",
        }
      : {}),
  };
  const guard = verificationLimiter(settings, db)!;
  const delivered: string[] = [];
  const links: string[] = [];
  const database = { user: [], session: [], account: [], verification: [] };
  const auth = betterAuth({
    secret: config.BETTER_AUTH_SECRET,
    baseURL,
    database: memoryAdapter(database),
    advanced: { ipAddress: { disableIpTracking, trustedProxies: ["10.0.0.0/8"] } },
    emailAndPassword: { enabled: true, requireEmailVerification: true },
    emailVerification: {
      sendOnSignIn: false,
      sendVerificationEmail: async ({ user, url }) => {
        if (await guard.allowDelivery(user.email)) {
          delivered.push(user.email);
          links.push(url);
        }
      },
    },
    plugins: [...verificationCaptcha(settings)],
    hooks: {
      after: guard.after,
      before: createAuthMiddleware(async (ctx) => {
        return guard.before(ctx);
      }),
    },
  });
  function post(path: string, email: string, ip = "192.0.2.25", token = "pass") {
    return auth.handler(
      new Request(baseURL + "/api/auth/" + path, {
        method: "POST",
        headers: {
          origin: baseURL,
          "content-type": "application/json",
          "x-forwarded-for": ip,
          "x-captcha-response": token,
        },
        body: JSON.stringify({
          email,
          name: "Local",
          password: "isolated-test-password",
          callbackURL: "/onboarding",
        }),
      }),
    );
  }
  return {
    guard,
    delivered,
    database,
    post,
    links,
    verify: (link: string) => auth.handler(new Request(link)),
  };
}
it("keeps other deployments and cloud without the shared store unchanged", () => {
  expect(verificationLimiter({ ...config, TRACEROOT_CLOUD_ENV: undefined })).toBeNull();
  expect(verificationLimiter({ ...config, SIGNUP_GUARD_REDIS_URL: " " })).toBeNull();
});
it("does not create users or send verification mail during a store outage", async () => {
  const db = { eval: vi.fn().mockRejectedValue(new Error("private")) } as unknown as Redis;
  const { post, database, guard } = fixture(db);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => {
    log.mockRestore();
  });
  expect((await post("sign-up/email", "a@example.test")).status).toBe(503);
  expect(database.user).toHaveLength(0);
  expect(await guard.allowDelivery("a@example.test")).toBe(false);
  expect(JSON.stringify(log.mock.calls)).not.toContain("private");
});

// Use a fresh local Redis socket. Never point these tests at a shared store.
const socket = process.env.TEST_SIGNUP_REDIS_SOCKET;
describe.skipIf(!socket)("verification budgets across replicas", () => {
  function connect() {
    const db = new Redis({ path: socket! });
    onTestFinished(() => {
      db.disconnect();
    });
    return db;
  }
  it("shares one budget for untrusted forwarding values even with tracking enabled", async () => {
    const db = connect();
    const settings = {
      ...config,
      SIGNUP_TRUST_INGRESS: undefined,
      BETTER_AUTH_SECRET: randomUUID(),
    };
    const auth = betterAuth({
      baseURL,
      secret: settings.BETTER_AUTH_SECRET,
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      emailVerification: { sendVerificationEmail: async () => {} },
      hooks: {
        before: createAuthMiddleware(async (ctx) => {
          await verificationLimiter(settings, db)!.before(ctx);
        }),
      },
    });
    for (let i = 0; i <= 10; i++) {
      const response = await auth.handler(
        new Request(baseURL + "/api/auth/send-verification-email", {
          method: "POST",
          headers: {
            origin: baseURL,
            "content-type": "application/json",
            "x-forwarded-for": "192.0.2." + i,
          },
          body: JSON.stringify({ email: "alias" + i + "@example.test" }),
        }),
      );
      expect(response.status).toBe(i === 10 ? 429 : 200);
    }
  }, 15000);
  it("reserves one concurrent send and enforces both windows", async () => {
    const one = connect(),
      two = connect();
    const guards = [one, two].map((db) => verificationLimiter(config, db)!);
    const email = "Concurrent@Example.test";
    const sends = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        guards[i % 2].allowDelivery(i % 2 ? email : email.toLowerCase()),
      ),
    );
    expect(sends.filter(Boolean)).toHaveLength(1);
    const [key] = await one.keys("traceroot:staging:verification:to:*");
    expect(key).not.toContain("@");
    expect(await one.ttl(key)).toBeGreaterThan(3500);
    const now = Number((await one.time())[0]);
    await one.del(key);
    await one.zadd(key, now - 120, "a", now - 62, "b");
    expect(await guards[0].allowDelivery(email)).toBe(true);
    await one.zadd(key, now - 181, "c");
    await one.zremrangebyscore(key, now - 10, "+inf");
    expect(await guards[1].allowDelivery(email)).toBe(false);
    await one.zadd(key, now - 3700, "c");
    expect(await guards[1].allowDelivery(email)).toBe(true);
    expect(
      await verificationLimiter(
        { ...config, TRACEROOT_CLOUD_ENV: "production" },
        two,
      )!.allowDelivery(email),
    ).toBe(true);
  });
  it("covers registration, login and explicit resend through the real handler", async () => {
    const db = connect();
    const previous = new Set(await db.keys("traceroot:staging:verification:to:*"));
    const { post, delivered, database, links, verify } = fixture(db);
    const email = "new@example.test";
    expect((await post("sign-up/email", email)).status).toBe(200);
    expect(delivered).toEqual([email]);
    expect((await post("sign-in/email", email)).status).toBe(403);
    expect((await post("send-verification-email", email)).status).toBe(200);
    expect(delivered).toEqual([email]);
    expect(database.session).toHaveLength(0);
    // Advance just this inbox past its cooldown. A login still must not
    // consume the next send. A deliberate resend must use it.
    const [key] = (await db.keys("traceroot:staging:verification:to:*")).filter(
      (k) => !previous.has(k),
    );
    const [entry] = await db.zrange(key, 0, 0);
    await db.zadd(key, Number((await db.time())[0]) - 61, entry);
    expect((await post("sign-in/email", email)).status).toBe(403);
    expect(delivered).toEqual([email]);
    expect((await post("send-verification-email", email)).status).toBe(200);
    expect(delivered).toEqual([email, email]);
    for (let i = 0; i < 2; i++) {
      for (const id of await db.zrange(key, 0, -1))
        await db.zadd(key, Number((await db.time())[0]) - 61, id);
      expect((await post("send-verification-email", email)).status).toBe(200);
    }
    expect(links).toHaveLength(3);
    const followed = await verify(links[0]);
    expect(followed.headers.get("location")).toBe("/onboarding");
    expect(database.user[0]).toMatchObject({ emailVerified: true });
  }, 10000);
  it("shares a bounded fallback across replicas when Better Auth cannot resolve an IP", async () => {
    const replicas = [
      fixture(connect(), { disableIpTracking: true }),
      fixture(connect(), { disableIpTracking: true }),
    ];
    for (let i = 0; i < 10; i++) {
      const res = await replicas[i % 2].post(
        "send-verification-email",
        "member" + i + "@example.test",
      );
      expect(res.status).toBe(200);
    }
    const blocked = await replicas[0].post("sign-up/email", "fallback@example.test");
    expect(blocked.status).toBe(429);
    expect(replicas[0].database.user).toHaveLength(0);
    expect(replicas[0].delivered).toEqual([]);
    const known = fixture(connect());
    expect(
      (await known.post("send-verification-email", "fallback@example.test", "192.0.2.173")).status,
    ).toBe(200);
  }, 15000);
  it("limits distinct addresses across endpoints and permits another network", async () => {
    const { post } = fixture(connect());
    const ip = "192.0.2.66";
    for (let i = 0; i < 10; i++)
      expect(
        (await post("send-verification-email", "member" + i + "@example.test", ip)).status,
      ).toBe(200);
    expect((await post("sign-up/email", "next@example.test", ip)).status).toBe(429);
    expect(
      (await post("send-verification-email", "next@example.test", ip + ", 10.0.0.8")).status,
    ).toBe(429);
    expect((await post("sign-up/email", "next@example.test", "192.0.2.67")).status).toBe(200);
  }, 15000);

  function providers() {
    const check = vi.fn((email: string) =>
      Response.json({ address: email, status: "invalid", sub_status: "mailbox_not_found" }),
    );
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      if (String(url) === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
        const { response } = JSON.parse(String(options.body));
        return Response.json({
          success: response === "pass",
          hostname: "cloud.example.test",
          action: "verify_email",
        });
      }
      if (String(url) !== "https://api-us.zerobounce.net/v2/validate")
        throw Error("unhandled test URL");
      return check(new URLSearchParams(String(options.body)).get("email")!);
    });
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    return check;
  }
  it("does not activate mailbox screening from credentials alone", async () => {
    const check = providers();
    const { post } = fixture(connect(), { screening: true, enabled: false });
    await post("send-verification-email", "fixture1234567898@gmail.com", "192.0.2.172");
    expect(check).not.toHaveBeenCalled();
  });
  it("only screens explicitly allowed internal test recipients in staging", async () => {
    const db = connect();
    const check = providers();
    const { post } = fixture(db, {
      screening: true,
      stagingList: " QA+one@traceroot.ai ,fixture1234567890@gmail.com",
    });
    const ip = "192.0.2.185";
    const empty = fixture(db, { screening: true, stagingList: "" });
    const mixed = fixture(db, { screening: true, mail: "staging" });
    await mixed.post("send-verification-email", "fixture1234567890@gmail.com", ip);
    await empty.post("send-verification-email", "qa+one@traceroot.ai", ip);
    await post("send-verification-email", "fixture1234567890@gmail.com", ip);
    await post("send-verification-email", "qa+other@traceroot.ai", ip);
    expect(check).not.toHaveBeenCalled();
    expect((await post("sign-up/email", "qa+one@traceroot.ai", ip)).status).toBe(200);
    expect(check.mock.calls).toEqual([["qa+one@traceroot.ai"]]);
  }, 15000);
  it("orders human verification, network limits and optional checks before account creation", async () => {
    const db = connect();
    const { post, database, delivered } = fixture(db, { screening: true });
    const check = providers();
    const ip = "192.0.2.112";
    const address = "person@guard-fixture.org";
    for (let i = 0; i < 5; i++) {
      expect(
        (await post("send-verification-email", "m" + i + "@guard-fixture.org", ip)).status,
      ).toBe(200);
    }
    expect((await post("sign-up/email", address, ip, "rejected")).status).toBe(403);
    expect(check).not.toHaveBeenCalled();
    const suppressed = await post("sign-up/email", address, ip);
    expect(suppressed.status).toBe(200);
    expect(await suppressed.json()).toEqual({ token: null });
    expect(suppressed.headers.has("set-cookie")).toBe(false);
    const retry = await post("send-verification-email", address, "192.0.2.201");
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ status: true });
    expect(check.mock.calls).toEqual([[address]]);
    expect(delivered).toEqual([]);
    expect(database.user).toHaveLength(0);
    check.mockReturnValueOnce(
      Response.json({ address: "unknown@guard-fixture.org", status: "unknown" }),
    );
    const accepted = await post("sign-up/email", "unknown@guard-fixture.org", ip);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual({ token: null });
    expect([...accepted.headers]).toEqual([...suppressed.headers]);
    expect(delivered).toEqual(["unknown@guard-fixture.org"]);
    expect(check).toHaveBeenCalledTimes(2);
    expect((await db.keys("traceroot:production:verification:*")).join()).not.toContain("@");
  }, 20000);
  it("does not replace a newer result after the checker loses its lease", async () => {
    const db = connect(),
      prefix = "fixture:",
      key = "{fixture:checks}:screen:recipient";
    const check = () =>
      screenMailbox(db, prefix, "recipient", "local@example.test", "fixture", true);
    const transport = vi.fn(async () => {
      await db.set(key, "missing", "EX", 600);
      return Response.json({ address: "local@example.test", status: "valid" });
    });
    vi.stubGlobal("fetch", transport);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    expect(await check()).toBe("pending");
    expect(await check()).toBe("missing");
    expect(transport).toHaveBeenCalledOnce();
  });
  it("shares in-flight checks and caps vendor spend, with one warning per surge", async () => {
    const one = connect(),
      two = connect();
    const check = providers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => {
      warn.mockRestore();
    });
    const guards = [fixture(one, { screening: true }), fixture(two, { screening: true })];
    const ip = "192.0.2.190";
    const key = "traceroot:production:verification:";
    const now = Number((await one.time())[0]);
    for (let i = 0; i < 31; i++) await one.zadd(key + "site", now, "synthetic" + i);
    const statuses = await Promise.all(
      guards.map(
        async ({ post }) =>
          (await post("send-verification-email", "fixture1234567890@gmail.com", ip)).status,
      ),
    );
    expect(statuses).toEqual([200, 200]);

    expect(check).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 30; i++) await one.zadd(key + "checks", now, "credit" + i);
    expect((await guards[0].post("sign-up/email", "fixture1234567891@gmail.com", ip)).status).toBe(
      429,
    );
    expect(check).toHaveBeenCalledTimes(1);
    expect(
      (await guards[0].post("sign-up/email", "ordinary@guard-fixture.org", "192.0.2.176")).status,
    ).toBe(200);
    await one.del(key + "checks");
    expect((await guards[0].post("sign-up/email", "fixture1234567891@gmail.com", ip)).status).toBe(
      200,
    );
    expect(check).toHaveBeenCalledTimes(2);
    expect(guards[0].delivered).toEqual(["ordinary@guard-fixture.org"]);
    expect(
      warn.mock.calls.filter(([m]) => m === "[signup] verification request surge"),
    ).toHaveLength(1);
  }, 15000);
});
