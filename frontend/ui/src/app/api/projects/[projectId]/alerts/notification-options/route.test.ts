import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  access: vi.fn(),
  user: vi.fn(),
  project: vi.fn(),
}));
vi.mock("@/lib/support/route-guard", () => ({ withImpersonationPolicy: (fn: unknown) => fn }));
vi.mock("@/lib/auth-helpers", () => ({
  requireAuth: mocks.auth,
  requireProjectAccess: mocks.access,
  successResponse: (data: unknown) => NextResponse.json(data),
}));
vi.mock("@traceroot/core", async (original) => ({
  ...(await original<typeof import("@traceroot/core")>()),
  prisma: { user: { findUnique: mocks.user }, project: { findUnique: mocks.project } },
}));

import { GET } from "./route";
const request = () =>
  GET({} as Parameters<typeof GET>[0], { params: Promise.resolve({ projectId: "project" }) });
beforeEach(() => {
  mocks.auth.mockResolvedValue({ user: { id: "u" } });
  mocks.access.mockResolvedValue({
    project: { workspaceId: "w" },
    membership: { workspaceId: "w", role: "MEMBER" },
  });
  mocks.user.mockResolvedValue({ email: "ada@example.com" });
  mocks.project.mockResolvedValue({
    alertConfig: { slackChannelId: "project-room", slackChannelName: "on-call" },
    workspace: {
      billingPlan: "enterprise",
      slackIntegration: {
        teamName: "Demo",
        channelName: "general",
        channelId: "workspace-room",
        botToken: "encrypted-token",
      },
    },
  });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});
describe("alert notification options", () => {
  it("only exposes the effective channel metadata and the current user's eligible email", async () => {
    vi.stubEnv("TRACEROOT_SMTP_URL", "smtp://localhost");
    const result = await (await request()).json();
    expect(result).toEqual({
      userId: "u",
      workspaceId: "w",
      emailAvailable: true,
      defaultEmail: "ada@example.com",
      slack: {
        available: true,
        entitled: true,
        connected: true,
        teamName: "Demo",
        channelName: "on-call",
        canManage: false,
      },
    });
    expect(mocks.user).toHaveBeenCalledWith({
      where: {
        id: "u",
        OR: [
          { accounts: { none: {} } },
          { accounts: { some: { providerId: { not: "agentid" } } } },
        ],
      },
      select: { email: true },
    });
    expect(mocks.project).toHaveBeenCalledWith({
      where: { id: "project", deleteTime: null },
      select: {
        alertConfig: { select: { slackChannelId: true, slackChannelName: true } },
        workspace: {
          select: {
            billingPlan: true,
            slackIntegration: {
              select: { channelId: true, channelName: true, teamName: true, botToken: true },
            },
          },
        },
      },
    });
  });
  it("returns an empty default for an ineligible account and reports missing SMTP", async () => {
    vi.stubEnv("TRACEROOT_SMTP_URL", "");
    mocks.user.mockResolvedValue(null);
    expect(await (await request()).json()).toMatchObject({
      defaultEmail: null,
      emailAvailable: false,
    });
  });
  it.each([
    ["VIEWER", "ordinary"],
    ["VIEWER", "demo"],
    ["MEMBER", "demo"],
  ])(
    "returns read-only access for %s in %s without looking up recipients or integrations",
    async (role, workspaceId) => {
      vi.stubEnv("DEMO_WORKSPACE_ID", "demo");
      mocks.access.mockResolvedValue({
        project: { workspaceId },
        membership: { role, workspaceId },
      });
      expect(await (await request()).json()).toEqual({ readOnly: true });
      expect(mocks.user).not.toHaveBeenCalled();
      expect(mocks.project).not.toHaveBeenCalled();
    },
  );
  it("checks project membership before reading settings", async () => {
    mocks.access.mockResolvedValue({ error: new Response(null, { status: 403 }) });
    expect((await request()).status).toBe(403);
    expect(mocks.user).not.toHaveBeenCalled();
    expect(mocks.project).not.toHaveBeenCalled();
  });
});
