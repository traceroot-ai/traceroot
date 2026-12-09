// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { readRuntimeConfig, runtimeConfig, runtimeConfigScript } from "./runtime-config";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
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
    expect(readRuntimeConfig()).toMatchObject({
      appUrl: "http://localhost:3000",
      apiUrl: "/api/v1",
    });
  });
});

describe("runtimeConfig", () => {
  it("uses the config the page was rendered with", () => {
    const config = readRuntimeConfig();
    (window as unknown as Record<string, unknown>).__TRACEROOT_RUNTIME_CONFIG__ = config;
    expect(runtimeConfig()).toBe(config);
  });
});

describe("runtimeConfigScript", () => {
  it("cannot close the script tag from a configured value", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://example.com/</script>");
    const script = runtimeConfigScript(readRuntimeConfig());
    expect(script).toContain("window.__TRACEROOT_RUNTIME_CONFIG__=");
    expect(script).not.toContain("</script>");
  });
});
