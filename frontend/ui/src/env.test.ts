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

describe("cloud signup protection configuration", () => {
  const cloud = {
    TRACEROOT_CLOUD_ENV: "staging",
    SIGNUP_GUARD_REDIS_URL: "redis://localhost",
    TURNSTILE_SITE_KEY: "fixture-site",
    TURNSTILE_SECRET_KEY: "fixture-secret",
    SIGNUP_ZEROBOUNCE_API_KEY: "fixture-provider",
  };

  it.each(["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "SIGNUP_GUARD_REDIS_URL"])(
    "refuses to run paid screening without %s",
    async (missing) => {
      await expect(loadEnv({ ...cloud, [missing]: " " })).rejects.toThrow(/Cloud verification/);
    },
  );

  it("supports deploying the shared limits before adding providers", async () => {
    const { env } = await loadEnv({
      ...cloud,
      TURNSTILE_SITE_KEY: "",
      TURNSTILE_SECRET_KEY: "",
      SIGNUP_ZEROBOUNCE_API_KEY: "",
    });
    expect(env.SIGNUP_GUARD_REDIS_URL).toBe(cloud.SIGNUP_GUARD_REDIS_URL);
  });
});
