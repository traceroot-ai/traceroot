import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.fn();
vi.mock("@traceroot/core", () => ({
  prisma: { oauthClient: { findUnique: (...args: unknown[]) => findUnique(...args) } },
}));

import { loadConnectionForCallback, loadOAuthClientDisplay } from "./load-client-display";

beforeEach(() => vi.clearAllMocks());

describe("loadOAuthClientDisplay", () => {
  it("describes a registered client from its row", async () => {
    findUnique.mockResolvedValue({
      clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
      name: "Claude",
      clientDiscoveryId: "cimd",
      redirectUris: [],
      disabled: false,
    });
    await expect(
      loadOAuthClientDisplay("https://claude.ai/oauth/mcp-oauth-client-metadata"),
    ).resolves.toEqual({ name: "Claude", verifiedHost: "claude.ai", localOnly: false });
  });

  it("shows nothing for an unknown or disabled client", async () => {
    findUnique.mockResolvedValue(null);
    await expect(loadOAuthClientDisplay("missing")).resolves.toBeNull();
    findUnique.mockResolvedValue({
      clientId: "x",
      name: "X",
      clientDiscoveryId: null,
      redirectUris: [],
      disabled: true,
    });
    await expect(loadOAuthClientDisplay("x")).resolves.toBeNull();
  });

  it("does not look up an absent or oversized client id", async () => {
    await expect(loadOAuthClientDisplay(null)).resolves.toBeNull();
    await expect(loadOAuthClientDisplay("x".repeat(3000))).resolves.toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe("loadConnectionForCallback", () => {
  it("loads the client an authorization's callback names, and nothing otherwise", async () => {
    findUnique.mockResolvedValue({
      clientId: "c1",
      name: "Claude",
      clientDiscoveryId: null,
      redirectUris: [],
      disabled: false,
    });
    await expect(
      loadConnectionForCallback({ callbackUrl: "/oauth/continue?client_id=c1" }),
    ).resolves.toMatchObject({ name: "Claude" });
    expect(findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { clientId: "c1" } }));

    findUnique.mockClear();
    await expect(loadConnectionForCallback({ callbackUrl: "/projects" })).resolves.toBeNull();
    await expect(
      loadConnectionForCallback({ callbackUrl: ["/oauth/continue?client_id=c1"] }),
    ).resolves.toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });
});
