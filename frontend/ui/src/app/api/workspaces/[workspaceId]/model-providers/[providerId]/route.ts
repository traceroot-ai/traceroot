import { assertPublicProviderUrl, InvalidProviderUrlError } from "@traceroot/core/provider-url";
import { agentRequestHeaders } from "@traceroot/core/agent-service";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import {
  prisma,
  Role,
  encryptKey,
  maskKey,
  BEDROCK_USE_DEFAULT_CREDENTIALS,
  ModelSource,
} from "@traceroot/core";
import {
  requireAuth,
  requireWorkspaceMembership,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { auditProviderEndpoint } from "../audit";
import { apiKeySchema } from "../api-key";
import { baseUrlSchema } from "../base-url";
import { isPrismaKnownError } from "@/lib/eval/prisma-errors";

const AGENT_SERVICE_URL = process.env.AGENT_SERVICE_URL || "http://localhost:8100";

async function invalidateAgentProviderCache(workspaceId: string, providerName: string) {
  try {
    await fetch(`${AGENT_SERVICE_URL}/api/v1/cache/invalidate-provider`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...agentRequestHeaders({ system: true }) },
      body: JSON.stringify({ workspaceId, providerName }),
    });
  } catch {
    // Agent service may be down — cache will expire via TTL
  }
}

// Detectors, Loops and a project's Agent model save a BYOK provider by name.
async function renameSavedProvider(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  from: string,
  to: string,
) {
  const project = { workspaceId };
  await tx.project.updateMany({
    where: { workspaceId, rcaSource: ModelSource.BYOK, rcaProvider: from },
    data: { rcaProvider: to },
  });
  await tx.detector.updateMany({
    where: { project, detectionSource: ModelSource.BYOK, detectionProvider: from },
    data: { detectionProvider: to },
  });
  await tx.loop.updateMany({
    where: { project, source: ModelSource.BYOK, provider: from },
    data: { provider: to },
  });
}

const updateSchema = z.object({
  provider: z.string().min(1).max(100).optional(), // rename label
  apiKey: apiKeySchema.min(1, "API key is required").optional(),
  baseUrl: baseUrlSchema.url().nullable().optional(),
  customModels: z.array(z.string().min(1)).optional(),
  withDefaultModels: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  // Bedrock-specific
  awsAccessKeyId: z.string().optional(),
  awsSecretAccessKey: z.string().optional(),
  awsRegion: z.string().optional(),
  useDefaultCredentials: z.boolean().optional(),
});

type RouteParams = {
  params: Promise<{ workspaceId: string; providerId: string }>;
};

