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

const userFindUnique = vi.fn();
const projectFindUnique = vi.fn();
vi.mock("@traceroot/core", () => ({
  prisma: {
    user: { findUnique: (...args: unknown[]) => userFindUnique(...args) },
    project: { findUnique: (...args: unknown[]) => projectFindUnique(...args) },
  },
}));
const verifyInternalSecret = vi.fn();
vi.mock("@/lib/auth-helpers", () => ({
  verifyInternalSecret: (...args: unknown[]) => verifyInternalSecret(...args),
}));

import { POST } from "./route";

const call = (body: unknown) =>
  POST({ json: async () => body } as unknown as Parameters<typeof POST>[0]);

beforeEach(() => {
  userFindUnique.mockReset();
  projectFindUnique.mockReset();
  verifyInternalSecret.mockReset().mockReturnValue(true);
});

describe("POST /api/internal/user-identity", () => {
  it("names the user", async () => {
    userFindUnique.mockResolvedValue({ name: "Ada", email: "ada@example.com" });
    const res = await call({ userId: "u1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ valid: true, name: "Ada", email: "ada@example.com" });
    expect(userFindUnique).toHaveBeenCalledWith({
      where: { id: "u1" },
      select: { name: true, email: true },
    });
  });

  it("names the project when the caller names one", async () => {
    userFindUnique.mockResolvedValue({ name: "Ada", email: "ada@example.com" });
    projectFindUnique.mockResolvedValue({ name: "Checkout agent" });
    const res = await call({ userId: "u1", projectId: "p1" });
    expect(await res.json()).toEqual({
      valid: true,
      name: "Ada",
      email: "ada@example.com",
      projectName: "Checkout agent",
    });
    expect(projectFindUnique).toHaveBeenCalledWith({
      where: { id: "p1", deleteTime: null },
      select: { name: true },
    });
  });

  it("answers a null project name for a project that does not exist or was deleted", async () => {
    userFindUnique.mockResolvedValue({ name: "Ada", email: "ada@example.com" });
    projectFindUnique.mockResolvedValue(null);
    const res = await call({ userId: "u1", projectId: "gone" });
    expect((await res.json()).projectName).toBeNull();
  });

  it("looks up no project when the caller names none", async () => {
    userFindUnique.mockResolvedValue({ name: "Ada", email: "ada@example.com" });
    await call({ userId: "u1" });
    expect(projectFindUnique).not.toHaveBeenCalled();
  });

  it("is a 401 for a user that no longer exists", async () => {
    userFindUnique.mockResolvedValue(null);
    expect((await call({ userId: "gone" })).status).toBe(401);
  });

  it("refuses a caller without the internal secret before any lookup", async () => {
    verifyInternalSecret.mockReturnValue(false);
    expect((await call({ userId: "u1" })).status).toBe(401);
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it("is a 400 for a body that is not JSON", async () => {
    const res = await POST({
      json: async () => {
        throw new SyntaxError("Unexpected token");
      },
    } as unknown as Parameters<typeof POST>[0]);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid JSON" });
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it("is a 400 without a user id", async () => {
    expect((await call({})).status).toBe(400);
  });
});
