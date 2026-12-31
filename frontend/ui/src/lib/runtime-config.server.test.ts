import { afterEach, describe, expect, it, vi } from "vitest";
import { isPublicUrl, readRuntimeConfig, runtimeConfig } from "./runtime-config";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runtimeConfig on the server", () => {
  it("reads the current deployment URLs on each call", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://server.example.com");
    expect(runtimeConfig().appUrl).toBe("https://server.example.com");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://second.example.com");
    vi.stubEnv("NEXT_PUBLIC_API_URL", "https://api.example.com/api/v1");
    expect(runtimeConfig()).toMatchObject({
      appUrl: "https://second.example.com",
      apiUrl: "https://api.example.com/api/v1",
    });
  });

  it("keeps server secrets and unlisted variables out of the page config", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "private-fixture");
    vi.stubEnv("INTERNAL_API_SECRET", "internal-fixture");
    vi.stubEnv("NEXT_PUBLIC_UNLISTED", "unlisted-fixture");
    expect(JSON.stringify(runtimeConfig())).not.toMatch(/(private|internal|unlisted)-fixture/);
  });
});

describe("public URLs served by the root layout", () => {
  it.each([
    ["NEXT_PUBLIC_APP_URL", "https://app.example.com/dashboard"],
    ["NEXT_PUBLIC_APP_URL", "ftp://app.example.com"],
    ["NEXT_PUBLIC_API_URL", "//other.example.com"],
    ["NEXT_PUBLIC_API_URL", "/\\other.example.com"],
    ["NEXT_PUBLIC_API_URL", "https://user:password@api.example.com"],
    ["NEXT_PUBLIC_API_URL", "api/v1"],
  ])("rejects invalid %s at the point of use", (name, value) => {
    expect(isPublicUrl(value, name === "NEXT_PUBLIC_API_URL")).toBe(false);
  });
});

it("keeps the page available for setup guidance when a host is malformed", () => {
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "not-a-url");
  vi.stubEnv("NEXT_PUBLIC_API_URL", "http://:8000");
  expect(readRuntimeConfig()).toMatchObject({ appUrl: "not-a-url", apiUrl: "http://:8000" });
});

it.each([
  "https://user:private-fixture@example.com",
  "https:user:private-fixture@example.com",
  "https:/user:private-fixture@example.com",
  "https:\\user:private-fixture@example.com",
  "https://example.com/api?token=private-fixture",
])("keeps credentials out of page URLs", (value) => {
  vi.stubEnv("NEXT_PUBLIC_API_URL", value);
  expect(JSON.stringify(readRuntimeConfig())).not.toContain("private-fixture");
});
