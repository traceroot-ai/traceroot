import { describe, it, expect, vi, beforeEach } from "vitest";

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

vi.mock("next/server", () => ({ NextRequest: class {} }));

const detectorCreateMock = vi.fn();
const listWorkspaceModelsMock = vi.fn();
vi.mock("@traceroot/core", async (importOriginal) => {
  // The model check itself is real; the workspace's list is stubbed.
  const { detectorModelProblem } = await importOriginal<typeof import("@traceroot/core")>();
  return {
    Role: { VIEWER: "VIEWER", MEMBER: "MEMBER", ADMIN: "ADMIN" },
    prisma: {
      detector: {
        create: (...args: unknown[]) => detectorCreateMock(...args),
      },
    },
    detectorModelProblem,
    listWorkspaceModels: (...args: unknown[]) => listWorkspaceModelsMock(...args),
  };
});

const requireAuthMock = vi.fn();
const requireProjectAccessMock = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...args: unknown[]) => requireAuthMock(...args),
  requireProjectAccess: (...args: unknown[]) => requireProjectAccessMock(...args),
  errorResponse: (msg: string, status: number) => ({
    status,
    json: async () => ({ error: msg }),
  }),
  successResponse: (data: unknown, status = 200) => ({
    status,
    json: async () => data,
  }),
}));

const { captureServerEvent } = vi.hoisted(() => ({ captureServerEvent: vi.fn() }));
vi.mock("@/lib/posthog-server", () => ({ captureServerEvent }));

import { Role } from "@traceroot/core";
import { DEFAULT_DETECTOR_SAMPLE_RATE } from "@/features/detectors/templates";
import { POST } from "./route";

function makeRequest(body: unknown) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

function makeParams() {
  return { params: Promise.resolve({ projectId: "proj-1" }) };
}

/** Minimal valid create payload — sampleRate intentionally omitted. */
function validBody(extra: Record<string, unknown> = {}) {
  return { name: "My detector", template: "failure", prompt: "Find failures", ...extra };
}

beforeEach(() => {
  detectorCreateMock.mockReset();
  captureServerEvent.mockReset();
  requireAuthMock.mockReset();
  requireProjectAccessMock.mockReset();
  requireAuthMock.mockResolvedValue({ user: { id: "user-1" } });
  requireProjectAccessMock.mockResolvedValue({
    project: { id: "proj-1", workspaceId: "ws-1", name: "Project" },
  });
  detectorCreateMock.mockResolvedValue({ id: "det-1" });
  listWorkspaceModelsMock.mockReset();
  listWorkspaceModelsMock.mockResolvedValue({
    systemModels: [
      {
        provider: "Anthropic",
        adapter: "anthropic",
        source: "system",
        models: [{ id: "claude-haiku-4-5", label: "claude-haiku-4-5" }],
      },
    ],
    byokProviders: [
      {
        provider: "My OpenAI",
        adapter: "openai",
        source: "byok",
        models: [{ id: "gpt-5.4", label: "gpt-5.4", supported: true }],
      },
    ],
  });
});

describe("POST .../detectors — role gating", () => {
  it("returns 403 for a VIEWER-role member and never creates", async () => {
    requireProjectAccessMock.mockResolvedValue({
      error: { status: 403, json: async () => ({ error: "Requires MEMBER role or higher" }) },
    });

    const res = await POST(makeRequest(validBody()), makeParams());

    expect(requireProjectAccessMock).toHaveBeenCalledWith("user-1", "proj-1", Role.MEMBER);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("Requires MEMBER role or higher");
    expect(detectorCreateMock).not.toHaveBeenCalled();
  });

  it("lets a MEMBER-role member create a detector", async () => {
    const res = await POST(makeRequest(validBody()), makeParams());

    expect(requireProjectAccessMock).toHaveBeenCalledWith("user-1", "proj-1", Role.MEMBER);
    expect(res.status).toBe(201);
    expect(detectorCreateMock).toHaveBeenCalledTimes(1);
  });
});

describe("POST .../detectors — name conflicts", () => {
  it("returns 409 when the name collides on the per-project unique index", async () => {
    detectorCreateMock.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );
    const res = await POST(makeRequest(validBody()), makeParams());
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      "A detector with this name already exists",
    );
  });

  it("propagates non-P2002 create failures", async () => {
    detectorCreateMock.mockRejectedValue(new Error("Database connection lost"));
    await expect(POST(makeRequest(validBody()), makeParams())).rejects.toThrow(
      "Database connection lost",
    );
  });
});

