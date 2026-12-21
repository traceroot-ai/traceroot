import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) },
}));

// Business-handler unit tests isolate the shared policy (covered in support/route-guard.test.ts and E2E).
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));

const getSessionMock = vi.fn();
vi.mock("@/lib/request-session", () => ({
  getRequestSession: (...args: unknown[]) => getSessionMock(...args),
}));

vi.hoisted(() => {
  process.env.STRIPE_PRICE_ID_STARTER = "price_starter";
  process.env.STRIPE_PRICE_ID_PRO = "price_pro";
  process.env.STRIPE_PRICE_ID_AI_USAGE = "price_ai";
  process.env.STRIPE_PRICE_ID_RCA_USAGE = "price_rca";
  process.env.STRIPE_PRICE_ID_DETECTOR_USAGE = "price_detector";
  process.env.BETTER_AUTH_URL = "http://localhost:3000";
});

const workspaceFindFirstMock = vi.fn();
const workspaceUpdateMock = vi.fn();
const subscriptionsListMock = vi.fn();
const customersCreateMock = vi.fn();
const checkoutCreateMock = vi.fn();

// Like Stripe's list result: `data` is only the first page (limit 100), and
// iterating the result follows every page.
function stripeList<T>(items: T[]) {
  return {
    data: items.slice(0, 100),
    has_more: items.length > 100,
    async *[Symbol.asyncIterator]() {
      yield* items;
    },
  };
}

vi.mock("@traceroot/core", async () => ({
  ...(await vi.importActual<
    typeof import("../../../../../../packages/core/src/ee/billing/plans.ts")
  >("../../../../../../packages/core/src/ee/billing/plans.ts")),
  ...(await vi.importActual<
    typeof import("../../../../../../packages/core/src/ee/billing/subscriptionItems.ts")
  >("../../../../../../packages/core/src/ee/billing/subscriptionItems.ts")),
  prisma: {
    workspace: {
      findFirst: (...args: unknown[]) => workspaceFindFirstMock(...args),
      update: (...args: unknown[]) => workspaceUpdateMock(...args),
    },
  },
  getStripeOrThrow: () => ({
    subscriptions: {
      list: (...args: unknown[]) => stripeList(subscriptionsListMock(...args)),
    },
    customers: {
      create: (...args: unknown[]) => customersCreateMock(...args),
    },
    checkout: {
      sessions: {
        create: (...args: unknown[]) => checkoutCreateMock(...args),
      },
    },
  }),
}));

import { POST } from "./route";

function makeRequest(body: unknown = { workspaceId: "ws-1", plan: "pro" }) {
  return { json: async () => body } as unknown as Parameters<typeof POST>[0];
}

function workspace(overrides: Record<string, unknown> = {}) {
  return { id: "ws-1", billingCustomerId: "cus_1", billingSubscriptionId: null, ...overrides };
}

beforeEach(() => {
  getSessionMock.mockReset();
  workspaceFindFirstMock.mockReset();
  workspaceUpdateMock.mockReset();
  subscriptionsListMock.mockReset();
  customersCreateMock.mockReset();
  checkoutCreateMock.mockReset();

  // better-auth's shape: the route is wrapped in withImpersonationPolicy, which
  // reads session.session to decide whether this is a staff impersonation.
  getSessionMock.mockResolvedValue({
    user: { id: "user-1", email: "a@example.com" },
    session: { id: "session-1" },
  });
  subscriptionsListMock.mockReturnValue([]);
  checkoutCreateMock.mockResolvedValue({ url: "https://checkout.stripe.test/session" });
  workspaceUpdateMock.mockResolvedValue({});
});

