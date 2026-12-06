import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest, NextResponse } from "next/server";
import { prisma, getSeatLimit, canAddSeat, PlanType } from "@traceroot/core";
import { requireAuth, errorResponse, successResponse } from "@/lib/auth-helpers";
import { notifyWorkspaceMember } from "@/lib/signup/membership-webhook";
import { inviteEmailIsProven } from "@/lib/invite-identity";
import { inviteStatus, pendingInvitesWhere } from "@/lib/invite-lifecycle";

type RouteParams = { params: Promise<{ inviteId: string }> };

async function handlePOST(request: NextRequest, { params }: RouteParams) {
  const { inviteId } = await params;
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const initial = await prisma.invite.findUnique({ where: { id: inviteId } });
  if (!initial) return errorResponse("Invite not found", 404);
  if (initial.email.toLowerCase() !== user.email?.toLowerCase()) {
    return errorResponse("This invite is not for your email address", 403);
  }
  if (!(await inviteEmailIsProven(user.id))) {
    return errorResponse(
      "Verify your email address with your sign-in provider, then accept this invite again.",
      403,
    );
  }

  const invite = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${initial.workspaceId} FOR UPDATE`;
    const current = await tx.invite.findUnique({
      where: { id: inviteId },
      include: {
        workspace: {
          select: {
            id: true,
            name: true,
            billingPlan: true,
            _count: { select: { members: true } },
          },
        },
      },
    });
    if (!current) return errorResponse("Invite not found", 404);
    const now = new Date();
    const status = inviteStatus(current, now);
    if (status === "EXPIRED") {
      await tx.invite.updateMany({
        where: { id: inviteId, status: "PENDING" },
        data: { status: "EXPIRED", updateTime: now },
      });
      return errorResponse("This invite has expired. Ask an admin to send a new invitation.", 410);
    }
    if (status !== "PENDING") return errorResponse("This invite is no longer pending", 409);

    const member = await tx.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId: current.workspaceId, userId: user.id } },
    });
    if (!member) {
      const plan = (current.workspace.billingPlan || PlanType.FREE) as PlanType;
      if (!canAddSeat(plan, current.workspace._count.members)) {
        return errorResponse(
          `This workspace has reached its seat limit (${getSeatLimit(plan)}). ` +
            `Ask an admin to upgrade the plan or remove a member.`,
          403,
        );
      }
    }

    const claimed = await tx.invite.updateMany({
      where: { id: inviteId, ...pendingInvitesWhere(now) },
      data: { status: "ACCEPTED", resolvedByUserId: user.id, resolvedTime: now, updateTime: now },
    });
    if (claimed.count !== 1) return errorResponse("This invite is no longer pending", 409);
    if (member) return errorResponse("You are already a member of this workspace", 409);
    await tx.workspaceMember.create({
      data: {
        id: crypto.randomUUID(),
        workspaceId: current.workspaceId,
        userId: user.id,
        role: current.role,
      },
    });
    return current;
  });
  if (invite instanceof NextResponse) return invite;
  void notifyWorkspaceMember({ userId: user.id, workspaceId: invite.workspaceId, via: "invite" });
  return successResponse({
    message: "Invite accepted",
    workspace: { id: invite.workspace.id, name: invite.workspace.name },
    role: invite.role,
  });
}
export const POST = withImpersonationPolicy(handlePOST);