describe("POST .../detectors — sampleRate default", () => {
  it("defaults sampleRate to 25 when omitted", async () => {
    const res = await POST(makeRequest(validBody()), makeParams());

    expect(res.status).toBe(201);
    expect(detectorCreateMock).toHaveBeenCalledTimes(1);
    expect(detectorCreateMock.mock.calls[0][0].data.sampleRate).toBe(25);
  });

  it("keeps an explicit sampleRate (100) instead of the default", async () => {
    const res = await POST(makeRequest(validBody({ sampleRate: 100 })), makeParams());

    expect(res.status).toBe(201);
    expect(detectorCreateMock.mock.calls[0][0].data.sampleRate).toBe(100);
  });

  it("rejects an out-of-range sampleRate", async () => {
    const res = await POST(makeRequest(validBody({ sampleRate: 101 })), makeParams());

    expect(res.status).toBe(400);
    expect(detectorCreateMock).not.toHaveBeenCalled();
  });
});

describe("POST .../detectors — trigger conditions", () => {
  it("stores a condition on an offered field", async () => {
    const conditions = [{ field: "duration_ms", op: ">", value: 4500 }];
    const res = await POST(makeRequest(validBody({ triggerConditions: conditions })), makeParams());

    expect(res.status).toBe(201);
    expect(detectorCreateMock.mock.calls[0][0].data.trigger.create.conditions).toEqual(conditions);
  });

  it("rejects a condition the worker could not evaluate instead of storing it", async () => {
    // Stored, this detector would look configured and enabled while never
    // matching a trace, so the refusal has to happen at the write path.
    const res = await POST(
      makeRequest(validBody({ triggerConditions: [{ field: "trace_id", op: "=", value: "abc" }] })),
      makeParams(),
    );

    expect(res.status).toBe(400);
    expect(detectorCreateMock).not.toHaveBeenCalled();
  });
});

describe("POST .../detectors — output schema", () => {
  it("stores a schema the worker can type", async () => {
    const outputSchema = [
      { name: "severity", type: "string" },
      { name: "count", type: "number" },
    ];
    const res = await POST(makeRequest(validBody({ outputSchema })), makeParams());

    expect(res.status).toBe(201);
    expect(detectorCreateMock.mock.calls[0][0].data.outputSchema).toEqual(outputSchema);
  });

  it.each([
    [
      [{ name: "x", type: "banana" }],
      "output field 1 type must be one of: string, number, boolean",
    ],
    [
      [
        { name: "x", type: "string" },
        { name: "x", type: "number" },
      ],
      'output field 2 repeats the name "x"',
    ],
    [[null], "output field 1 must be an object"],
    [["severity"], "output field 1 must be an object"],
    [[{ type: "string" }], "output field 1 requires a non-empty name"],
    [[{ name: " ", type: "string" }], "output field 1 requires a non-empty name"],
    [[{ name: "prototype", type: "string" }], 'output field 1 name "prototype" is reserved'],
  ])("rejects outputSchema=%j with 400 instead of storing it", async (outputSchema, error) => {
    const res = await POST(makeRequest(validBody({ outputSchema })), makeParams());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(detectorCreateMock).not.toHaveBeenCalled();
  });
});

describe("POST .../detectors — detection model", () => {
  it("does not read the workspace's models for the default choice", async () => {
    const res = await POST(makeRequest(validBody()), makeParams());

    expect(res.status).toBe(201);
    expect(listWorkspaceModelsMock).not.toHaveBeenCalled();
  });

  it("rejects a system model the workspace cannot use with 400 and the models it can", async () => {
    const res = await POST(makeRequest(validBody({ detectionModel: "claude-9" })), makeParams());

    expect(res.status).toBe(400);
    expect(listWorkspaceModelsMock).toHaveBeenCalledWith("ws-1");
    expect(((await res.json()) as { error: string }).error).toMatch(
      /^detection_model "claude-9" is not a system model this workspace can use\. System models: "claude-haiku-4-5"\. /,
    );
    expect(detectorCreateMock).not.toHaveBeenCalled();
  });

  it("stores a byok model configured on the named provider", async () => {
    const res = await POST(
      makeRequest(
        validBody({
          detectionSource: "byok",
          detectionProvider: "My OpenAI",
          detectionModel: "gpt-5.4",
        }),
      ),
      makeParams(),
    );

    expect(res.status).toBe(201);
    expect(detectorCreateMock.mock.calls[0][0].data).toMatchObject({
      detectionSource: "byok",
      detectionProvider: "My OpenAI",
      detectionModel: "gpt-5.4",
    });
  });
});

describe("POST — signals switch", () => {
  it("defaults to grouping hits into signals and accepts turning it off", async () => {
    await POST(makeRequest(validBody()), makeParams());
    expect(detectorCreateMock.mock.calls[0][0].data.enableSignals).toBe(true);
    await POST(makeRequest(validBody({ enableSignals: false })), makeParams());
    expect(detectorCreateMock.mock.calls[1][0].data.enableSignals).toBe(false);
  });

  it("rejects a non-boolean", async () => {
    const res = await POST(makeRequest(validBody({ enableSignals: "no" })), makeParams());
    expect(res.status).toBe(400);
    expect(detectorCreateMock).not.toHaveBeenCalled();
  });
});

