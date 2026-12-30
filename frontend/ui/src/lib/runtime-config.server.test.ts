import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeConfig } from "./runtime-config";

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
