import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) },
}));
vi.mock("@/lib/support/route-guard", () => ({ withImpersonationPolicy: (h: unknown) => h }));
vi.mock("@/lib/request-session", () => ({
  getRequestSession: async () => ({ user: { id: "user-1", email: "a@example.test" } }),
}));

vi.hoisted(() => {
  process.env.STRIPE_PRICE_ID_STARTER = "price_starter";
  process.env.STRIPE_PRICE_ID_PRO = "price_pro";
  process.env.STRIPE_PRICE_ID_AI_USAGE = "price_ai";
  process.env.STRIPE_PRICE_ID_RCA_USAGE = "price_rca";
  process.env.STRIPE_PRICE_ID_DETECTOR_USAGE = "price_detector";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
});

const {
  customersCreate,
  sessionsCreate,
  sessionsRetrieve,
  sessionsExpire,
  subscriptionsRetrieve,
  workspaceFindFirst,
  workspaceUpdate,
  workspaceUpdateMany,
} = vi.hoisted(() => ({
  customersCreate: vi.fn(),
  sessionsCreate: vi.fn(),
  sessionsRetrieve: vi.fn(),
  sessionsExpire: vi.fn(),
  subscriptionsRetrieve: vi.fn(),
  workspaceFindFirst: vi.fn(),
  workspaceUpdate: vi.fn(),
  workspaceUpdateMany: vi.fn(),
}));

vi.mock("@traceroot/core", async () => {
  const plans = await vi.importActual<
    typeof import("../../../../../../packages/core/src/ee/billing/plans.ts")
  >("../../../../../../packages/core/src/ee/billing/plans.ts");
  const items = await vi.importActual<
    typeof import("../../../../../../packages/core/src/ee/billing/subscriptionItems.ts")
  >("../../../../../../packages/core/src/ee/billing/subscriptionItems.ts");
  return {
    getPlanConfig: plans.getPlanConfig,
    PlanType: plans.PlanType,
    METERED_PRICE_ENV_VARS: items.METERED_PRICE_ENV_VARS,
    prisma: {
      workspace: {
        findFirst: workspaceFindFirst,
        update: workspaceUpdate,
        updateMany: workspaceUpdateMany,
      },
    },
    getStripeOrThrow: () => ({
      customers: { create: customersCreate },
      subscriptions: { retrieve: subscriptionsRetrieve },
      checkout: {
        sessions: {
          create: sessionsCreate,
          retrieve: sessionsRetrieve,
          expire: sessionsExpire,
        },
      },
    }),
  };
});

import { POST } from "./route";

const req = (body: unknown) => ({ json: async () => body }) as never;

function workspace(overrides: Record<string, unknown> = {}) {
  return {
    id: "ws-1",
    billingCustomerId: "cus_1",
    billingCheckoutSessionId: null,
    billingCheckoutSessionCreatedAt: null,
    ...overrides,
  };
}

function checkoutSession(overrides: Record<string, unknown> = {}) {
  return {
    id: "cs_new",
    status: "open",
    url: "https://checkout.example.test/new",
    metadata: { workspaceId: "ws-1", plan: "pro" },
    subscription: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  workspaceFindFirst.mockResolvedValue(workspace());
  workspaceUpdateMany.mockResolvedValue({ count: 1 });
  sessionsCreate.mockResolvedValue(checkoutSession());
  sessionsExpire.mockResolvedValue(checkoutSession({ status: "expired" }));
});