describe("POST .../detectors — detector_created", () => {
  it("is sent once, to the creator, when the detector is created", async () => {
    const res = await POST(makeRequest(validBody()), makeParams());

    expect(res.status).toBe(201);
    expect(captureServerEvent).toHaveBeenCalledTimes(1);
    expect(captureServerEvent).toHaveBeenCalledWith("user-1", "detector_created", {
      project_id: "proj-1",
      workspace_id: "ws-1",
      transport: "ui",
      template: "failure",
      detector_type: "llm",
      detection_source: "system",
      default_model: true,
      prompt_customized: true,
      trigger_count: 0,
      sample_rate: DEFAULT_DETECTOR_SAMPLE_RATE,
      enabled: true,
      rca_enabled: true,
      signals_enabled: true,
    });
  });

  it("reports a rule detector as a rule, with no model source and no prompt", async () => {
    await POST(makeRequest({ name: "Missing data", template: "missing_data" }), makeParams());
    expect(captureServerEvent).toHaveBeenCalledWith(
      "user-1",
      "detector_created",
      expect.objectContaining({
        template: "missing_data",
        detector_type: "rule",
        detection_source: "none",
        default_model: false,
        prompt_customized: false,
      }),
    );
  });

  it("reports a BYOK detector and sends any other template as other", async () => {
    await POST(
      makeRequest(
        validBody({
          template: "my own",
          detectionSource: "byok",
          detectionProvider: "My OpenAI",
          detectionModel: "gpt-5.4",
        }),
      ),
      makeParams(),
    );

    expect(captureServerEvent).toHaveBeenCalledWith(
      "user-1",
      "detector_created",
      expect.objectContaining({
        template: "other",
        detection_source: "byok",
        default_model: false,
      }),
    );
  });

  it("is not sent when the name is taken", async () => {
    detectorCreateMock.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
    );

    expect((await POST(makeRequest(validBody()), makeParams())).status).toBe(409);
    expect(captureServerEvent).not.toHaveBeenCalled();
  });

  it("is not sent for a request refused before the create", async () => {
    const res = await POST(makeRequest(validBody({ sampleRate: 500 })), makeParams());

    expect(res.status).toBe(400);
    expect(captureServerEvent).not.toHaveBeenCalled();
  });

  it("is not sent when the create fails", async () => {
    detectorCreateMock.mockRejectedValue(new Error("Database connection lost"));

    await expect(POST(makeRequest(validBody()), makeParams())).rejects.toThrow();
    expect(captureServerEvent).not.toHaveBeenCalled();
  });
});

describe("POST .../detectors — rule detectors", () => {
  const RULE = { conditions: [{ field: "output", op: "is_empty" }] };

  it("creates the missing_data template as a rule detector without a prompt or a model", async () => {
    const res = await POST(
      makeRequest({ name: "Missing data", template: "missing_data" }),
      makeParams(),
    );
    expect(res.status).toBe(201);
    const data = detectorCreateMock.mock.calls[0][0].data;
    expect(data).toMatchObject({
      type: "rule",
      prompt: "",
      detectionModel: null,
      detectionSource: null,
    });
    expect(data.ruleConfig).toEqual({
      match: "any",
      spanKinds: ["LLM", "TOOL"],
      conditions: [
        { field: "input", op: "is_empty" },
        { field: "output", op: "is_empty" },
      ],
    });
    expect(listWorkspaceModelsMock).not.toHaveBeenCalled();
  });

  it("stores a custom rule on the blank template", async () => {
    await POST(
      makeRequest({ name: "Big calls", template: "blank", type: "rule", ruleConfig: RULE }),
      makeParams(),
    );
    expect(detectorCreateMock.mock.calls[0][0].data).toMatchObject({
      type: "rule",
      ruleConfig: RULE,
    });
  });

  it.each([
    [{ template: "blank", type: "rule" }, "ruleConfig is required for a rule detector"],
    [{ ruleConfig: RULE }, "ruleConfig applies only to a rule detector"],
    [
      { template: "missing_data", detectionModel: "claude-haiku-4-5" },
      "detectionModel does not apply to a rule detector",
    ],
    [
      { template: "blank", type: "rule", ruleConfig: { conditions: [] } },
      "ruleConfig.conditions must be a non-empty array",
    ],
  ])("rejects %j with 400 and creates nothing", async (extra, message) => {
    const res = await POST(makeRequest(validBody(extra)), makeParams());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(message);
    expect(detectorCreateMock).not.toHaveBeenCalled();
  });

  it("still requires a prompt for an llm detector", async () => {
    const res = await POST(makeRequest({ name: "x", template: "blank" }), makeParams());
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("prompt must be a non-empty string");
  });
});
