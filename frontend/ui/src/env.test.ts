import { afterEach, describe, expect, it, vi } from "vitest";

const originalEnv = process.env;

async function loadEnv(overrides: Record<string, string | undefined>) {
  vi.resetModules();
  process.env = {
    ...originalEnv,
    BETTER_AUTH_SECRET: "github-social-auth-test-secret-value",
    INTERNAL_API_SECRET: "github-social-auth-test-secret-value",
    ...overrides,
  };
  return import("./env");
}

afterEach(() => {
  process.env = originalEnv;
});

describe("env", () => {
  it("defaults optional GitHub social auth credentials to empty strings", async () => {
    const { env } = await loadEnv({
      AUTH_GITHUB_CLIENT_ID: undefined,
      AUTH_GITHUB_CLIENT_SECRET: undefined,
    });

    expect(env.AUTH_GITHUB_CLIENT_ID).toBe("");
    expect(env.AUTH_GITHUB_CLIENT_SECRET).toBe("");
  });

  it("reads configured GitHub social auth credentials", async () => {
    const { env } = await loadEnv({
      AUTH_GITHUB_CLIENT_ID: "github-client-id",
      AUTH_GITHUB_CLIENT_SECRET: "github-client-secret",
    });

    expect(env.AUTH_GITHUB_CLIENT_ID).toBe("github-client-id");
    expect(env.AUTH_GITHUB_CLIENT_SECRET).toBe("github-client-secret");
  });
});

describe("cloud verification settings", () => {
  const configured = {
    TRACEROOT_CLOUD_ENV: "staging",
    SIGNUP_GUARD_REDIS_URL: "redis://localhost",
    TURNSTILE_SITE_KEY: "test-site",
    TURNSTILE_SECRET_KEY: "test-secret",
  };

  it.each(["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "SIGNUP_GUARD_REDIS_URL"])(
    "rejects a partially configured challenge missing %s",
    async (key) => {
      await expect(loadEnv({ ...configured, [key]: " " })).rejects.toThrow(
        /requires both Turnstile keys/,
      );
    },
  );

  it("requires a working challenge before screening addresses", async () => {
    const screening = { ...configured, SIGNUP_ZEROBOUNCE_API_KEY: "fixture-provider" };
    await expect(loadEnv(screening)).resolves.toBeDefined();
    await expect(
      loadEnv({
        ...screening,
        TURNSTILE_SITE_KEY: "",
        TURNSTILE_SECRET_KEY: "",
      }),
    ).rejects.toThrow(/Cloud verification/);
  });

  it("accepts both a complete challenge and the limits-only rollout", async () => {
    await expect(loadEnv(configured)).resolves.toBeDefined();
    await expect(
      loadEnv({
        ...configured,
        TURNSTILE_SITE_KEY: undefined,
        TURNSTILE_SECRET_KEY: undefined,
        SIGNUP_ZEROBOUNCE_API_KEY: "",
      }),
    ).resolves.toBeDefined();
  });
});
