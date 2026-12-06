import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@traceroot/core";
import { LOOP_LIMITS, getLoopSummary, listLoops, loopToPublic } from "@traceroot/core/loops";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import { LOOPS_DISABLED, isLoopsEnabled } from "@/lib/loops-enabled";

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
// `skip` is a 32-bit int in Prisma: an unclamped page reaches it out of range.
const MAX_PAGE = 10_000;

const projectLoopsSchema = z.object({
  projectId: z.string("projectId is required").min(1, "projectId is required"),
  loopId: z.string("loopId must be a string").min(1, "loopId must be a string").optional(),
  limit: z.number().int().optional(),
  page: z.number().int().optional(),
  searchQuery: z.string().optional(),
});

// POST /api/internal/project-loops — list the project's Loops, or fetch one by loopId.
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

  const result = projectLoopsSchema.safeParse(body);
  if (!result.success) {
    return NextResponse.json({ error: result.error.issues[0].message }, { status: 400 });
  }

  const { projectId, loopId } = result.data;

  if (loopId !== undefined) {
    const loop = await getLoopSummary(prisma, projectId, loopId);
    if (!loop) {
      return NextResponse.json({ error: "Loop not found" }, { status: 404 });
    }
    return NextResponse.json({ loop: loopToPublic(loop) });
  }

  const limit = Math.min(Math.max(result.data.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const page = Math.min(Math.max(result.data.page ?? 0, 0), MAX_PAGE);
  const search = result.data.searchQuery?.trim() || null;

  const { data, meta } = await listLoops(prisma, { projectId, search, page, limit });

  // `total` counts the search, not the project.
  const used = search ? await prisma.loop.count({ where: { projectId } }) : meta.total;

  return NextResponse.json({
    loops: data.map(loopToPublic),
    meta: { ...meta, capacity: { used, max: LOOP_LIMITS.loopsPerProject } },
  });
}
