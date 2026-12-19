import { afterEach, describe, expect, it, vi } from "vitest";
import { createCheckGitHubAccessTool } from "../github-access.js";

const TOKEN = "ghs_supersecrettoken000000000000000000";

afterEach(() => vi.unstubAllGlobals());

/**
 * Stub fetch with the token route's answer, then GitHub's repo answer. Returns the
 * mock so a test can see whether GitHub was asked at all.
 */
function stubFetch(tokenResponse: Response, repoResponse?: Response) {
  const fetchMock = vi.fn(async (url: string | URL | Request) =>
    String(url).includes("/api/github/token")
      ? tokenResponse
      : (repoResponse ?? new Response("unexpected", { status: 500 })),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function run(repo: string) {
  const tool = createCheckGitHubAccessTool("ws_1", "http://ui.test");
  const result = await tool.execute({} as never, { repo } as never);
  return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

describe("check_github_access tool", () => {
  it("confirms access when the token route and GitHub both answer", async () => {
    stubFetch(
      new Response(JSON.stringify({ token: TOKEN }), { status: 200 }),
      new Response(JSON.stringify({ default_branch: "main" }), { status: 200 }),
    );
    const text = await run("acme/api");
    expect(text).toContain("Access confirmed to acme/api");
    expect(text).toContain("Default branch: main");
  });

  it("asks for an installation on the repo owner when none covers it", async () => {
    const fetchMock = stubFetch(
      new Response(JSON.stringify({ error: "No GitHub App installation found for repo owner" }), {
        status: 404,
      }),
    );
    const text = await run("acme/api");
    expect(text).toContain("No GitHub App installed for acme");
    expect(text).toContain("install the GitHub App on acme");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not ask for an installation when the token route fails", async () => {
    const fetchMock = stubFetch(
      new Response(JSON.stringify({ error: "Failed to get installation token" }), {
        status: 500,
      }),
    );
    const text = await run("acme/api");
    expect(text).toContain("Could not get a GitHub token for acme/api (HTTP 500)");
    expect(text).not.toContain("No GitHub App installed");
    expect(text).not.toContain("Please ask the user to install");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
