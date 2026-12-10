import { afterEach, describe, expect, it, vi } from "vitest";

const env: { MCP_RESOURCE_URL?: string } = {};
vi.mock("@/env", () => ({ env }));
vi.mock("@/lib/auth", () => ({ auth: {} }));
vi.mock("@better-auth/oauth-provider", () => ({
  oauthProviderAuthServerMetadata: () => () => new Response("{}", { status: 200 }),
}));

afterEach(() => {
  delete env.MCP_RESOURCE_URL;
  vi.resetModules();
});

describe("GET /.well-known/oauth-authorization-server/api/auth", () => {
  it("is a 404 when MCP is off", async () => {
    const { GET } = await import("./route");
    expect((await (GET as () => Promise<Response>)()).status).toBe(404);
  });

  it("serves the provider's metadata when MCP is on", async () => {
    env.MCP_RESOURCE_URL = "https://mcp.example.com/mcp";
    const { GET } = await import("./route");
    expect((await (GET as () => Promise<Response>)()).status).toBe(200);
  });
});