describe("POST /api/billing/checkout", () => {
  it("lets Stripe's hosted page take the promo code, with the plan and all three metered items", async () => {
    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(200);
    const args = sessionsCreate.mock.calls[0][0];
    expect(args.allow_promotion_codes).toBe(true);
    expect(args.line_items.map((i: { price: string }) => i.price)).toEqual([
      "price_pro",
      "price_ai",
      "price_rca",
      "price_detector",
    ]);
  });

  it("claims the workspace before creating the session, then publishes the session id", async () => {
    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(200);
    expect(workspaceUpdateMany).toHaveBeenCalledTimes(2);
    const claim = workspaceUpdateMany.mock.calls[0][0];
    const publish = workspaceUpdateMany.mock.calls[1][0];
    expect(claim.where).toEqual({ id: "ws-1", billingCheckoutSessionId: null });
    expect(claim.data.billingCheckoutSessionId).toMatch(/^pending:/);
    expect(claim.data.billingCheckoutSessionCreatedAt).toBeInstanceOf(Date);
    expect(publish.where).toEqual({
      id: "ws-1",
      billingCheckoutSessionId: claim.data.billingCheckoutSessionId,
    });
    expect(publish.data.billingCheckoutSessionId).toBe("cs_new");
  });

  it("sets plan metadata and a short expiry on the hosted session", async () => {
    const before = Math.floor(Date.now() / 1000);
    await POST(req({ workspaceId: "ws-1", plan: "pro" }));
    const after = Math.floor(Date.now() / 1000);

    const args = sessionsCreate.mock.calls[0][0];
    expect(args.metadata).toEqual({ workspaceId: "ws-1", plan: "pro" });
    expect(args.expires_at).toBeGreaterThanOrEqual(before + 31 * 60);
    expect(args.expires_at).toBeLessThanOrEqual(after + 31 * 60);
  });

  it("creates no Stripe session when another request wins the atomic claim", async () => {
    workspaceUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(409);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it("reuses the open checkout session when it is already for the requested plan", async () => {
    workspaceFindFirst.mockResolvedValue(workspace({ billingCheckoutSessionId: "cs_existing" }));
    sessionsRetrieve.mockResolvedValue(
      checkoutSession({
        id: "cs_existing",
        url: "https://checkout.example.test/existing",
        metadata: { workspaceId: "ws-1", plan: "pro" },
      }),
    );

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://checkout.example.test/existing" });
    expect(sessionsCreate).not.toHaveBeenCalled();
    expect(sessionsExpire).not.toHaveBeenCalled();
    expect(workspaceUpdateMany).not.toHaveBeenCalled();
  });

  it("expires an open checkout for another plan before replacing it", async () => {
    workspaceFindFirst.mockResolvedValue(workspace({ billingCheckoutSessionId: "cs_old" }));
    sessionsRetrieve.mockResolvedValue(
      checkoutSession({
        id: "cs_old",
        url: "https://checkout.example.test/old",
        metadata: { workspaceId: "ws-1", plan: "starter" },
      }),
    );

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(200);
    expect(sessionsExpire).toHaveBeenCalledWith("cs_old");
    expect(sessionsCreate).toHaveBeenCalledTimes(1);
    expect(workspaceUpdateMany.mock.calls[0][0].where.billingCheckoutSessionId).toBe("cs_old");
  });

  it("lets the old payment win when expiring a different-plan checkout races completion", async () => {
    workspaceFindFirst.mockResolvedValue(workspace({ billingCheckoutSessionId: "cs_old" }));
    sessionsRetrieve
      .mockResolvedValueOnce(
        checkoutSession({
          id: "cs_old",
          url: "https://checkout.example.test/old",
          metadata: { workspaceId: "ws-1", plan: "starter" },
        }),
      )
      .mockResolvedValueOnce(checkoutSession({ id: "cs_old", status: "complete" }));
    sessionsExpire.mockRejectedValue(new Error("cannot expire a completed session"));

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(409);
    expect(sessionsCreate).not.toHaveBeenCalled();
    expect(workspaceUpdateMany).not.toHaveBeenCalled();
  });

  it("takes over an expired checkout session", async () => {
    workspaceFindFirst.mockResolvedValue(workspace({ billingCheckoutSessionId: "cs_old" }));
    sessionsRetrieve.mockResolvedValue(
      checkoutSession({ id: "cs_old", status: "expired", url: null }),
    );

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(200);
    expect(sessionsExpire).not.toHaveBeenCalled();
    expect(sessionsCreate).toHaveBeenCalledTimes(1);
  });

  it("refuses to replace a completed checkout while its subscription can still bill", async () => {
    workspaceFindFirst.mockResolvedValue(workspace({ billingCheckoutSessionId: "cs_done" }));
    sessionsRetrieve.mockResolvedValue(
      checkoutSession({ id: "cs_done", status: "complete", subscription: "sub_live" }),
    );
    subscriptionsRetrieve.mockResolvedValue({ id: "sub_live", status: "active" });

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(409);
    expect(sessionsCreate).not.toHaveBeenCalled();
    expect(workspaceUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["canceled", "incomplete_expired"])(
    "allows a new checkout after the completed session's subscription is %s",
    async (status) => {
      workspaceFindFirst.mockResolvedValue(workspace({ billingCheckoutSessionId: "cs_done" }));
      sessionsRetrieve.mockResolvedValue(
        checkoutSession({ id: "cs_done", status: "complete", subscription: "sub_old" }),
      );
      subscriptionsRetrieve.mockResolvedValue({ id: "sub_old", status });

      const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

      expect(res.status).toBe(200);
      expect(sessionsCreate).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses to start another request while a fresh pending claim exists", async () => {
    workspaceFindFirst.mockResolvedValue(
      workspace({
        billingCheckoutSessionId: "pending:other-request",
        billingCheckoutSessionCreatedAt: new Date(),
      }),
    );

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(409);
    expect(sessionsRetrieve).not.toHaveBeenCalled();
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it("takes over a pending claim whose creator appears to have died", async () => {
    workspaceFindFirst.mockResolvedValue(
      workspace({
        billingCheckoutSessionId: "pending:dead-request",
        billingCheckoutSessionCreatedAt: new Date(Date.now() - 6 * 60 * 1000),
      }),
    );

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(200);
    expect(workspaceUpdateMany.mock.calls[0][0].where.billingCheckoutSessionId).toBe(
      "pending:dead-request",
    );
    expect(sessionsCreate).toHaveBeenCalledTimes(1);
  });

  it("expires the Stripe session when the pending claim cannot be published", async () => {
    workspaceUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 })
      .mockResolvedValueOnce({ count: 1 });

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(500);
    expect(sessionsExpire).toHaveBeenCalledWith("cs_new");
  });

  it("releases the pending claim when Stripe session creation fails", async () => {
    sessionsCreate.mockRejectedValue(new Error("boom"));

    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(500);
    expect(workspaceUpdateMany).toHaveBeenCalledTimes(2);
    const cleanup = workspaceUpdateMany.mock.calls[1][0];
    expect(cleanup.data).toEqual({
      billingCheckoutSessionId: null,
      billingCheckoutSessionCreatedAt: null,
    });
  });

  it("never pre-applies a discount, and ignores a promo code sent in the body", async () => {
    await POST(req({ workspaceId: "ws-1", plan: "starter", promoCode: "ANYTHING" }));

    const args = sessionsCreate.mock.calls[0][0];
    expect(args.discounts).toBeUndefined();
    expect(JSON.stringify(args)).not.toContain("ANYTHING");
  });

  it("still rejects an invalid plan", async () => {
    const res = await POST(req({ workspaceId: "ws-1", plan: "free" }));
    expect(res.status).toBe(400);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it("returns 500 when Stripe fails", async () => {
    sessionsCreate.mockRejectedValue(new Error("boom"));
    const res = await POST(req({ workspaceId: "ws-1", plan: "pro" }));
    expect(res.status).toBe(500);
  });
});
