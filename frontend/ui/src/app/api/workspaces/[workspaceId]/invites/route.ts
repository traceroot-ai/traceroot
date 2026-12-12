import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma, Role, RoleSchema, getSeatLimit, canAddSeat, PlanType } from "@traceroot/core";
import {
  requireAuth,
  requireWorkspaceMembership,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { sendInviteEmail } from "@/lib/email";
import { pendingInvitesWhere, serializeInvite } from "@/lib/invite-lifecycle";

const createInviteSchema = z.object({
  email: z.string().email("Invalid email"),
  role: RoleSchema,
});

const HISTORY_PAGE_SIZE = 100;
const inviterSelect = { id: true, email: true, name: true };
type RouteParams = { params: Promise<{ workspaceId: string }> };

// GET /api/workspaces/[workspaceId]/invites - Pending invites, or history for admins.
async function handleGET(request: NextRequest, { params }: RouteParams) {
  const { workspaceId } = await params;
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;
  const membershipResult = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membershipResult.error) return membershipResult.error;

  const now = new Date();
  const history = request.nextUrl.searchParams.get("include_history") === "true";
  const cursor = history ? request.nextUrl.searchParams.get("cursor") : null;
  if (cursor && !(await prisma.invite.findFirst({ where: { id: cursor, workspaceId } }))) {
    return errorResponse("Invalid cursor", 400);
  }
  const invites = await prisma.invite.findMany({
    where: { workspaceId, ...(history ? {} : pendingInvitesWhere(now)) },
    include: { invitedBy: { select: inviterSelect } },
    orderBy: [{ createTime: "desc" }, { id: "desc" }],
    ...(history ? { take: HISTORY_PAGE_SIZE + 1 } : {}),
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const hasMore = history && invites.length > HISTORY_PAGE_SIZE;
  const page = hasMore ? invites.slice(0, HISTORY_PAGE_SIZE) : invites;
  return successResponse({
    invites: page.map((invite) => serializeInvite(invite, now)),
    ...(history ? { next_cursor: hasMore ? page[page.length - 1].id : null } : {}),
  });
}

// POST /api/workspaces/[workspaceId]/invites - Issue a fresh grant, replacing any pending one.
async function handlePOST(request: NextRequest, { params }: RouteParams) {
  const { workspaceId } = await params;
  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;
  const membershipResult = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membershipResult.error) return membershipResult.error;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON", 400);
  }
  const result = createInviteSchema.safeParse(body);
  if (!result.success) return errorResponse(result.error.issues[0].message, 400);
  const { email, role } = result.data;
  const normalizedEmail = email.toLowerCase();

  const invite = await prisma.$transaction(async (tx) => {
    // Issuance and acceptance serialize on the same workspace, including seat reservations.
    await tx.$queryRaw`SELECT id FROM workspaces WHERE id = ${workspaceId} FOR UPDATE`;
    const now = new Date();
    const existingUser = await tx.user.findUnique({ where: { email: normalizedEmail } });
    if (existingUser) {
      const member = await tx.workspaceMember.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: existingUser.id } },
      });
      if (member) return errorResponse("User is already a member of this workspace", 409);
    }

    const workspace = await tx.workspace.findUnique({
      where: { id: workspaceId },
      include: {
        _count: {
          select: {
            members: true,
            invites: { where: { ...pendingInvitesWhere(now), email: { not: normalizedEmail } } },
          },
        },
      },
    });
    if (!workspace) return errorResponse("Workspace not found", 404);
    const plan = (workspace.billingPlan || PlanType.FREE) as PlanType;
    const seats = workspace._count.members + workspace._count.invites;
    if (!canAddSeat(plan, seats)) {
      const limit = getSeatLimit(plan);
      return errorResponse(
        `Your ${plan} plan is limited to ${limit} seat${limit === 1 ? "" : "s"}. ` +
          `Upgrade your plan to invite more members.`,
        403,
      );
    }

    await tx.invite.updateMany({
      where: { workspaceId, status: "PENDING", expireTime: { lte: now } },
      data: { status: "EXPIRED", updateTime: now },
    });
    await tx.invite.updateMany({
      where: { workspaceId, email: normalizedEmail, status: "PENDING" },
      data: { status: "REVOKED", resolvedByUserId: user.id, resolvedTime: now, updateTime: now },
    });
    return tx.invite.create({
      data: {
        id: crypto.randomUUID(),
        email: normalizedEmail,
        workspaceId,
        role,
        invitedByUserId: user.id,
      },
      include: { invitedBy: { select: inviterSelect }, workspace: { select: { name: true } } },
    });
  });
  if (invite instanceof NextResponse) return invite;

  // Mail failure must not fail an invitation that has already committed.
  try {
    await sendInviteEmail({
      to: normalizedEmail,
      inviterName: user.name || user.email || "A team member",
      inviterEmail: user.email || "",
      workspaceName: invite.workspace.name,
      inviteId: invite.id,
      role,
    });
  } catch (error) {
    console.error("[Invite] Failed to send invitation email:", error);
  }
  return NextResponse.json(serializeInvite(invite), { status: 201 });
}
export const GET = withImpersonationPolicy(handleGET);
export const POST = withImpersonationPolicy(handlePOST);
