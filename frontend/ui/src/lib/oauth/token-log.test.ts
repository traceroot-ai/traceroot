import { afterEach, describe, expect, it, vi } from "vitest";
import { APIError } from "better-auth/api";

const captureMock = vi.fn();
vi.mock("@/lib/posthog-server", () => ({
  captureServerEvent: (...args: unknown[]) => captureMock(...args),
}));

import { logTokenRequest, logTokenResult } from "./token-log";

const CLIENT = "https://assistant.example.com/client.json";
const DISTINCT_ID = "oauth-token-endpoint";
const SECRETS = {
  code: "secret-code",
  code_verifier: "secret-verifier",
  client_assertion: "secret-assertion",
  refresh_token: "secret-refresh",
};

afterEach(() => {
  vi.restoreAllMocks();
  captureMock.mockReset();
});

describe("logTokenRequest", () => {
  it("logs the grant and client of an arriving request, and no secret", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logTokenRequest({ grant_type: "authorization_code", client_id: CLIENT, ...SECRETS });
    expect(info).toHaveBeenCalledExactlyOnceWith(
      `[oauth] token request: grant_type="authorization_code" client_id="${CLIENT}"`,
    );
    expect(captureMock).not.toHaveBeenCalled();
  });

  it("reads a malformed body as naming nothing", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logTokenRequest({ grant_type: 7 });
    expect(info).toHaveBeenCalledExactlyOnceWith(
      '[oauth] token request: grant_type="" client_id=""',
    );
  });
});

describe("logTokenResult", () => {
  it("logs and records a refusal with its reason, and no secret", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const refusal = new APIError("BAD_REQUEST", {
      error: "invalid_client",
      error_description: "failed to fetch client JWKS",
    });
    logTokenResult(refusal, { grant_type: "authorization_code", client_id: CLIENT, ...SECRETS });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[oauth] token request refused: status=400 error="invalid_client" ' +
        'error_description="failed to fetch client JWKS" ' +
        `grant_type="authorization_code" client_id="${CLIENT}"`,
    );
    expect(captureMock).toHaveBeenCalledExactlyOnceWith(DISTINCT_ID, "oauth_token_refused", {
      grant_type: "authorization_code",
      client_id: CLIENT,
      status: 400,
      error: "invalid_client",
      error_description: "failed to fetch client JWKS",
      $process_person_profile: false,
    });
    expect(JSON.stringify([warn.mock.calls, captureMock.mock.calls])).not.toMatch(/secret/);
  });

  it("logs and records an issued token without the token", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logTokenResult(
      { access_token: "secret-access", refresh_token: "secret-refresh", scope: "mcp:read" },
      { grant_type: "refresh_token", client_id: "c", ...SECRETS },
    );
    expect(info).toHaveBeenCalledExactlyOnceWith(
      '[oauth] token issued: grant_type="refresh_token" client_id="c" scope="mcp:read" refresh_token=yes',
    );
    expect(captureMock).toHaveBeenCalledExactlyOnceWith(DISTINCT_ID, "oauth_token_issued", {
      grant_type: "refresh_token",
      client_id: "c",
      scope: "mcp:read",
      refresh_token: true,
      $process_person_profile: false,
    });
    expect(JSON.stringify([info.mock.calls, captureMock.mock.calls])).not.toMatch(/secret/);
  });

  it("keeps a client_id with a newline on one line, and cuts it short", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const clientId = `x\n[oauth] forged${"a".repeat(500)}`;
    logTokenResult(new APIError("UNAUTHORIZED"), { client_id: clientId });
    const [line] = warn.mock.calls[0];
    expect(line).not.toContain("\n");
    expect(line.length).toBeLessThan(500);
    const [distinctId, , properties] = captureMock.mock.calls[0];
    expect(distinctId).toBe(DISTINCT_ID);
    expect(properties.client_id).toHaveLength(300);
  });

  it("records a refusal from an unnamed client with an empty client_id", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    logTokenResult(new APIError("UNAUTHORIZED"), undefined);
    expect(captureMock).toHaveBeenCalledWith(
      DISTINCT_ID,
      "oauth_token_refused",
      expect.objectContaining({ client_id: "" }),
    );
  });

  const basic = (credentials: string) =>
    new Headers({ authorization: `Basic ${Buffer.from(credentials).toString("base64")}` });

  it("reads the client from Basic auth when the body names none, and not the secret", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    logTokenResult(new APIError("UNAUTHORIZED"), {}, basic("my%20client:secret-basic"));
    expect(warn.mock.calls[0][0]).toContain('client_id="my client"');
    expect(captureMock.mock.calls[0][2]).toMatchObject({ client_id: "my client" });
    expect(JSON.stringify([warn.mock.calls, captureMock.mock.calls])).not.toMatch(/secret/);
  });

  it("prefers the body's client_id over Basic auth", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    logTokenRequest({ client_id: "from-body" }, basic("from-header:s"));
    expect(info.mock.calls[0][0]).toContain('client_id="from-body"');
  });

  it.each(["Bearer abc", "Basic !!!", `Basic ${Buffer.from("no-colon").toString("base64")}`])(
    "reads no client from a malformed Authorization header (%s)",
    (authorization) => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      logTokenRequest({}, new Headers({ authorization }));
      expect(info.mock.calls[0][0]).toContain('client_id=""');
    },
  );

  it.each([undefined, { ok: true }, new Error("not an API error")])(
    "logs and records nothing for an answer that is neither (%j)",
    (returned) => {
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      logTokenResult(returned, { grant_type: "authorization_code" });
      expect(info).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(captureMock).not.toHaveBeenCalled();
    },
  );
});
