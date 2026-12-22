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
  const row = await prisma.traceSnapshot.findUnique({
    where: { tokenHash: tokenHash(token) },
  });
  if (!row || row.expiresAt <= new Date()) return missing();
  const project = await prisma.project.findUnique({
    where: { id: row.projectId, deleteTime: null },
    select: { id: true },
  });
  if (!project) return missing();
  return Response.json(row.snapshot, { headers });
}
