import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  retrieveSubscription: vi.fn(),
  retrieveSchedule: vi.fn(),
}));

vi.hoisted(() => {
  process.env.STRIPE_PRICE_ID_AI_USAGE = "price_metered";
});

vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("@/lib/request-session", () => ({
  getRequestSession: async () => ({ user: { id: "user_1" } }),
}));
vi.mock("@/lib/demo-workspace", () => ({
  DEMO_VIEWER_FORBIDDEN: "forbidden",
  isDemoViewer: () => false,
}));
vi.mock("@traceroot/core", async () => ({
  // The real helper, so the test covers how the route calls it.
  findPlanItem: (
    await vi.importActual<
      typeof import("../../../../../../packages/core/src/ee/billing/subscriptionItems.ts")
    >("../../../../../../packages/core/src/ee/billing/subscriptionItems.ts")
  ).findPlanItem,
  prisma: {
    workspace: {
      findFirst: async () => ({ id: "ws_1", members: [], billingSubscriptionId: "sub_1" }),
    },
  },
  getStripeOrThrow: () => ({
    subscriptions: { retrieve: mocks.retrieveSubscription },
    subscriptionSchedules: { retrieve: mocks.retrieveSchedule },
  }),
  mapPriceIdToPlan: (id: string) => (id === "price_starter" ? "starter" : "free"),
}));

import { GET } from "./route";

async function scheduledChange(prices: unknown[]) {
  const start = Math.floor(Date.now() / 1000) + 3600;
  mocks.retrieveSchedule.mockResolvedValue({
    phases: [{ start_date: start, items: prices.map((price) => ({ price })) }],
  });
  const url = "http://localhost/api/billing/subscription-info?workspaceId=ws_1";
  const response = await GET(new Request(url) as NextRequest);
  return (await response.json()).scheduledChange;
}

describe("GET subscription-info scheduled change", () => {
  beforeEach(() => {
    mocks.retrieveSubscription.mockResolvedValue({
      schedule: { id: "sched_1", status: "active" },
      current_period_start: 0,
      current_period_end: 0,
    });
  });

  it("ignores a metered price listed first", async () => {
    const change = await scheduledChange(["price_metered", "price_starter"]);
    expect(change.newPlan).toBe("starter");
  });

  it("reads an expanded price object", async () => {
    const change = await scheduledChange([{ id: "price_starter" }]);
    expect(change.newPlan).toBe("starter");
  });

  it("reports no change when there is no plan item", async () => {
    expect(await scheduledChange(["price_metered"])).toBeNull();
  });
});