describe("POST /api/billing/checkout — existing subscription", () => {
  it("refuses a workspace that already has a stored subscription", async () => {
    workspaceFindFirstMock.mockResolvedValue(
      workspace({ billingCustomerId: null, billingSubscriptionId: "sub_1" }),
    );

    const res = await POST(makeRequest());

    expect(res.status).toBe(409);
    expect(checkoutCreateMock).not.toHaveBeenCalled();
  });

  it("lets Stripe decide when the row still names a subscription that has ended", async () => {
    // The cancellation webhook was missed, so the row still carries the id.
    workspaceFindFirstMock.mockResolvedValue(workspace({ billingSubscriptionId: "sub_old" }));
    subscriptionsListMock.mockReturnValue([{ id: "sub_old", status: "canceled" }]);

    const res = await POST(makeRequest());

    expect(res.status).toBe(200);
    expect(checkoutCreateMock).toHaveBeenCalledTimes(1);
  });

  it("refuses when Stripe has a live subscription the workspace row has not caught up with", async () => {
    workspaceFindFirstMock.mockResolvedValue(workspace());
    subscriptionsListMock.mockReturnValue([{ id: "sub_1", status: "active" }]);

    const res = await POST(makeRequest());

    expect(res.status).toBe(409);
    expect(subscriptionsListMock).toHaveBeenCalledWith(
      expect.objectContaining({ customer: "cus_1" }),
    );
    expect(checkoutCreateMock).not.toHaveBeenCalled();
  });

  it.each(["incomplete", "paused"])("refuses while a subscription is %s", async (status) => {
    // Neither status bills right now, but neither is terminal: the first settles into
    // active and the second can be resumed, so a second checkout would bill twice.
    workspaceFindFirstMock.mockResolvedValue(workspace());
    subscriptionsListMock.mockReturnValue([{ id: "sub_1", status }]);

    const res = await POST(makeRequest());

    expect(res.status).toBe(409);
    expect(checkoutCreateMock).not.toHaveBeenCalled();
  });

  it("finds a live subscription on a later page, past the first 100", async () => {
    workspaceFindFirstMock.mockResolvedValue(workspace());
    subscriptionsListMock.mockReturnValue([
      ...Array.from({ length: 150 }, (_, i) => ({ id: `sub_old_${i}`, status: "canceled" })),
      { id: "sub_live", status: "active" },
    ]);

    const res = await POST(makeRequest());

    expect(res.status).toBe(409);
    expect(checkoutCreateMock).not.toHaveBeenCalled();
  });

  it("opens checkout when the customer's only subscriptions have ended", async () => {
    workspaceFindFirstMock.mockResolvedValue(workspace());
    subscriptionsListMock.mockReturnValue([
      { id: "sub_old", status: "canceled" },
      { id: "sub_abandoned", status: "incomplete_expired" },
    ]);

    const res = await POST(makeRequest());

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.test/session" });
    expect(checkoutCreateMock).toHaveBeenCalledTimes(1);
  });

  it("opens checkout for a workspace that has never been a Stripe customer", async () => {
    workspaceFindFirstMock.mockResolvedValue(workspace({ billingCustomerId: null }));
    customersCreateMock.mockResolvedValue({ id: "cus_new" });

    const res = await POST(makeRequest());

    expect(res.status).toBe(200);
    expect(workspaceUpdateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { billingCustomerId: "cus_new" },
    });
    // A new customer has no subscriptions to list.
    expect(subscriptionsListMock).not.toHaveBeenCalled();
    expect(checkoutCreateMock).toHaveBeenCalledWith(
      expect.objectContaining({ customer: "cus_new" }),
    );
  });
});

describe("POST /api/billing/checkout — session", () => {
  beforeEach(() => {
    workspaceFindFirstMock.mockResolvedValue(workspace());
  });

  it("lets Stripe's hosted page take the promo code, with the plan and all three metered items", async () => {
    const res = await POST(makeRequest({ workspaceId: "ws-1", plan: "pro" }));

    expect(res.status).toBe(200);
    const args = checkoutCreateMock.mock.calls[0][0];
    expect(args.allow_promotion_codes).toBe(true);
    expect(args.line_items.map((i: { price: string }) => i.price)).toEqual([
      "price_pro",
      "price_ai",
      "price_rca",
      "price_detector",
    ]);
  });

  it("never pre-applies a discount, and ignores a promo code sent in the body", async () => {
    await POST(makeRequest({ workspaceId: "ws-1", plan: "starter", promoCode: "ANYTHING" }));

    const args = checkoutCreateMock.mock.calls[0][0];
    expect(args.discounts).toBeUndefined();
    expect(JSON.stringify(args)).not.toContain("ANYTHING");
  });

  it("still rejects an invalid plan", async () => {
    const res = await POST(makeRequest({ workspaceId: "ws-1", plan: "free" }));
    expect(res.status).toBe(400);
    expect(checkoutCreateMock).not.toHaveBeenCalled();
  });

  it("returns 500 when Stripe fails", async () => {
    checkoutCreateMock.mockRejectedValue(new Error("boom"));
    const res = await POST(makeRequest({ workspaceId: "ws-1", plan: "pro" }));
    expect(res.status).toBe(500);
  });
});

describe("POST /api/billing/checkout — body validation", () => {
  it("returns 400 on malformed JSON, without touching the workspace", async () => {
    const res = await POST({
      json: async () => {
        throw new SyntaxError("bad");
      },
    } as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(400);
    expect(workspaceFindFirstMock).not.toHaveBeenCalled();
  });

  it("returns 400 when workspaceId is missing, instead of matching an arbitrary workspace", async () => {
    const res = await POST(makeRequest({ plan: "pro" }));
    expect(res.status).toBe(400);
    expect(workspaceFindFirstMock).not.toHaveBeenCalled();
  });

  it("returns 400 when workspaceId is blank", async () => {
    const res = await POST(makeRequest({ workspaceId: "   ", plan: "pro" }));
    expect(res.status).toBe(400);
    expect(workspaceFindFirstMock).not.toHaveBeenCalled();
  });
});
