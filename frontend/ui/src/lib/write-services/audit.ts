import type { Prisma, PrismaClient } from "@prisma/client";
import type { Provenance } from "./types";

/** The subset of the root client the writer needs. */
export type AuditLogClient = Pick<PrismaClient, "auditLog">;

export interface AuditEntry {
  actorUserId: string;
  operation: string;
  resourceType: string;
  resourceId: string;
  workspaceId?: string | null;
  projectId?: string | null;
  summary: Record<string, unknown>;
  transport: Provenance["transport"];
  agentSessionId?: string | null;
  oauthClientId?: string | null;
}

/** The audit row's provenance columns for a write. A service MCP can reach
 *  builds its entry with this, so an `mcp` row names the assistant. */
export function auditProvenance(
  provenance: Provenance,
): Pick<AuditEntry, "transport" | "agentSessionId" | "oauthClientId"> {
  return {
    transport: provenance.transport,
    agentSessionId: provenance.agentSessionId ?? null,
    ...(provenance.oauthClientId ? { oauthClientId: provenance.oauthClientId } : {}),
  };
}

// Best-effort by design: losing an audit row is better than failing the
// user's write after the resource already exists. Call this only with the root
// client once the resource transaction has committed — inside a transaction a
// failed INSERT aborts the whole transaction, so catching the error here would
// still discard the resource the caller was told it created.
export async function writeAudit(db: AuditLogClient, entry: AuditEntry): Promise<void> {
  try {
    await db.auditLog.create({
      data: {
        actorUserId: entry.actorUserId,
        operation: entry.operation,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId,
        workspaceId: entry.workspaceId ?? null,
        projectId: entry.projectId ?? null,
        summary: entry.summary as Prisma.InputJsonValue,
        transport: entry.transport,
        agentSessionId: entry.agentSessionId ?? null,
        // Only an mcp write names a client; every other row leaves the column null,
        // even when its entry names one.
        ...(entry.transport === "mcp" && entry.oauthClientId
          ? { oauthClientId: entry.oauthClientId }
          : {}),
      },
    });
  } catch (err) {
    console.error("[audit] failed to record write:", err);
  }
}
