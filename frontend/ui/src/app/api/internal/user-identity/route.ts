import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { verifyInternalSecret } from "@/lib/auth-helpers";

const bodySchema = z.object({
  userId: z.string("userId is required").min(1, "userId is required"),
});

// POST /api/internal/user-identity: a user's name and email, by id.
// Only the MCP server's credential check reads them, to say who sent feedback,
// so they are looked up here on that one call rather than carried in every
// access answer. A user who no longer exists is { valid: false } (401). Never
// log ids, names or emails.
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
  return NextResponse.json({ valid: true, name: user.name, email: user.email });
}