// PATCH /api/workspaces/[workspaceId]/model-providers/[providerId]
async function handlePATCH(request: NextRequest, { params }: RouteParams) {
  const { workspaceId, providerId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;

  const membershipResult = await requireWorkspaceMembership(
    authResult.user.id,
    workspaceId,
    Role.ADMIN,
  );
  if (membershipResult.error) return membershipResult.error;

  const existing = await prisma.modelProvider.findFirst({
    where: { id: providerId, workspaceId },
  });
  if (!existing) {
    return errorResponse("Model provider not found", 404);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON", 400);
  }

  const result = updateSchema.safeParse(body);
  if (!result.success) {
    return errorResponse(result.error.issues[0].message, 400);
  }

  const {
    provider,
    apiKey,
    baseUrl,
    customModels,
    withDefaultModels,
    config,
    enabled,
    awsAccessKeyId,
    awsSecretAccessKey,
    awsRegion,
    useDefaultCredentials,
  } = result.data;

  const endpointChanged = baseUrl !== undefined && baseUrl !== existing.baseUrl;
  if (endpointChanged && baseUrl) {
    try {
      assertPublicProviderUrl(baseUrl);
    } catch (error) {
      if (error instanceof InvalidProviderUrlError) return errorResponse(error.message, 400);
      throw error;
    }
  }

  const data: Record<string, unknown> = {};
  if (provider !== undefined) {
    if (provider !== existing.provider) {
      const duplicate = await prisma.modelProvider.findFirst({
        where: {
          workspaceId,
          provider,
          id: { not: providerId },
        },
      });
      if (duplicate) {
        return errorResponse("A provider with this name already exists in this workspace", 409);
      }
    }
    data.provider = provider;
  }
  if (baseUrl !== undefined) data.baseUrl = baseUrl;
  if (customModels !== undefined) data.customModels = customModels;
  if (withDefaultModels !== undefined) data.withDefaultModels = withDefaultModels;
  if (enabled !== undefined) data.enabled = enabled;

  // Merge config: existing + new config fields + awsRegion (if Bedrock)
  if (config !== undefined || awsRegion) {
    const existingConfig = (existing.config as Record<string, unknown>) || {};
    data.config = {
      ...existingConfig,
      ...(config || {}),
      ...(awsRegion ? { awsRegion } : {}),
    };
  }

  // Handle credential updates
  if (existing.adapter === "amazon-bedrock") {
    if (useDefaultCredentials) {
      data.keyCipher = encryptKey(BEDROCK_USE_DEFAULT_CREDENTIALS);
      data.keyPreview = "Default AWS credentials";
    } else if (awsAccessKeyId && awsSecretAccessKey) {
      const creds = JSON.stringify({ awsAccessKeyId, awsSecretAccessKey });
      data.keyCipher = encryptKey(creds);
      data.keyPreview = maskKey(awsAccessKeyId);
    }
  } else if (apiKey) {
    data.keyCipher = encryptKey(apiKey);
    data.keyPreview = maskKey(apiKey);
  }

  if (endpointChanged && data.keyCipher === undefined) {
    return errorResponse("Re-enter credentials when changing the Base URL.", 400);
  }

  try {
    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.modelProvider.update({
        // A concurrent destination change must not receive a key rotation intended for the old URL,
        // and a concurrent rename must not leave settings on a name this one no longer matches.
        where: {
          id: providerId,
          workspaceId,
          provider: existing.provider,
          baseUrl: existing.baseUrl,
          keyCipher: existing.keyCipher,
        },
        data,
        select: {
          id: true,
          adapter: true,
          provider: true,
          keyPreview: true,
          baseUrl: true,
          customModels: true,
          withDefaultModels: true,
          config: true,
          enabled: true,
          createdBy: true,
          createTime: true,
          updateTime: true,
        },
      });
      if (row.provider !== existing.provider) {
        await renameSavedProvider(tx, workspaceId, existing.provider, row.provider);
      }
      return row;
    });

    // Invalidate agent cache so the new key takes effect immediately
    await invalidateAgentProviderCache(workspaceId, existing.provider);

    if (endpointChanged) {
      await auditProviderEndpoint({
        actorUserId: authResult.user.id,
        workspaceId,
        providerId,
        previousBaseUrl: existing.baseUrl,
        baseUrl,
      });
    }
    return successResponse(updated);
  } catch (error) {
    if (isPrismaKnownError(error, "P2025")) {
      return errorResponse("Model provider changed. Reload and try again.", 409);
    }
    if (isPrismaKnownError(error, "P2002")) {
      return errorResponse("A provider with this name already exists in this workspace", 409);
    }
    throw error;
  }
}

// DELETE /api/workspaces/[workspaceId]/model-providers/[providerId]
async function handleDELETE(request: NextRequest, { params }: RouteParams) {
  const { workspaceId, providerId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;

  const membershipResult = await requireWorkspaceMembership(
    authResult.user.id,
    workspaceId,
    Role.ADMIN,
  );
  if (membershipResult.error) return membershipResult.error;

  const existing = await prisma.modelProvider.findFirst({
    where: { id: providerId, workspaceId },
  });
  if (!existing) {
    return errorResponse("Model provider not found", 404);
  }

  await prisma.modelProvider.delete({ where: { id: providerId } });

  // Invalidate agent cache
  await invalidateAgentProviderCache(workspaceId, existing.provider);

  return successResponse({ deleted: true });
}
export const PATCH = withImpersonationPolicy(handlePATCH);
export const DELETE = withImpersonationPolicy(handleDELETE);
