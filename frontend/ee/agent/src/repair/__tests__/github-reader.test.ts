/**
 * The production installation-token source: the web app's internal token route,
 * answered in the shape that route really returns. The route reads the installation
 * id from Postgres, where it is a string column, so the id arrives as a decimal
 * string (frontend/ui/src/app/api/github/token/route.ts and its route.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GithubReadError, webAppInstallationTokens } from "../github-reader.js";

const repository = { owner: "acme", name: "support-agent" };
let calls: Array<{ url: string; headers: Headers }>;

function source(answer: () => Response | Promise<Response>) {
  return webAppInstallationTokens("ws_1", (async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return answer();
  }) as typeof fetch);
}

async function refusal(answer: () => Response | Promise<Response>): Promise<GithubReadError> {
  const error = await source(answer)(repository).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(GithubReadError);
  return error as GithubReadError;
}

beforeEach(() => {
  calls = [];
  vi.stubEnv("TRACEROOT_UI_URL", "http://web.test:3000/");
  vi.stubEnv("INTERNAL_API_SECRET", "reader-test-secret-0123456789abcdef");
});
afterEach(() => vi.unstubAllEnvs());

describe("installation tokens from the web app", () => {
  it("accepts the token route's real answer, whose installation id is a decimal string", async () => {
    const tokens = source(() =>
      Response.json({
        token: "ghs_x",
        installation_id: "1",
        github_username: "acme",
        expires_at: "2026-12-10T13:00:00Z",
      }),
    );
    expect(await tokens(repository)).toEqual({ token: "ghs_x", installationId: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "http://web.test:3000/api/github/token?repo=acme%2Fsupport-agent&access=repair",
    );
    expect(calls[0].headers.get("x-workspace-id")).toBe("ws_1");
    expect(calls[0].headers.get("x-internal-secret")).toBe("reader-test-secret-0123456789abcdef");
  });

  it("accepts a large installation id and a numeric one", async () => {
    expect(
      await source(() => Response.json({ token: "t", installation_id: "98765432101" }))(repository),
    ).toEqual({ token: "t", installationId: 98765432101 });
    expect(
      await source(() => Response.json({ token: "t", installation_id: 4242 }))(repository),
    ).toEqual({ token: "t", installationId: 4242 });
  });

  it.each([
    ["a negative id", "-1"],
    ["zero", "0"],
    ["a leading zero", "01"],
    ["a fraction", "1.5"],
    ["an exponent", "1e3"],
    ["surrounding space", " 1"],
    ["letters", "abc"],
    ["an empty string", ""],
    ["an id past the safe integer range", "9007199254740993"],
    ["a non-integer number", 1.5],
    ["a missing id", undefined],
  ])("refuses %s", async (_label, installationId) => {
    const error = await refusal(() =>
      Response.json({ token: "ghs_x", installation_id: installationId }),
    );
    expect(error.reason).toBe("github_unavailable");
  });

  it("refuses an answer without a token", async () => {
    expect((await refusal(() => Response.json({ installation_id: "1" }))).reason).toBe(
      "github_unavailable",
    );
  });

  it("says no installation covers the owner when the route answers 404", async () => {
    const error = await refusal(() =>
      Response.json({ error: "No GitHub App installation found" }, { status: 404 }),
    );
    expect(error.reason).toBe("installation_missing");
  });

  it("says the repository is not visible when the installation does not cover it", async () => {
    const error = await refusal(() =>
      Response.json({ error: "no access", reason: "repository_not_accessible" }, { status: 404 }),
    );
    expect(error.reason).toBe("repository_missing");
    expect(error.message).toContain("acme/support-agent");
  });

  it("blocks on the workflow read when the installation has not accepted Actions: read", async () => {
    const error = await refusal(() =>
      Response.json({ error: "no", reason: "permissions_not_granted" }, { status: 403 }),
    );
    expect(error.reason).toBe("workflow_id_unavailable");
    expect(error.message).toContain("Actions: read");
  });

  it("asks for a publication's access only when told to, and names what is missing", async () => {
    const tokens = webAppInstallationTokens(
      "ws_1",
      (async (input: string | URL, init?: RequestInit) => {
        calls.push({ url: String(input), headers: new Headers(init?.headers) });
        return Response.json({ error: "no", reason: "permissions_not_granted" }, { status: 403 });
      }) as typeof fetch,
      "repair_publish",
    );
    const error = (await tokens(repository).catch((e: unknown) => e)) as GithubReadError;
    expect(error).toBeInstanceOf(GithubReadError);
    expect(error.reason).toBe("permissions_not_granted");
    expect(error.message).toContain("Pull requests: write");
    expect(calls[0].url).toBe(
      "http://web.test:3000/api/github/token?repo=acme%2Fsupport-agent&access=repair_publish",
    );
    // The default stays the read-only repair access.
    await refusal(() => Response.json({}, { status: 500 }));
    expect(calls[1].url).toContain("&access=repair");
    expect(calls[1].url).not.toContain("repair_publish");
  });

  it("asks for the CI status read's access, read-only, and names what is missing", async () => {
    const tokens = webAppInstallationTokens(
      "ws_1",
      (async (input: string | URL, init?: RequestInit) => {
        calls.push({ url: String(input), headers: new Headers(init?.headers) });
        return Response.json({ error: "no", reason: "permissions_not_granted" }, { status: 403 });
      }) as typeof fetch,
      "repair_ci",
    );
    const error = (await tokens({ ...repository, id: 990001 }).catch(
      (e: unknown) => e,
    )) as GithubReadError;
    expect(error).toBeInstanceOf(GithubReadError);
    expect(error.reason).toBe("permissions_not_granted");
    expect(error.message).toContain("Checks and Actions: read");
    expect(error.message).not.toContain("write");
    expect(calls[0].url).toBe(
      "http://web.test:3000/api/github/token?repo=acme%2Fsupport-agent&repo_id=990001&access=repair_ci",
    );
  });

  it("names the repository's id when it has one, so the token is scoped to that repository", async () => {
    const tokens = webAppInstallationTokens(
      "ws_1",
      (async (input: string | URL, init?: RequestInit) => {
        calls.push({ url: String(input), headers: new Headers(init?.headers) });
        return Response.json({ token: "ghs_x", installation_id: "1" });
      }) as typeof fetch,
      "repair_publish",
    );
    await tokens({ ...repository, id: 990001 });
    expect(calls[0].url).toBe(
      "http://web.test:3000/api/github/token?repo=acme%2Fsupport-agent&repo_id=990001&access=repair_publish",
    );
  });

  it("is unavailable when the web app fails or cannot be reached", async () => {
    expect((await refusal(() => new Response("boom", { status: 500 }))).reason).toBe(
      "github_unavailable",
    );
    expect(
      (
        await refusal(() => {
          throw new TypeError("fetch failed");
        })
      ).reason,
    ).toBe("github_unavailable");
  });
});
