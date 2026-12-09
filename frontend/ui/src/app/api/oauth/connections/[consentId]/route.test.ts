import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/server", () => ({
  NextRequest: class {},
  NextResponse: {
    json: (data: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => data,
    }),
  },
}));

const findFirst = vi.fn();
const deleteConsents = vi.fn();
const deleteAccess = vi.fn();
const deleteRefresh = vi.fn();
vi.mock("@traceroot/core", () => ({
  prisma: {
    oauthConsent: {
      findFirst: (...a: unknown[]) => findFirst(...a),
      deleteMany: (...a: unknown[]) => deleteConsents(...a),
    },
    oauthAccessToken: { deleteMany: (...a: unknown[]) => deleteAccess(...a) },
    oauthRefreshToken: { deleteMany: (...a: unknown[]) => deleteRefresh(...a) },
    $transaction: async (ops: unknown[]) => ops,
  },
}));
vi.mock("@/lib/support/route-guard", () => ({
  withImpersonationPolicy: (handler: unknown) => handler,
}));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: async () => ({ user: { id: "u1" } }),
  errorResponse: (message: string, status: number) => ({ status, json: async () => ({ message }) }),
}));

import { DELETE } from "./route";

const call = (consentId: string) =>
  (DELETE as unknown as (r: unknown, c: unknown) => Promise<{ status: number }>)(
    {},
    { params: Promise.resolve({ consentId }) },
  );

beforeEach(() => {
  for (const m of [findFirst, deleteConsents, deleteAccess, deleteRefresh]) m.mockReset();
  findFirst.mockResolvedValue({ id: "consent-1", clientId: "c1", referenceId: "p1" });
});

describe("DELETE /api/oauth/connections/[consentId]", () => {
  it("removes every consent and token the user gave this assistant for this project", async () => {
    const res = await call("consent-1");

    expect(res.status).toBe(200);
    const scope = { where: { userId: "u1", clientId: "c1", referenceId: "p1" } };
    expect(deleteConsents).toHaveBeenCalledWith(scope);
    expect(deleteAccess).toHaveBeenCalledWith(scope);
    expect(deleteRefresh).toHaveBeenCalledWith(scope);
  });

  it("only finds the signed-in user's own connection", async () => {
    findFirst.mockResolvedValue(null);

    const res = await call("someone-elses");

    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "someone-elses", userId: "u1" } }),
    );
    expect(res.status).toBe(404);
    expect(deleteConsents).not.toHaveBeenCalled();
  });
});
