import { afterEach, describe, expect, it, vi } from "vitest";
import { createCheckGitHubAccessTool } from "../github-access.js";

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.INTERNAL_API_SECRET;
});

async function runCheck(repo: string) {
  process.env.INTERNAL_API_SECRET = "test-internal-secret";
  const tool = createCheckGitHubAccessTool("ws_1", "http://ui.test");
  const result = await tool.execute({} as never, { repo } as never);
  return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

describe("check_github_access repo validation", () => {
  it.each([
    "../user/installations",
    "owner/repo/../../orgs/other",
    "../foo",
    "owner/..",
    "./.",
    "./foo",
    "owner/.",
    "onlyowner",
    "",
  ])("rejects invalid repo %j without calling fetch", async (repo) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const text = await runCheck(repo);

    expect(text).toContain("Invalid repository");
    expect(text).toContain("'.' and '..' are not valid as a whole owner or repo name");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("queries installation token and GitHub repo endpoint for valid owner/repo", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: "ghs_test" }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ default_branch: "main" }), { status: 200 }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const text = await runCheck("owner/repo");

    expect(text).toContain("Access confirmed to owner/repo");
    expect(text).toContain("Default branch: main");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://ui.test/api/github/token?repo=owner%2Frepo");
    expect(fetchMock.mock.calls[1]?.[0]).toBe("https://api.github.com/repos/owner/repo");
  });
});
