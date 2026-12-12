import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const generateJWTMock = vi.fn(() => "jwt-token");
vi.mock("../jwt", () => ({
  generateJWT: (...args: unknown[]) => generateJWTMock(...args),
}));

import { getInstallationToken } from "../auth";

const fetchMock = vi.fn();

beforeEach(() => {
  generateJWTMock.mockClear();
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ token: "ghs_tok", expires_at: "2030-01-01T00:00:00Z" }), {
      status: 200,
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getInstallationToken", () => {
  it("omits body and Content-Type when permissions are not provided", async () => {
    const result = await getInstallationToken("12345", "app-1", "pem-key");

    expect(result).toEqual({ token: "ghs_tok", expires_at: "2030-01-01T00:00:00Z" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/app/installations/12345/access_tokens");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    expect((init.headers as Record<string, string>)["Content-Type"]).toBeUndefined();
  });

  it("sends JSON permissions body when permissions are provided", async () => {
    await getInstallationToken("12345", "app-1", "pem-key", {
      contents: "read",
      metadata: "read",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.github.com/app/installations/12345/access_tokens");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual({
      permissions: { contents: "read", metadata: "read" },
    });
  });

  it("rejects invalid installation id", async () => {
    await expect(getInstallationToken("not-a-number", "app-1", "pem-key")).rejects.toThrow(
      "Invalid GitHub installation id",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
