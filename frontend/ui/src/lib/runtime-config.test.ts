// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRuntimeConfig, runtimeConfig } from "./runtime-config";

afterEach(() => {
  vi.unstubAllEnvs();
  delete document.body.dataset.runtimeConfig;
});

describe("readRuntimeConfig", () => {
  it("reads public values when a request is served", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://app.example.com");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test");
    expect(readRuntimeConfig()).toMatchObject({
      appUrl: "https://app.example.com",
      posthogKey: "phc_test",
    });
  });

  it("falls back to the defaults for anything unset", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "");
    vi.stubEnv("NEXT_PUBLIC_API_URL", "");
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_HOST", "");
    expect(readRuntimeConfig()).toMatchObject({
      appUrl: "http://localhost:3000",
      apiUrl: "/api/v1",
      posthogHost: undefined,
    });
  });
});

describe("runtimeConfig", () => {
  it("uses the config the page was rendered with", () => {
    const rendered = { ...readRuntimeConfig(), appUrl: "https://rendered.example.com" };
    document.body.dataset.runtimeConfig = JSON.stringify(rendered);
    expect(runtimeConfig()).toEqual(rendered);
  });

  it("falls back to the environment when the page carries no config", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://env.example.com");
    expect(runtimeConfig().appUrl).toBe("https://env.example.com");
  });
});
