import { describe, expect, it } from "vitest";
import { assertPublicEmbeddingBaseUrl, createPinnedEmbeddingLookup } from "../embedding.js";

describe("BYOK embedding endpoint validation", () => {
  it.each([
    "http://localhost:11434/v1",
    "http://127.0.0.1:8080/v1",
    "http://10.0.0.5/v1",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]:8080/v1",
    "file:///etc/passwd",
    "https://user@example.com/v1",
  ])("rejects non-public endpoint %s", async (url) => {
    await expect(assertPublicEmbeddingBaseUrl(url)).rejects.toThrow();
  });

  it("accepts a public literal endpoint", async () => {
    await expect(assertPublicEmbeddingBaseUrl("https://8.8.8.8/v1")).resolves.toBeUndefined();
  });

  it("pins connection lookup to the previously validated public DNS answers", async () => {
    const pinnedLookup = createPinnedEmbeddingLookup("api.example.com", [
      { address: "8.8.8.8", family: 4 },
      { address: "2001:4860:4860::8888", family: 6 },
    ]);
    const result = await new Promise<unknown>((resolve, reject) => {
      pinnedLookup(
        "api.example.com",
        { family: 0, hints: 0, all: true, verbatim: true },
        (error, addresses) => (error ? reject(error) : resolve(addresses)),
      );
    });

    expect(result).toEqual([
      { address: "8.8.8.8", family: 4 },
      { address: "2001:4860:4860::8888", family: 6 },
    ]);
  });

  it("fails closed if the HTTP client asks to resolve a different hostname", async () => {
    const pinnedLookup = createPinnedEmbeddingLookup("api.example.com", [
      { address: "8.8.8.8", family: 4 },
    ]);
    await expect(
      new Promise((resolve, reject) => {
        pinnedLookup(
          "internal.example.com",
          { family: 0, hints: 0, all: true, verbatim: true },
          (error, addresses) => (error ? reject(error) : resolve(addresses)),
        );
      }),
    ).rejects.toThrow("unexpected embedding endpoint hostname");
  });
});
