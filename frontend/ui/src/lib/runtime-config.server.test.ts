import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeConfig } from "./runtime-config";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("runtimeConfig on the server", () => {
  it("reads the request's environment when there is no browser", () => {
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://server.example.com");
    expect(runtimeConfig().appUrl).toBe("https://server.example.com");
  });
});
