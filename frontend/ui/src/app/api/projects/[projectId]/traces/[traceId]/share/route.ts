import { type NextRequest, NextResponse } from "next/server";
import { prisma } from "@traceroot/core";
import { requireAuth, requireProjectAccess } from "@/lib/auth-helpers";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { sanitizeSnapshot, snapshotToken, tokenHash } from "@/lib/trace-snapshot";

type Context = { params: Promise<{ projectId: string; traceId: string }> };
const headers = { "Cache-Control": "private, no-store" };

async function authorize({ params }: Context, minRole?: "MEMBER") {
  const auth = await requireAuth();
  if (auth.error) return { error: auth.error };
  const { projectId, traceId } = await params;
  const access = await requireProjectAccess(auth.user.id, projectId, minRole);
  if (access.error) return { error: access.error };
  if ([projectId, traceId].some((id) => !id || id === "." || id === "..")) {
    return {
      error: NextResponse.json({ error: "Invalid ID" }, { status: 400 }),
    };
  }
  return { user: auth.user, projectId, traceId };
}

function sameOrigin(req: NextRequest) {
  return req.headers.get("origin") === new URL(req.url).origin;
}

async function post(req: NextRequest, context: Context) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
  const access = await authorize(context, "MEMBER");
  if (access.error) return access.error;
  const { projectId, traceId, user } = access;
  // Forward the browser session so the trace API also enforces the user's retention plan.
  let response: Response;
  try {
    response = await fetch(
      `${process.env.BACKEND_INTERNAL_URL || "http://localhost:8000"}/api/v1/projects/${encodeURIComponent(projectId)}/traces/${encodeURIComponent(traceId)}`,
      {
        headers: { cookie: req.headers.get("cookie") || "" },
        cache: "no-store",
      },
    );
  } catch {
    return NextResponse.json({ error: "Trace service unavailable" }, { status: 502 });
  }
  if (!response.ok) {
    return NextResponse.json({ error: "Trace unavailable" }, { status: response.status });
  }
  // The trace service supplies its authoritative plan retention deadline.
  // Missing or malformed deadlines must never produce an unbounded snapshot.
  const retention = response.headers.get("X-Trace-Retention-Expires-At");
  const retentionExpiresAt = retention === "unlimited" ? Infinity : Date.parse(retention ?? "");
  const now = Date.now();
  if (!Number.isFinite(retentionExpiresAt) && retention !== "unlimited") {
    return NextResponse.json({ error: "Trace retention unavailable" }, { status: 502 });
  }
  if (retentionExpiresAt <= now) {
    return NextResponse.json({ error: "Trace is outside the retention window" }, { status: 403 });
  }
  let snapshot: ReturnType<typeof sanitizeSnapshot>;
  let traceStart: number;
  try {
    const trace = await response.json();
    if (trace.project_id !== projectId || trace.trace_id !== traceId) {
      return NextResponse.json({ error: "Trace not found" }, { status: 404 });
    }
    traceStart =
      typeof trace.trace_start_time === "string" ? Date.parse(trace.trace_start_time) : NaN;
    snapshot = sanitizeSnapshot(trace);
  } catch {
    return NextResponse.json({ error: "Invalid or oversized trace" }, { status: 422 });
  }
  const token = snapshotToken();
  const planExpiresAt = Math.min(now + 7 * 86400000, retentionExpiresAt);
  const created = await prisma.$transaction(async (tx) => {
    // Serialize concurrent creates for this project before counting active links.
    const project = await tx.$queryRaw<{ id: string; trace_ttl_days: number | null }[]>`
      SELECT id, trace_ttl_days FROM projects WHERE id = ${projectId} AND delete_time IS NULL FOR UPDATE
    `;
    if (!project.length) return "missing";
    // A deletion request remains as a tombstone after completion. Never
    // recreate a snapshot from a trace response fetched before deletion.
    const deletion = await tx.traceDeletion.findFirst({
      where: { projectId, traceIds: { has: traceId } },
      select: { id: true },
    });
    if (deletion) return "missing";
    const ttl = project[0].trace_ttl_days;
    if (ttl != null && ttl > 0 && !Number.isFinite(traceStart)) return "invalid";
    const expiresAt = new Date(
      Math.min(planExpiresAt, ttl != null && ttl > 0 ? traceStart + ttl * 86400000 : Infinity),
    );
    const now = new Date();
    if (expiresAt <= now) return "expired";
    await tx.traceSnapshot.deleteMany({ where: { projectId, traceId, expiresAt: { lte: now } } });
    const active = await tx.traceSnapshot.count({
      where: { projectId, traceId, expiresAt: { gt: now } },
    });
    if (active >= 5) return "limit";
    await tx.traceSnapshot.create({
      data: {
        tokenHash: tokenHash(token),
        projectId,
        traceId,
        snapshot,
        createdBy: user.id,
        expiresAt,
      },
    });
    return expiresAt;
  });
  if (created === "invalid")
    return NextResponse.json({ error: "Invalid trace timestamp" }, { status: 502 });
  if (created === "missing")
    return NextResponse.json({ error: "Project not found" }, { status: 404 });
  if (created === "expired") {
    return NextResponse.json({ error: "Trace is outside the retention window" }, { status: 403 });
  }
  if (created === "limit") {
    return NextResponse.json(
      {
        error:
          "This trace already has 5 active share links. Revoke existing links or wait for expiry.",
      },
      { status: 429, headers },
    );
  }
  return NextResponse.json(
    { path: `/share/trace/${token}`, expiresAt: created },
    { status: 201, headers },
  );
}

async function get(_req: NextRequest, context: Context) {
  const access = await authorize(context);
  if (access.error) return access.error;
  const links = await prisma.traceSnapshot.findMany({
    where: {
      projectId: access.projectId,
      traceId: access.traceId,
      expiresAt: { gt: new Date() },
    },
    select: { createdAt: true, expiresAt: true },
  });
  return NextResponse.json({ links }, { headers });
}

async function del(req: NextRequest, context: Context) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
  const access = await authorize(context, "MEMBER");
  if (access.error) return access.error;
  await prisma.traceSnapshot.deleteMany({
    where: { projectId: access.projectId, traceId: access.traceId },
  });
  return NextResponse.json({ revoked: true }, { headers });
}

export const POST = withImpersonationPolicy(post);
export const GET = withImpersonationPolicy(get);
export const DELETE = withImpersonationPolicy(del);
