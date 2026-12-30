import { randomUUID } from "node:crypto";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, it, expect, vi, onTestFinished } from "vitest";
import Redis from "ioredis";
import { verificationLimiter } from "./verification-limit";

const config = {
  TRACEROOT_CLOUD_ENV: "staging",
  BETTER_AUTH_SECRET: randomUUID(),
  SIGNUP_GUARD_REDIS_URL: "redis://localhost",
};
const baseURL = "https://cloud.example.test";
function fixture(db: Redis, disableIpTracking = false) {
  const guard = verificationLimiter(config, db)!;
  const delivered: string[] = [];
  const database = { user: [], session: [], account: [], verification: [] };
  const auth = betterAuth({
    secret: config.BETTER_AUTH_SECRET,
    baseURL,
    database: memoryAdapter(database),
    advanced: { ipAddress: { disableIpTracking } },
    emailAndPassword: { enabled: true, requireEmailVerification: true },
    emailVerification: {
      sendOnSignIn: false,
      sendVerificationEmail: async ({ user }) => {
        if (await guard.allowDelivery(user.email)) delivered.push(user.email);
      },
    },
    hooks: { before: guard.before },
  });
  function post(path: string, email: string, ip = "192.0.2.25") {
    return auth.handler(
      new Request(baseURL + "/api/auth/" + path, {
        method: "POST",
        headers: { origin: baseURL, "content-type": "application/json", "x-forwarded-for": ip },
        body: JSON.stringify({
          email,
          name: "Local",
          password: "isolated-test-password",
          callbackURL: "/onboarding",
        }),
      }),
    );
  }
  return { guard, delivered, database, post };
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
    const { post, delivered, database } = fixture(db);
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
  });
  it("shares a bounded fallback across replicas when Better Auth cannot resolve an IP", async () => {
    const replicas = [fixture(connect(), true), fixture(connect(), true)];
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
    expect((await post("sign-up/email", "next@example.test", "192.0.2.67")).status).toBe(200);
  }, 15000);
});
