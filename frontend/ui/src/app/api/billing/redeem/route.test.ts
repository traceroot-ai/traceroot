import { afterEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
const redeem = vi.hoisted(() => vi.fn());
vi.mock("@traceroot/core/redeem", () => ({ redeem, OfferError: class extends Error {} }));
vi.mock("@traceroot/core", () => ({ isBillingEnabled: () => true }));
vi.mock("@/lib/support/route-guard", () => ({ withImpersonationPolicy: (fn: unknown) => fn }));
vi.mock("@/lib/request-session", () => ({ getRequestSession: () => ({ user: { id: "admin" } }) }));
import { POST } from "./route";
afterEach(() => vi.unstubAllEnvs());
async function send(extra = {}, origin = "https://example.org", baseUrl = "https://example.org") {
  vi.stubEnv("BETTER_AUTH_URL", baseUrl);
  return POST(
    new NextRequest("https://example.org/api/billing/redeem", {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify({
        action: "preview",
        workspaceId: "workspace",
        code: "private",
        ...extra,
      }),
    }),
  );
}
it("rejects forged requests before lookup and keeps provider errors private", async () => {
  expect((await send({}, "https://other.example")).status).toBe(403);
  expect((await send({}, "https://example.org", "not-a-url")).status).toBe(403);
  for (const extra of [
    { plan: "pro" },
    { userId: "owner" },
    { coupon: "other" },
    { returnUrl: "/" },
  ])
    expect((await send(extra)).status).toBe(400);
  expect(redeem).not.toHaveBeenCalled();
  redeem.mockResolvedValueOnce({ eligible: true });
  expect((await send({}, "http://localhost:3000", "")).status).toBe(200);
  redeem.mockRejectedValueOnce(new Error("private"));
  const response = await send({}, "https://example.org", "https://example.org/");
  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.text()).not.toContain("private");
});
