import { prisma } from "@traceroot/core";
import { requireProjectAccess } from "@/lib/auth-helpers";
import type { ProjectSelection } from "@/lib/api/oauth";
import { readProjectSelection } from "@/lib/oauth/project-selection";

type SignedInSession = {
  session: { id: string; impersonatedBy?: string | null };
  user: { id: string };
};

// The project chosen for this session's authorization, with the names the
// consent page shows and the user's role there, or null when none is on record
// or the user no longer belongs to it. An impersonated session gets null: connecting an assistant is
// refused while impersonating, as withImpersonationPolicy refuses /api/oauth.
export async function loadProjectSelection(
  session: SignedInSession | null,
): Promise<ProjectSelection | null> {
  if (!session || session.session.impersonatedBy) return null;
  const projectId = await readProjectSelection(session.session.id);
  if (!projectId) return null;

  const access = await requireProjectAccess(session.user.id, projectId);
  if (access.error) return null;
  const workspace = await prisma.workspace.findUnique({
    where: { id: access.project.workspaceId },
    select: { name: true },
  });
  return {
    projectId: access.project.id,
    projectName: access.project.name,
    workspaceName: workspace?.name ?? null,
    role: access.membership.role,
  };
}
