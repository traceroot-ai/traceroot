import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) },
}));

const signatureHeader = { value: "t=1,v1=sig" as string | null };
vi.mock("next/headers", () => ({
  headers: async () => new Map([["stripe-signature", signatureHeader.value]]),
}));

// The plan and plan item are looked up by the real helpers, so the price env vars it reads
// must be in place before core's plan table is built.
vi.hoisted(() => {
  process.env.STRIPE_PRICE_ID_STARTER = "price_starter";
  process.env.STRIPE_PRICE_ID_PRO = "price_pro";
  process.env.STRIPE_PRICE_ID_AI_USAGE = "price_ai_usage";
  process.env.STRIPE_PRICE_ID_RCA_USAGE = "price_rca_usage";
  process.env.STRIPE_PRICE_ID_DETECTOR_USAGE = "price_detector_usage";
});

const workspaceUpdateMock = vi.fn();
const workspaceUpdateManyMock = vi.fn();
const lockWorkspaceMock = vi.fn();
const constructEventMock = vi.fn();
const subscriptionRetrieveMock = vi.fn();

// Stands in for the row lock: a transaction that selects the row waits for the one before it.
let lastLock = Promise.resolve();
async function transaction(run: (tx: unknown) => Promise<unknown>) {
  let release = () => {};
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray) => {
      expect(sql.join("?")).toContain("FOR NO KEY UPDATE");
      const previous = lastLock;
      lastLock = new Promise<void>((resolve) => (release = resolve));
      await previous;
      return lockWorkspaceMock();
    },
    workspace: { update: (...args: unknown[]) => workspaceUpdateMock(...args) },
  };
  try {
    return await run(tx);
  } finally {
    release();
  }
}

vi.mock("@traceroot/core", async () => ({
  ...(await vi.importActual<
    typeof import("../../../../../../packages/core/src/ee/billing/plans.ts")
  >("../../../../../../packages/core/src/ee/billing/plans.ts")),
  findPlanItem: (
    await vi.importActual<
      typeof import("../../../../../../packages/core/src/ee/billing/subscriptionItems.ts")
    >("../../../../../../packages/core/src/ee/billing/subscriptionItems.ts")
  ).findPlanItem,
  prisma: {
    $transaction: (run: (tx: unknown) => Promise<unknown>) => transaction(run),
    workspace: {
      update: (...args: unknown[]) => workspaceUpdateMock(...args),
      updateMany: (...args: unknown[]) => workspaceUpdateManyMock(...args),
    },
  },
  getStripeOrThrow: () => ({
    webhooks: { constructEvent: (...args: unknown[]) => constructEventMock(...args) },
    subscriptions: { retrieve: (...args: unknown[]) => subscriptionRetrieveMock(...args) },
  }),
}));

import { POST } from "./route";

/** A Prisma P2025 — the error thrown when `update` targets a row that isn't there. */
function recordNotFound(): Error & { code: string } {
  const err = new Error(
    "An operation failed because it depends on one or more records that were required but not found. Record to update not found.",
  ) as Error & { code: string };
  err.code = "P2025";
  return err;
}

function subscriptionEvent(
  type: "customer.subscription.updated" | "customer.subscription.deleted",
  workspaceId: string | undefined = "ws-gone",
  priceIds: string[] = ["price_pro"],
  status = "active",
) {
  const now = Math.floor(Date.now() / 1000);
  return {
    type,
    data: {
      object: {
        id: "sub_test123",
        customer: "cus_test123",
        status,
        metadata: workspaceId ? { workspaceId } : {},
        current_period_start: now,
        current_period_end: now + 2_592_000,
        items: { data: priceIds.map((id) => ({ price: { id } })) },
      },
    },
  };
}

function makeRequest() {
  return { text: async () => "{}" } as unknown as Parameters<typeof POST>[0];
}

beforeEach(() => {
  workspaceUpdateMock.mockReset();
  workspaceUpdateManyMock.mockReset();
  lockWorkspaceMock.mockReset();
  constructEventMock.mockReset();
  subscriptionRetrieveMock.mockReset();
  signatureHeader.value = "t=1,v1=sig";
  process.env.STRIPE_WEBHOOK_SIGNING_SECRET = "whsec_test";
  // Default: Stripe's current subscription is the one in the event.
  subscriptionRetrieveMock.mockImplementation(
    async () => constructEventMock.mock.results.at(-1)?.value.data.object,
  );
  // Default: the workspace exists.
  lockWorkspaceMock.mockResolvedValue([{ plan: "free" }]);
  workspaceUpdateMock.mockResolvedValue({ id: "ws-1" });
  workspaceUpdateManyMock.mockResolvedValue({ count: 1 });
});

