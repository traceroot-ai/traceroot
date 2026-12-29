import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: { json: (body: unknown, init?: { status?: number }) => Response.json(body, init) },
}));
vi.mock("@/lib/support/route-guard", () => ({ withImpersonationPolicy: (h: unknown) => h }));
vi.mock("@/lib/request-session", () => ({
  getRequestSession: async () => ({ user: { id: "user-1" } }),
}));
vi.mock("@/lib/demo-workspace", () => ({
  DEMO_VIEWER_FORBIDDEN: "forbidden",
  isDemoViewer: () => false,
}));

vi.hoisted(() => {
  process.env.STRIPE_PRICE_ID_STARTER = "price_starter";
  process.env.STRIPE_PRICE_ID_PRO = "price_pro";
  process.env.STRIPE_PRICE_ID_AI_USAGE = "price_ai_usage";
  process.env.STRIPE_PRICE_ID_RCA_USAGE = "price_rca_usage";
  process.env.STRIPE_PRICE_ID_DETECTOR_USAGE = "price_detector_usage";
});

const m = vi.hoisted(() => ({
  subRetrieve: vi.fn(),
  schedRetrieve: vi.fn(),
  findFirst: vi.fn(),
}));

vi.mock("@traceroot/core", async () => {
  const base = "../../../../../../packages/core/src/ee/billing/";
  const plans = await vi.importActual<
    typeof import("../../../../../../packages/core/src/ee/billing/plans.ts")
  >(`${base}plans.ts`);
  const items = await vi.importActual<
    typeof import("../../../../../../packages/core/src/ee/billing/subscriptionItems.ts")
  >(`${base}subscriptionItems.ts`);
  return {
    mapPriceIdToPlan: plans.mapPriceIdToPlan,
    findPlanItem: items.findPlanItem,
    prisma: { workspace: { findFirst: m.findFirst } },
    getStripeOrThrow: () => ({
      subscriptions: { retrieve: m.subRetrieve },
      subscriptionSchedules: { retrieve: m.schedRetrieve },
    }),
  };
});

import { GET } from "./route";

const NOW = Math.floor(Date.now() / 1000);
const NEXT_PHASE_START = NOW + 86_400;

function makeRequest(workspaceId = "ws-1") {
  return {
    url: `http://localhost/api/billing/subscription-info?workspaceId=${workspaceId}`,
  } as unknown as Parameters<typeof GET>[0];
}

function setupScheduledDowngrade(phaseItems: unknown[]) {
  m.findFirst.mockImplementation(async (query: unknown) => {
    expect(query).toEqual({
      where: { id: "ws-1", members: { some: { userId: "user-1" } } },
      include: { members: { where: { userId: "user-1" }, select: { role: true } } },
    });
    return {
      id: "ws-1",
      billingSubscriptionId: "sub_1",
      members: [{ role: "ADMIN" }],
    };
  });
  m.subRetrieve.mockResolvedValue({
    id: "sub_1",
    cancel_at: null,
    cancel_at_period_end: false,
    current_period_start: NOW - 86_400,
    current_period_end: NEXT_PHASE_START,
    schedule: { id: "sub_sched_1", status: "active" },
  });
  m.schedRetrieve.mockResolvedValue({
    id: "sub_sched_1",
    phases: [
      { start_date: NOW - 86_400, items: [{ price: "price_pro" }] },
      { start_date: NEXT_PHASE_START, items: phaseItems },
    ],
  });
}

beforeEach(() => {
  m.subRetrieve.mockReset();
  m.schedRetrieve.mockReset();
  m.findFirst.mockReset();
});

describe("GET /api/billing/subscription-info scheduledChange", () => {
  it("finds the plan item when metered prices precede it", async () => {
    setupScheduledDowngrade([
      { price: "price_ai_usage" },
      { price: "price_rca_usage" },
      { price: "price_detector_usage" },
      { price: "price_starter" },
    ]);

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scheduledChange).toEqual({
      switchAt: new Date(NEXT_PHASE_START * 1000).toISOString(),
      newPlan: "starter",
    });
  });

  it("handles expanded Stripe Price objects in phase items", async () => {
    setupScheduledDowngrade([
      { price: { id: "price_ai_usage" } },
      { price: { id: "price_starter" } },
    ]);

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scheduledChange).toEqual({
      switchAt: new Date(NEXT_PHASE_START * 1000).toISOString(),
      newPlan: "starter",
    });
  });

  it("still works when the plan item is first", async () => {
    setupScheduledDowngrade([{ price: "price_starter" }, { price: "price_ai_usage" }]);

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scheduledChange).toEqual({
      switchAt: new Date(NEXT_PHASE_START * 1000).toISOString(),
      newPlan: "starter",
    });
  });

  it("ignores phase items without a usable price ID", async () => {
    setupScheduledDowngrade([
      { price: "" },
      { price: null },
      { price: {} },
      { price: "price_starter" },
    ]);

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scheduledChange).toEqual({
      switchAt: new Date(NEXT_PHASE_START * 1000).toISOString(),
      newPlan: "starter",
    });
  });

  it("omits scheduledChange when all phase items lack a usable price ID", async () => {
    setupScheduledDowngrade([{ price: "" }, { price: null }, { price: {} }]);

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scheduledChange).toBeNull();
  });

  it("omits scheduledChange when next phase has only metered items", async () => {
    setupScheduledDowngrade([{ price: "price_ai_usage" }, { price: "price_rca_usage" }]);

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scheduledChange).toBeNull();
  });

  it("omits scheduledChange when next phase has an empty items list", async () => {
    setupScheduledDowngrade([]);

    const res = await GET(makeRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.scheduledChange).toBeNull();
  });
});
