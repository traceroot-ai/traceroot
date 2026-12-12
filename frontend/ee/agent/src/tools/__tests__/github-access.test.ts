import { afterEach, describe, expect, it, vi } from "vitest";
import { createCheckGitHubAccessTool } from "../github-access.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("createCheckGitHubAccessTool", () => {
  it("sends readOnly=true and x-read-only header when readOnly is true", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", "test-secret");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/github/token")) {
        return new Response(JSON.stringify({ token: "ghs_ro" }), { status: 200 });
      }
      return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tool = createCheckGitHubAccessTool("ws_1", "http://ui.test", { readOnly: true });
    await tool.execute("tc-1", { repo: "acme/app" });

    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(tokenUrl);
    expect(parsed.searchParams.get("readOnly")).toBe("true");
    expect((tokenInit.headers as Record<string, string>)["x-read-only"]).toBe("true");
  });

  it("omits readOnly query param and x-read-only header by default", async () => {
    vi.stubEnv("INTERNAL_API_SECRET", "test-secret");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/github/token")) {
        return new Response(JSON.stringify({ token: "ghs_rw" }), { status: 200 });
      }
      return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const tool = createCheckGitHubAccessTool("ws_1", "http://ui.test");
    await tool.execute("tc-1", { repo: "acme/app" });

    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const parsed = new URL(tokenUrl);
    expect(parsed.searchParams.get("readOnly")).toBeNull();
    expect((tokenInit.headers as Record<string, string>)["x-read-only"]).toBeUndefined();
  });
});