describe("POST /api/billing/webhook — unknown workspace", () => {
  it("acknowledges a subscription update whose workspace no longer exists", async () => {
    constructEventMock.mockReturnValue(subscriptionEvent("customer.subscription.updated"));
    lockWorkspaceMock.mockResolvedValue([]);
    workspaceUpdateMock.mockRejectedValue(recordNotFound());

    const res = await POST(makeRequest());

    // Stripe retries anything that isn't 2xx, and this event can never succeed —
    // the workspace is gone. Retrying until Stripe disables the endpoint takes
    // all billing sync down with it.
    expect(res.status).toBe(200);
  });

  it("acknowledges a subscription deletion whose workspace no longer exists", async () => {
    constructEventMock.mockReturnValue(subscriptionEvent("customer.subscription.deleted"));
    workspaceUpdateMock.mockRejectedValue(recordNotFound());
    workspaceUpdateManyMock.mockResolvedValue({ count: 0 });

    const res = await POST(makeRequest());

    expect(res.status).toBe(200);
  });
});

describe("POST /api/billing/webhook — transient failures still retry", () => {
  it("returns 500 when the database is unreachable, so Stripe retries", async () => {
    constructEventMock.mockReturnValue(subscriptionEvent("customer.subscription.updated"));
    const dbDown = new Error("Can't reach database server at postgres:5432");
    workspaceUpdateMock.mockRejectedValue(dbDown);
    workspaceUpdateManyMock.mockRejectedValue(dbDown);

    const res = await POST(makeRequest());

    expect(res.status).toBe(500);
  });

  it("returns 500 without writing when the current subscription cannot be read", async () => {
    constructEventMock.mockReturnValue(subscriptionEvent("customer.subscription.updated"));
    subscriptionRetrieveMock.mockRejectedValue(new Error("stripe 503"));

    const res = await POST(makeRequest());

    expect(res.status).toBe(500);
    expect(workspaceUpdateMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/billing/webhook — healthy path", () => {
  it("writes the workspace's plan and billing period, then acknowledges", async () => {
    constructEventMock.mockReturnValue(
      subscriptionEvent("customer.subscription.updated", "ws-live"),
    );

    const res = await POST(makeRequest());

    expect(res.status).toBe(200);
    const write = workspaceUpdateManyMock.mock.calls[0] ?? workspaceUpdateMock.mock.calls[0];
    expect(write).toBeDefined();
    const arg = write[0] as {
      where: { id: string };
      data: { billingPlan: string; billingSubscriptionId: string; billingPeriodEnd: Date };
    };
    expect(arg.where.id).toBe("ws-live");
    expect(arg.data.billingPlan).toBe("pro");
    expect(arg.data.billingSubscriptionId).toBe("sub_test123");
    expect(arg.data.billingPeriodEnd).toBeInstanceOf(Date);
  });

  it("keeps the paid plan when the plan item comes after the metered items", async () => {
    // A downgrade schedule's phase transition keeps the metered items and
    // recreates the plan item, which then lands last (#1880).
    constructEventMock.mockReturnValue(
      subscriptionEvent("customer.subscription.updated", "ws-live", [
        "price_ai_usage",
        "price_rca_usage",
        "price_detector_usage",
        "price_pro",
      ]),
    );

    const res = await POST(makeRequest());

    expect(res.status).toBe(200);
    const write = workspaceUpdateManyMock.mock.calls[0] ?? workspaceUpdateMock.mock.calls[0];
    const arg = write[0] as { data: { billingPlan: string; billingPriceId: string } };
    expect(arg.data.billingPlan).toBe("pro");
    expect(arg.data.billingPriceId).toBe("price_pro");
  });

  it("reverts the workspace to the free plan on subscription deletion", async () => {
    constructEventMock.mockReturnValue(
      subscriptionEvent("customer.subscription.deleted", "ws-live"),
    );

    const res = await POST(makeRequest());

    expect(res.status).toBe(200);
    const write = workspaceUpdateManyMock.mock.calls[0] ?? workspaceUpdateMock.mock.calls[0];
    expect(write).toBeDefined();
    const arg = write[0] as { data: { billingPlan: string; billingSubscriptionId: null } };
    expect(arg.data.billingPlan).toBe("free");
    expect(arg.data.billingSubscriptionId).toBeNull();
  });
});

describe("POST /api/billing/webhook — payment status decides the plan (#4386)", () => {
  type Row = { billingPlan: string; billingStatus?: string };

  function store(billingPlan: string) {
    const row: Row = { billingPlan };
    lockWorkspaceMock.mockImplementation(async () => [{ plan: row.billingPlan }]);
    workspaceUpdateMock.mockImplementation(async ({ data }: { data: Partial<Row> }) =>
      Object.assign(row, data),
    );
    return row;
  }

  /**
   * Handles one event against a stored workspace and returns the row it leaves behind.
   * `current` is the subscription's status in Stripe when it differs from the event's.
   */
  async function rowAfter(
    status: string,
    { stored = "pro", priceId = "price_pro", current = status } = {},
  ) {
    const row = store(stored);
    constructEventMock.mockReturnValue(
      subscriptionEvent("customer.subscription.updated", "ws-live", [priceId], status),
    );
    subscriptionRetrieveMock.mockResolvedValue(
      subscriptionEvent("customer.subscription.updated", "ws-live", [priceId], current).data.object,
    );
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(row.billingStatus).toBe(current);
    return row;
  }

  it.each(["unpaid", "canceled", "incomplete", "incomplete_expired", "paused"])(
    "drops the workspace to free when the subscription is %s",
    async (status) => {
      expect((await rowAfter(status)).billingPlan).toBe("free");
    },
  );

  it.each(["incomplete", "unpaid"])(
    "keeps the paid plan when an old %s event arrives after payment",
    async (status) => {
      expect((await rowAfter(status, { current: "active" })).billingPlan).toBe("pro");
    },
  );

  it("drops to free when an old active event arrives after the subscription went unpaid", async () => {
    expect((await rowAfter("active", { current: "unpaid" })).billingPlan).toBe("free");
  });

  it("keeps the paid plan while past_due (dunning grace window)", async () => {
    expect((await rowAfter("past_due")).billingPlan).toBe("pro");
  });

  it("does not grant an upgrade whose payment failed", async () => {
    // Stripe is already on the Pro price, but the workspace only paid for Starter.
    expect((await rowAfter("past_due", { stored: "starter" })).billingPlan).toBe("starter");
  });

  it.each([
    { was: ["price_starter", "past_due"], now: ["price_pro", "active"], plan: "pro" },
    { was: ["price_pro", "active"], now: ["price_pro", "unpaid"], plan: "free" },
  ])("keeps the newer state when two events overlap ($now.1)", async ({ was, now, plan }) => {
    const row = store("starter");
    const [older, newer] = [was, now].map(([price, status]) =>
      subscriptionEvent("customer.subscription.updated", "ws-live", [price], status),
    );
    constructEventMock.mockReturnValueOnce(older).mockReturnValueOnce(newer);
    let answerFirst = () => {};
    subscriptionRetrieveMock
      .mockImplementationOnce(
        () => new Promise((resolve) => (answerFirst = () => resolve(older.data.object))),
      )
      .mockResolvedValue(newer.data.object);

    const handled = [POST(makeRequest()), POST(makeRequest())];
    await new Promise((resolve) => setTimeout(resolve));
    answerFirst();

    expect((await Promise.all(handled)).map((res) => res.status)).toEqual([200, 200]);
    expect(row).toMatchObject({ billingPlan: plan, billingStatus: now[1] });
  });

  it("grants the upgrade once its payment succeeds", async () => {
    expect((await rowAfter("active", { stored: "starter" })).billingPlan).toBe("pro");
  });

  it("still applies a downgrade while past_due", async () => {
    expect((await rowAfter("past_due", { priceId: "price_starter" })).billingPlan).toBe("starter");
  });

  it("acknowledges a past_due event whose workspace no longer exists", async () => {
    lockWorkspaceMock.mockResolvedValue([]);
    constructEventMock.mockReturnValue(
      subscriptionEvent("customer.subscription.updated", "ws-gone", ["price_pro"], "past_due"),
    );
    expect((await POST(makeRequest())).status).toBe(200);
  });
});

describe("POST /api/billing/webhook — signature handling is unchanged", () => {
  it("rejects a request with no stripe-signature header", async () => {
    signatureHeader.value = null;

    const res = await POST(makeRequest());

    expect(res.status).toBe(400);
  });

  it("rejects a request whose signature does not verify", async () => {
    constructEventMock.mockImplementation(() => {
      throw new Error("No signatures found matching the expected signature for payload");
    });

    const res = await POST(makeRequest());

    expect(res.status).toBe(400);
  });
});

const reconcile = vi.hoisted(() => ({
  reconcileSession: vi.fn(),
  reconcileSubscription: vi.fn(),
}));
vi.mock("@traceroot/core/settlement", () => reconcile);

it.each([
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.paid",
  "checkout.session.completed",
  "checkout.session.expired",
])("routes %s through the reservation verifier", async (type) => {
  reconcile.reconcileSession.mockReset();
  reconcile.reconcileSubscription.mockReset();
  const metadata = { promoCodeId: "offer" };
  constructEventMock.mockReturnValue({
    type,
    data: {
      object: { metadata, id: "object", subscription: "sub", subscription_details: { metadata } },
    },
  });
  const response = await POST(makeRequest());
  expect(response.status).toBe(200);
  const isCheckout = type.startsWith("checkout.");
  const handler = isCheckout ? reconcile.reconcileSession : reconcile.reconcileSubscription;
  const other = isCheckout ? reconcile.reconcileSubscription : reconcile.reconcileSession;
  expect(handler).toHaveBeenCalledTimes(1);
  expect(handler).toHaveBeenCalledWith(type === "invoice.paid" ? "sub" : "object");
  expect(other).not.toHaveBeenCalled();
  expect(workspaceUpdateManyMock).not.toHaveBeenCalled();
});
