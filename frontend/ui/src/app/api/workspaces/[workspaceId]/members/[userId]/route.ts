import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma, Role, RoleSchema } from "@traceroot/core";
import {
  requireAuth,
  requireWorkspaceMembership,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";

const updateRoleSchema = z.object({
  role: RoleSchema,
});

type RouteParams = { params: Promise<{ workspaceId: string; userId: string }> };

// Serializes admin changes. The caller may have lost the role while waiting for the lock.
async function lockAndRecheckAdmin(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
  const caller = await tx.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: { role: true },
  });
  return caller?.role === Role.ADMIN;
}

// PUT /api/workspaces/[workspaceId]/members/[userId] - Update member role (ADMIN+)
async function handlePUT(request: NextRequest, { params }: RouteParams) {
  const { workspaceId, userId: targetUserId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const membershipResult = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membershipResult.error) return membershipResult.error;
  const { membership: callerMembership } = membershipResult;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON", 400);
  }

  const result = updateRoleSchema.safeParse(body);
  if (!result.success) {
    return errorResponse(result.error.issues[0].message, 400);
  }

  const { role: newRole } = result.data;

  const outcome = await prisma.$transaction(async (tx) => {
    if (!(await lockAndRecheckAdmin(tx, workspaceId, user.id))) {
      return { error: errorResponse("Requires ADMIN role or higher", 403) };
    }

    // Get target membership
    const targetMembership = await tx.workspaceMember.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId,
          userId: targetUserId,
        },
      },
    });

    if (!targetMembership) {
      return { error: errorResponse("Member not found", 404) };
    }

    // Cannot demote yourself from ADMIN if you're the last admin
    if (
      user.id === targetUserId &&
      targetMembership.role === Role.ADMIN &&
      newRole !== Role.ADMIN
    ) {
      const adminCount = await tx.workspaceMember.count({
        where: {
          workspaceId,
          role: Role.ADMIN,
        },
      });

      if (adminCount <= 1) {
        return {
          error: errorResponse("Cannot demote the last admin. Promote another member first.", 400),
        };
      }
    }

    const updated = await tx.workspaceMember.update({
      where: { id: targetMembership.id },
      data: {
        role: newRole,
        updateTime: new Date(),
      },
      include: {
        user: {
          select: { id: true, email: true, name: true },
        },
      },
    });

    return { updated };
  });

  if (outcome.error) return outcome.error;
  const { updated } = outcome;

  return successResponse({
    id: updated.id,
    user_id: updated.user.id,
    email: updated.user.email,
    name: updated.user.name,
    role: updated.role,
    update_time: updated.updateTime,
  });
}

// DELETE /api/workspaces/[workspaceId]/members/[userId] - Remove member (ADMIN+)
async function handleDELETE(request: NextRequest, { params }: RouteParams) {
  const { workspaceId, userId: targetUserId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const membershipResult = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membershipResult.error) return membershipResult.error;
  const { membership: callerMembership } = membershipResult;

  const error = await prisma.$transaction(async (tx) => {
    if (!(await lockAndRecheckAdmin(tx, workspaceId, user.id))) {
      return errorResponse("Requires ADMIN role or higher", 403);
    }

    // Get target membership
    const targetMembership = await tx.workspaceMember.findUnique({
      where: {
        workspaceId_userId: {
          workspaceId,
          userId: targetUserId,
        },
      },
    });

    if (!targetMembership) {
      return errorResponse("Member not found", 404);
    }

    // Cannot remove yourself if you're the last admin
    if (user.id === targetUserId && targetMembership.role === Role.ADMIN) {
      const adminCount = await tx.workspaceMember.count({
        where: {
          workspaceId,
          role: Role.ADMIN,
        },
      });

      if (adminCount <= 1) {
        return errorResponse("Cannot leave as the last admin. Promote another member first.", 400);
      }
    }

    await tx.workspaceMember.delete({
      where: { id: targetMembership.id },
    });

    return null;
  });

  if (error) return error;

  return NextResponse.json({ deleted: true }, { status: 200 });
}
export const PUT = withImpersonationPolicy(handlePUT);
export const DELETE = withImpersonationPolicy(handleDELETE);
