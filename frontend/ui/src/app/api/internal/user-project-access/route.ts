import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import { resolveUserProjectAccess } from "@/lib/user-project-access";

const userProjectAccessSchema = z.object({
  userId: z.string().min(1, "userId is required"),
  projectId: z.string().min(1, "projectId is required"),
});

// POST /api/internal/user-project-access
//
// Resolves a user's access + role + billing plan for one project, given a
// userId the caller has ALREADY authenticated. Used by the Python backend on
// the CLI JWT path: it verifies the access JWT offline (so identity is
// established by signature, not a session lookup) and then calls this to fill in
// the project-scoped fields a JWT doesn't carry. Unlike validate-user-token this
// does NOT validate a session token — trust is the X-Internal-Secret plus the
// backend's verified JWT. Never log ids.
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

  const result = userProjectAccessSchema.safeParse(body);
  if (!result.success) {
    return NextResponse.json({ error: result.error.issues[0].message }, { status: 400 });
  }

  const access = await resolveUserProjectAccess(result.data.userId, result.data.projectId);
  if (!access) {
    return NextResponse.json({ hasAccess: false }, { status: 403 });
  }
  return NextResponse.json(access);
}
