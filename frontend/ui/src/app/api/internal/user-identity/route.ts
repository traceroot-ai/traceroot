import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { verifyInternalSecret } from "@/lib/auth-helpers";

const bodySchema = z.object({
  userId: z.string("userId is required").min(1, "userId is required"),
  projectId: z.string().min(1).optional(),
});

// POST /api/internal/user-identity: a user's name and email, by id, and the
// name of the project they are calling for, when it names one.
// Only the MCP server's credential check reads them, to say who sent feedback
// and from which project, so they are looked up here on that one call rather
// than carried in every access answer. The caller has already checked the
// user's access to that project. A user who no longer exists is
// { valid: false } (401); a project that does not, or was deleted, is a null
// projectName.
// Never log ids, names or emails.
export async function POST(request: NextRequest) {
  if (!verifyInternalSecret(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
  }
  const user = await prisma.user.findUnique({
    where: { id: parsed.data.userId },
    select: { name: true, email: true },
  });
  if (!user) return NextResponse.json({ valid: false }, { status: 401 });
  const { projectId } = parsed.data;
  const project = projectId
    ? await prisma.project.findUnique({
        where: { id: projectId, deleteTime: null },
        select: { name: true },
      })
    : null;
  return NextResponse.json({
    valid: true,
    name: user.name,
    email: user.email,
    ...(projectId ? { projectName: project?.name ?? null } : {}),
  });
}
