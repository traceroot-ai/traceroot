import { describe, expect, it } from "vitest";
import { assertPublicEmbeddingBaseUrl } from "../embedding.js";

describe("BYOK embedding endpoint validation", () => {
  it.each([
    "http://localhost:11434/v1",
    "http://127.0.0.1:8080/v1",
    "http://10.0.0.5/v1",
    "http://169.254.169.254/latest/meta-data",
    "http://[::1]:8080/v1",
    "file:///etc/passwd",
    "https://user:pass@example.com/v1",
  ])("rejects non-public endpoint %s", async (url) => {
    await expect(assertPublicEmbeddingBaseUrl(url)).rejects.toThrow();
  });

  it("accepts a public literal endpoint", async () => {
    await expect(assertPublicEmbeddingBaseUrl("https://8.8.8.8/v1")).resolves.toBeUndefined();
  });
});
