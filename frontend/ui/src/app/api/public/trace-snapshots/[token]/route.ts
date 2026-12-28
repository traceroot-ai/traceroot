import { prisma } from "@traceroot/core";
import { tokenHash, validToken } from "@/lib/trace-snapshot";

export const dynamic = "force-dynamic";
const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
};

export async function GET(_req: Request, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const missing = () => Response.json({ error: "Snapshot not found" }, { status: 404, headers });
  if (!validToken(token)) return missing();
  try {
    const row = await prisma.traceSnapshot.findUnique({
      where: { tokenHash: tokenHash(token) },
    });
    if (!row || row.expiresAt <= new Date()) return missing();
    const project = await prisma.project.findUnique({
      where: { id: row.projectId, deleteTime: null },
      select: { id: true, traceTtlDays: true },
    });
    if (!project) return missing();
    // A project can shorten its TTL after a link was created.
    if (project.traceTtlDays != null && project.traceTtlDays > 0) {
      const snapshot = row.snapshot;
      const start =
        snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)
          ? snapshot.start
          : null;
      const startedAt = typeof start === "string" ? Date.parse(start) : NaN;
      if (!Number.isFinite(startedAt) || startedAt + project.traceTtlDays * 86400000 <= Date.now())
        return missing();
    }
    // Requests retain their trace IDs after completion. Check them even before
    // the background purge runs.
    const deletion = await prisma.traceDeletion.findFirst({
      where: { projectId: row.projectId, traceIds: { has: row.traceId } },
      select: { id: true },
    });
    if (deletion) return missing();
    return Response.json(row.snapshot, { headers });
  } catch {
    return Response.json({ error: "Failed to load snapshot" }, { status: 500, headers });
  }
}
