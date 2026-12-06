import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { listMemory } from "@traceroot/core/loops";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import { LOOPS_DISABLED, isLoopsEnabled } from "@/lib/loops-enabled";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const projectLoopMemorySchema = z.object({
  projectId: z.string("projectId is required").min(1, "projectId is required"),
  includeExpired: z.boolean().optional(),
  limit: z.number().int().optional(),
});

// POST /api/internal/project-loop-memory — the project's Loop memory notes.
export async function POST(request: NextRequest) {
  if (!verifyInternalSecret(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!isLoopsEnabled()) {
    return NextResponse.json({ error: LOOPS_DISABLED }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const result = projectLoopMemorySchema.safeParse(body);
  if (!result.success) {
    return NextResponse.json({ error: result.error.issues[0].message }, { status: 400 });
  }

  const notes = await listMemory(prisma, {
    projectId: result.data.projectId,
    now: new Date(),
    includeExpired: result.data.includeExpired ?? false,
    limit: Math.min(Math.max(result.data.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT),
  });
  return NextResponse.json({ notes });
}
