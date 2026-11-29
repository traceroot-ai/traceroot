import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest, NextResponse } from "next/server";
import { prisma, Role } from "@traceroot/core";
import { requireAuth, requireWorkspaceMembership, errorResponse } from "@/lib/auth-helpers";
import { inviteStatus, pendingInvitesWhere } from "@/lib/invite-lifecycle";

type RouteParams = { params: Promise<{ workspaceId: string; inviteId: string }> };

async function handleDELETE(request: NextRequest, { params }: RouteParams) {
  const { workspaceId, inviteId } = await params;
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;
  const membershipResult = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membershipResult.error) return membershipResult.error;

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
    const invite = await tx.invite.findFirst({ where: { id: inviteId, workspaceId } });
    if (!invite) return errorResponse("Invite not found", 404);
    const now = new Date();
    const status = inviteStatus(invite, now);
    if (status === "ACCEPTED") return errorResponse("This invite has already been accepted", 409);
    if (status === "EXPIRED") {
      await tx.invite.updateMany({
        where: { id: inviteId, status: "PENDING" },
        data: { status: "EXPIRED", updateTime: now },
      });
      return errorResponse("This invite has expired", 410);
    }
    await tx.invite.updateMany({
      where: { id: inviteId, workspaceId, ...pendingInvitesWhere(now) },
      data: { status: "REVOKED", resolvedByUserId: user.id, resolvedTime: now, updateTime: now },
    });
    return NextResponse.json({ deleted: true });
  });
}
export const DELETE = withImpersonationPolicy(handleDELETE);
