import { afterEach, describe, expect, it, vi } from "vitest";
import { createCheckGitHubAccessTool } from "../github-access.js";

afterEach(() => vi.unstubAllGlobals());

describe("check_github_access", () => {
  it.each(["../user/installations", "owner/..", "./.", "owner/repo/../../orgs/other", ""])(
    "rejects invalid repo %s before requesting an installation token or GitHub API",
    async (badRepo) => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      const tool = createCheckGitHubAccessTool("ws_1", "http://ui.test");
      const result = await tool.execute({} as never, { repo: badRepo } as never);
      const text = result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
      expect(text).toContain("Invalid repository");
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it("checks repository access for a valid owner/repo", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: "ghs_test" }), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ default_branch: "main" }), { status: 200 }),
      );
    vi.stubGlobal("fetch", fetchSpy);

    const tool = createCheckGitHubAccessTool("ws_1", "http://ui.test");
    const result = await tool.execute({} as never, { repo: "traceroot-ai/traceroot" } as never);
    const text = result.content.map((c) => ("text" in c ? c.text : "")).join("\n");

    expect(text).toContain("Access confirmed to traceroot-ai/traceroot");
    expect(text).toContain("Default branch: main");
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe("https://api.github.com/repos/traceroot-ai/traceroot");
  });
});
