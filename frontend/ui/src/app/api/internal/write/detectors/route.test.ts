import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

const createDetectorMock = vi.fn();
vi.mock("@/lib/write-services/detectors", () => ({
  createDetector: (...args: unknown[]) => createDetectorMock(...args),
}));

const verifyInternalSecretMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecretMock(...args),
}));

import {
  OAUTH_CLIENT_REFUSED_MESSAGE,
  OAUTH_CLIENT_REQUIRED_MESSAGE,
} from "@/lib/internal-write-route";
import { POST } from "./route";

const validBody = {
  actorUserId: "u1",
  projectId: "p1",
  name: "Latency spike",
  template: "custom",
  prompt: "Find traces with slow spans",
  transport: "agent",
};

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

beforeEach(() => {
  createDetectorMock.mockReset();
  verifyInternalSecretMock.mockReset();
  verifyInternalSecretMock.mockReturnValue(true);
});

describe("POST /api/internal/write/detectors", () => {
  it("rejects an unauthorized caller before touching the service", async () => {
    verifyInternalSecretMock.mockReturnValue(false);

    const res = await POST(makeRequest(validBody));
    const body = await res.json();

    expect(res.status).toBe(401);
    expect(body).toEqual({ error: "Unauthorized" });
    expect(createDetectorMock).not.toHaveBeenCalled();
  });

  it("returns 400 on invalid JSON", async () => {
    const badRequest = {
      json: async () => {
        throw new SyntaxError("bad json");
      },
    } as unknown as Parameters<typeof POST>[0];

    const res = await POST(badRequest);
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body).toEqual({ error: "Invalid JSON" });
    expect(createDetectorMock).not.toHaveBeenCalled();
  });

  it("returns 400 when actorUserId is missing", async () => {
    const { actorUserId: _dropped, ...rest } = validBody;

    const res = await POST(makeRequest(rest));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBe("actorUserId is required");
    expect(createDetectorMock).not.toHaveBeenCalled();
  });

  it("returns 400 when prompt is empty", async () => {
    const res = await POST(makeRequest({ ...validBody, prompt: "" }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBe("prompt is required");
    expect(createDetectorMock).not.toHaveBeenCalled();
  });

  it("forwards a body without prompt to the service and returns its success", async () => {
    const detector = {
      id: "d1",
      name: "Latency spike",
      projectId: "p1",
      enabled: true,
      sampleRate: 25,
    };
    createDetectorMock.mockResolvedValue({ ok: true, created: true, data: detector });
    const { prompt: _omitted, ...promptless } = validBody;

    const res = await POST(makeRequest(promptless));

    expect(createDetectorMock).toHaveBeenCalledTimes(1);
    expect(createDetectorMock.mock.calls[0][0]).not.toHaveProperty("prompt");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ created: true, detector });
  });

  it("passes the service's template rule 400 through for a promptless body", async () => {
    const error =
      "prompt is required unless template is one of: failure, hallucination, logic, task, safety";
    createDetectorMock.mockResolvedValue({ ok: false, status: 400, error });
    const { prompt: _omitted, ...promptless } = validBody;

    const res = await POST(makeRequest(promptless));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
  });

  // The route must not re-declare the sampleRate range: doing so shadows the
  // service's canonical message with zod's generic "Too big"/"Too small" text.
  it.each([-1, 101, 12.5])(
    "forwards an out-of-range sampleRate (%s) so the service message surfaces",
    async (sampleRate) => {
      createDetectorMock.mockResolvedValue({
        ok: false,
        status: 400,
        error: "sampleRate must be an integer between 0 and 100",
      });

      const res = await POST(makeRequest({ ...validBody, sampleRate }));
      const body = await res.json();

      expect(createDetectorMock).toHaveBeenCalledWith(expect.objectContaining({ sampleRate }));
      expect(res.status).toBe(400);
      expect(body.error).toBe("sampleRate must be an integer between 0 and 100");
    },
  );

  it("still rejects a non-numeric sampleRate at the shape level", async () => {
    const res = await POST(makeRequest({ ...validBody, sampleRate: "50" }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toBe("Invalid input: expected number, received string");
    expect(createDetectorMock).not.toHaveBeenCalled();
  });

  it("maps a service failure to its status and error", async () => {
    createDetectorMock.mockResolvedValue({
      ok: false,
      status: 403,
      error: "Requires MEMBER role or higher",
    });

    const res = await POST(makeRequest(validBody));
    const body = await res.json();

    expect(res.status).toBe(403);
    expect(body).toEqual({ error: "Requires MEMBER role or higher" });
  });

  it("passes a service-level validation message through as 400", async () => {
    createDetectorMock.mockResolvedValue({
      ok: false,
      status: 400,
      error: "condition 1 has an unknown field",
    });

    const res = await POST(
      makeRequest({
        ...validBody,
        triggerConditions: [{ field: "nope", op: "=", value: "x" }],
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body).toEqual({ error: "condition 1 has an unknown field" });
  });

  it.each([
    ["triggerConditions", "triggerConditions must be an array"],
    ["outputSchema", "outputSchema must be an array"],
  ])("rejects a non-array %s with the service's own message", async (field, message) => {
    const res = await POST(makeRequest({ ...validBody, [field]: "not-an-array" }));
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body).toEqual({ error: message });
    expect(createDetectorMock).not.toHaveBeenCalled();
  });

  it("returns the created detector and forwards provenance", async () => {
    const detector = {
      id: "d1",
      name: "Latency spike",
      projectId: "p1",
      enabled: true,
      sampleRate: 25,
    };
    createDetectorMock.mockResolvedValue({ ok: true, created: true, data: detector });

    const res = await POST(
      makeRequest({
        ...validBody,
        sampleRate: 25,
        outputSchema: [],
        triggerConditions: [{ field: "cost", op: ">", value: 5 }],
        detectionSource: "byok",
        detectionModel: "gpt-x",
        detectionProvider: "openai",
        enableRca: false,
        enabled: true,
        agentSessionId: "as1",
      }),
    );

    expect(createDetectorMock).toHaveBeenCalledWith({
      actorUserId: "u1",
      projectId: "p1",
      name: "Latency spike",
      template: "custom",
      prompt: "Find traces with slow spans",
      sampleRate: 25,
      outputSchema: [],
      triggerConditions: [{ field: "cost", op: ">", value: 5 }],
      detectionSource: "byok",
      detectionModel: "gpt-x",
      detectionProvider: "openai",
      enableRca: false,
      enabled: true,
      provenance: { transport: "agent", agentSessionId: "as1" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ created: true, detector });
  });

  it("forwards an mcp write's OAuth client to the service", async () => {
    const detector = { id: "d1", name: "Latency spike", projectId: "p1", enabled: true };
    createDetectorMock.mockResolvedValue({ ok: true, created: true, data: detector });

    const res = await POST(makeRequest({ ...validBody, transport: "mcp", oauthClientId: "c1" }));

    expect(createDetectorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provenance: { transport: "mcp", agentSessionId: null, oauthClientId: "c1" },
      }),
    );
    expect(createDetectorMock.mock.calls[0][0]).not.toHaveProperty("oauthClientId");
    expect(res.status).toBe(200);
  });

  it.each([
    ["an mcp write without an OAuth client", { transport: "mcp" }, OAUTH_CLIENT_REQUIRED_MESSAGE],
    [
      "an OAuth client on a public-api write",
      { transport: "public-api", oauthClientId: "c1" },
      OAUTH_CLIENT_REFUSED_MESSAGE,
    ],
  ])("refuses %s", async (_label, envelope, message) => {
    const res = await POST(makeRequest({ ...validBody, ...envelope }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: message });
    expect(createDetectorMock).not.toHaveBeenCalled();
  });

  it("normalizes an omitted agentSessionId to null for the service", async () => {
    const detector = {
      id: "d1",
      name: "Latency spike",
      projectId: "p1",
      enabled: true,
      sampleRate: 25,
    };
    createDetectorMock.mockResolvedValue({ ok: true, created: false, data: detector });

    const res = await POST(makeRequest({ ...validBody, transport: "public-api" }));

    expect(createDetectorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        provenance: { transport: "public-api", agentSessionId: null },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ created: false, detector });
  });
});
