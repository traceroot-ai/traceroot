import { afterEach, describe, expect, it, vi } from "vitest";
import { getInstallationToken, GitHubApiError } from "../auth";

vi.mock("../jwt", () => ({ generateJWT: () => "jwt" }));

function stubFetch() {
  const fetchMock = vi.fn(
    async (..._args: unknown[]) =>
      new Response(JSON.stringify({ token: "t", expires_at: "2030-01-01T00:00:00Z" }), {
        status: 201,
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => vi.unstubAllGlobals());

describe("getInstallationToken", () => {
  it("sends no body when no scope is given", async () => {
    const fetchMock = stubFetch();
    await getInstallationToken("42", "app", "key");
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.body).toBeUndefined();
  });

  it("sends the repositories and permissions it is given", async () => {
    const fetchMock = stubFetch();
    await getInstallationToken("42", "app", "key", {
      repositories: ["api"],
      permissions: { contents: "read" },
    });
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({
      repositories: ["api"],
      permissions: { contents: "read" },
    });
  });

  it("surfaces a refusal instead of retrying with a wider scope", async () => {
    const fetchMock = vi.fn(async () => new Response("nope", { status: 422 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      getInstallationToken("42", "app", "key", { permissions: { contents: "read" } }),
    ).rejects.toThrow("422");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("carries GitHub's status and message on a refusal", async () => {
    const message = "The permissions requested are not granted to this installation.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ message }, { status: 422 })),
    );
    const error = await getInstallationToken("42", "app", "key", {
      permissions: { actions: "read" },
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubApiError);
    expect(error).toMatchObject({ status: 422, githubMessage: message });
  });

  it("gives no message when GitHub's answer is not JSON", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("bad gateway", { status: 502 })),
    );
    const error = await getInstallationToken("42", "app", "key").catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 502, githubMessage: null });
  });
});
