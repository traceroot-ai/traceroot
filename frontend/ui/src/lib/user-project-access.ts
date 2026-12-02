import { prisma, PlanType } from "@traceroot/core";

/** A user's standing in one project, as the backend's internal auth routes return it. */
export type UserProjectAccess = {
  // `valid` mirrors the other internal auth routes so the backend's shared
  // response handler treats a 200 as success.
  valid: true;
  hasAccess: true;
  userId: string;
  // Who the user is, for callers that attribute a request to a person.
  userName: string | null;
  userEmail: string;
  role: string;
  workspaceId: string;
  billingPlan: string;
  projectId: string;
};

/**
 * Resolves the role and billing plan of an already authenticated user in a
 * project, or null when the project is gone or the user is not a member of its
 * workspace.
 */
export async function resolveUserProjectAccess(
  userId: string,
  projectId: string,
): Promise<UserProjectAccess | null> {
  const project = await prisma.project.findUnique({
    where: { id: projectId, deleteTime: null },
    select: { id: true, workspaceId: true, workspace: { select: { billingPlan: true } } },
  });
  if (!project) return null;
  const membership = await prisma.workspaceMember.findUnique({
    where: { workspaceId_userId: { workspaceId: project.workspaceId, userId } },
    select: { role: true, user: { select: { name: true, email: true } } },
  });
  if (!membership) return null;
  return {
    valid: true,
    hasAccess: true,
    userId,
    userName: membership.user.name,
    userEmail: membership.user.email,
    role: membership.role,
    workspaceId: project.workspaceId,
    billingPlan: project.workspace?.billingPlan || PlanType.FREE,
    projectId: project.id,
  };
}
