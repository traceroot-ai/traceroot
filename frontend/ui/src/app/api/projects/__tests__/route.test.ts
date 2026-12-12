import { describe, it, expect, vi } from "vitest";
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

const mockRequireAuth = vi.fn();
const mockRequireProjectAccess = vi.fn();
const mockFindFirst = vi.fn();

vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: (...a: any[]) => mockRequireAuth(...a),
  requireProjectAccess: (...a: any[]) => mockRequireProjectAccess(...a),
  errorResponse: (msg: string, s: number) =>
    new Response(JSON.stringify({ error: msg }), { status: s }),
  successResponse: (d: any) => new Response(JSON.stringify(d), { status: 200 }),
}));

vi.mock("@traceroot/core", () => ({
  prisma: { project: { findFirst: (...a: any[]) => mockFindFirst(...a) } },
  DEFAULT_ALERT_WINDOW: "10m",
}));

describe("GET /api/projects/[projectId]", () => {
  it.each([
    { memberId: "m1", recipients: ["creator@example.com", "ops@example.com"] },
    { memberId: null, recipients: ["ops@example.com"] },
  ])(
    "returns model settings and active recipients for membership $memberId",
    async ({ memberId, recipients }) => {
      mockRequireAuth.mockResolvedValue({ user: { id: "u1" }, error: null });
      mockRequireProjectAccess.mockResolvedValue({
        project: { id: "p1", workspaceId: "ws1" },
        membership: { workspaceId: "ws1", role: "MEMBER" },
      });
      mockFindFirst.mockResolvedValue({
        id: "p1",
        workspaceId: "ws1",
        name: "test",
        traceTtlDays: 30,
        rcaModel: "gpt-5.3",
        rcaProvider: "my-openai",
        rcaSource: "byok",
        alertConfig: {
          emailAddresses: ["ops@example.com"],
          autoRecipientMemberId: memberId,
          autoRecipientEmail: "creator@example.com",
        },
        _count: { accessKeys: 0 },
        createTime: new Date(),
        updateTime: new Date(),
      });

      const { GET } = await import("../[projectId]/route");
      const res = await GET(
        new Request("http://localhost/") as any,
        {
          params: Promise.resolve({ projectId: "p1" }),
        } as any,
      );
      const body = await res.json();
      expect(body.rca_provider).toBe("my-openai");
      expect(body.rca_source).toBe("byok");
      expect(body.alert_emails).toEqual(recipients);
      // alertConfig has no alertWindow here, so the response uses the default.
      expect(body.alert_window).toBe("10m");
    },
  );

  it("loads only the alert fields it shows, and returns none of the webhook row", async () => {
    mockRequireAuth.mockResolvedValue({ user: { id: "u1" }, error: null });
    mockRequireProjectAccess.mockResolvedValue({
      project: { id: "p1", workspaceId: "ws1" },
      membership: { workspaceId: "ws1", role: "MEMBER" },
    });
    mockFindFirst.mockClear();
    // Synthetic placeholders standing in for a webhook URL with a token and the sealed secret.
    mockFindFirst.mockResolvedValue({
      id: "p1",
      workspaceId: "ws1",
      name: "test",
      traceTtlDays: 30,
      rcaModel: null,
      rcaProvider: null,
      rcaSource: null,
      alertConfig: {
        emailAddresses: [],
        alertWindow: "30m",
        webhookEnabled: true,
        webhookUrl: "https://hooks.invalid/in?token=PLACEHOLDER_TOKEN",
        webhookSecretEncrypted: "PLACEHOLDER_CIPHERTEXT",
        webhookSecretLast4: "0000",
      },
      _count: { accessKeys: 0 },
      createTime: new Date(),
      updateTime: new Date(),
    });
    const { GET } = await import("../[projectId]/route");
    const res = await GET(
      new Request("http://localhost/") as any,
      { params: Promise.resolve({ projectId: "p1" }) } as any,
    );
    const text = JSON.stringify(await res.json());
    for (const forbidden of ["PLACEHOLDER", "hooks.invalid", "webhook", "0000"]) {
      expect(text).not.toContain(forbidden);
    }
    expect(mockFindFirst.mock.calls[0][0].include.alertConfig).toEqual({
      select: {
        emailAddresses: true,
        alertWindow: true,
        autoRecipientMemberId: true,
        autoRecipientEmail: true,
      },
    });
  });
});
