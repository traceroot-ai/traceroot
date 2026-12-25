import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

import {
  OAUTH_CLIENT_REFUSED_MESSAGE,
  OAUTH_CLIENT_REQUIRED_MESSAGE,
  oauthClientIdField,
  parseInternalWrite,
  projectEnvelopeShape,
  provenanceOf,
  serviceErrorResponse,
} from "./internal-write-route";

const schema = z.object({ ...projectEnvelopeShape, name: z.string().optional() });

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof parseInternalWrite>[0];
}

beforeEach(() => {
  verifyInternalSecretMock.mockReset();
  verifyInternalSecretMock.mockReturnValue(true);
});

describe("parseInternalWrite", () => {
  it("rejects an unauthorized caller before reading the body", async () => {
    verifyInternalSecretMock.mockReturnValue(false);
    const json = vi.fn();
    const r = await parseInternalWrite(
      { json } as unknown as Parameters<typeof parseInternalWrite>[0],
      schema,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.response.status).toBe(401);
    expect(await r.response.json()).toEqual({ error: "Unauthorized" });
    expect(json).not.toHaveBeenCalled();
  });

  it("returns 400 on invalid JSON", async () => {
    const r = await parseInternalWrite(
      {
        json: async () => {
          throw new SyntaxError("bad json");
        },
      } as unknown as Parameters<typeof parseInternalWrite>[0],
      schema,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.response.status).toBe(400);
    expect(await r.response.json()).toEqual({ error: "Invalid JSON" });
  });

  it("returns the first zod issue when the envelope is incomplete", async () => {
    const r = await parseInternalWrite(makeRequest({ actorUserId: "u1", transport: "ui" }), schema);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.response.status).toBe(400);
    expect(await r.response.json()).toEqual({ error: "projectId is required" });
  });

  it("accepts every transport the services record and hands back the raw body", async () => {
    for (const transport of ["public-api", "agent", "ui"]) {
      const body = { actorUserId: "u1", projectId: "p1", transport, extra: 1 };
      const r = await parseInternalWrite(makeRequest(body), schema);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.data).toEqual({ actorUserId: "u1", projectId: "p1", transport });
      expect(r.raw).toBe(body);
    }
  });

  it("accepts an mcp write that names its OAuth client on a route of the MCP write set", async () => {
    const mcpSchema = z.object({
      ...projectEnvelopeShape,
      transport: z.enum(["public-api", "agent", "ui", "mcp"]),
      oauthClientId: oauthClientIdField,
    });
    const body = { actorUserId: "u1", projectId: "p1", transport: "mcp", oauthClientId: "c1" };
    const r = await parseInternalWrite(makeRequest(body), mcpSchema);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.data).toEqual(body);
  });

  it("refuses mcp on the shared envelope, whose routes record no client", async () => {
    const body = { actorUserId: "u1", projectId: "p1", transport: "mcp", oauthClientId: "c1" };
    const r = await parseInternalWrite(makeRequest(body), schema);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.response.status).toBe(400);
  });

  it.each([
    ["missing", {}],
    ["empty", { oauthClientId: "" }],
    ["not a string", { oauthClientId: 7 }],
  ])("refuses an mcp write whose oauthClientId is %s", async (_label, client) => {
    const r = await parseInternalWrite(
      makeRequest({ actorUserId: "u1", projectId: "p1", transport: "mcp", ...client }),
      schema,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.response.status).toBe(400);
    expect(await r.response.json()).toEqual({ error: OAUTH_CLIENT_REQUIRED_MESSAGE });
  });

  it("refuses an oauthClientId with every other transport", async () => {
    for (const transport of ["public-api", "agent", "ui"]) {
      const r = await parseInternalWrite(
        makeRequest({ actorUserId: "u1", projectId: "p1", transport, oauthClientId: "c1" }),
        schema,
      );
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.response.status).toBe(400);
      expect(await r.response.json()).toEqual({ error: OAUTH_CLIENT_REFUSED_MESSAGE });
    }
  });

  it("refuses an oauthClientId even where the route's schema does not declare it", async () => {
    // A schema that leaves the field out would strip it; the rule reads the body itself.
    const bare = z.object({ actorUserId: z.string(), transport: z.enum(["public-api", "agent"]) });
    const r = await parseInternalWrite(
      makeRequest({ actorUserId: "u1", transport: "public-api", oauthClientId: "c1" }),
      bare,
    );
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.response.status).toBe(400);
    expect(await r.response.json()).toEqual({ error: OAUTH_CLIENT_REFUSED_MESSAGE });
  });
});

describe("provenanceOf", () => {
  it("normalizes an omitted agentSessionId to null", () => {
    expect(provenanceOf({ transport: "public-api" })).toEqual({
      transport: "public-api",
      agentSessionId: null,
    });
    expect(provenanceOf({ transport: "agent", agentSessionId: "as1" })).toEqual({
      transport: "agent",
      agentSessionId: "as1",
    });
  });

  it("carries the OAuth client of an mcp write and adds no key otherwise", () => {
    expect(provenanceOf({ transport: "mcp", oauthClientId: "c1" })).toEqual({
      transport: "mcp",
      agentSessionId: null,
      oauthClientId: "c1",
    });
    expect(provenanceOf({ transport: "public-api" })).not.toHaveProperty("oauthClientId");
  });
});

describe("serviceErrorResponse", () => {
  it("maps a service failure to its status and error", async () => {
    const res = serviceErrorResponse({ status: 409, error: "taken" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "taken" });
  });
});
