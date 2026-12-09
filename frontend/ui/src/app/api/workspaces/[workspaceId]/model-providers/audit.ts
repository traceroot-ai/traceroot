import { prisma } from "@traceroot/core";
import { writeAudit } from "@/lib/write-services/audit";

// Paths, queries and userinfo may contain credentials. A null URL uses the adapter default.
export function auditProviderEndpoint(params: {
  actorUserId: string;
  workspaceId: string;
  providerId: string;
  previousBaseUrl: string | null;
  baseUrl: string | null;
}) {
  const { actorUserId, workspaceId, providerId, previousBaseUrl, baseUrl } = params;
  return writeAudit(prisma, {
    actorUserId,
    workspaceId,
    resourceType: "model_provider",
    resourceId: providerId,
    operation: "set_model_provider_endpoint",
    transport: "ui",
    summary: {
      previousOrigin: previousBaseUrl ? (URL.parse(previousBaseUrl)?.origin ?? null) : null,
      origin: baseUrl ? (URL.parse(baseUrl)?.origin ?? null) : null,
    },
  });
}
