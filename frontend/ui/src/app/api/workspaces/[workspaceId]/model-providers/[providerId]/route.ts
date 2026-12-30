import { assertPublicProviderUrl, InvalidProviderUrlError } from "@traceroot/core/provider-url";
import { agentRequestHeaders } from "@traceroot/core/agent-service";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { z } from "zod";
import {
  prisma,
  Role,
  encryptKey,
  maskKey,
  BEDROCK_USE_DEFAULT_CREDENTIALS,
  BEDROCK_TEMP_CREDENTIALS_ERROR,
  BEDROCK_REGION_REQUIRED_ERROR,
  BEDROCK_REGION_INVALID_ERROR,
  isTemporaryAwsAccessKeyId,
  isValidAwsRegion,
} from "@traceroot/core";
import {
  requireAuth,
  requireWorkspaceMembership,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
import { auditProviderEndpoint } from "../audit";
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

const updateSchema = z.object({
  provider: z.string().min(1).max(100).optional(), // rename label
  apiKey: z.string().trim().min(1, "API key is required").optional(),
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
  const existingConfig = (existing.config as Record<string, unknown>) || {};
  const trimmedAwsRegion = awsRegion?.trim();
  if (existing.adapter === "amazon-bedrock") {
    const configSpecifiesRegion = config !== undefined && "awsRegion" in config;
    const configRegion = configSpecifiesRegion
      ? typeof config.awsRegion === "string"
        ? config.awsRegion.trim()
        : ""
      : undefined;
    const existingRegion =
      typeof existingConfig.awsRegion === "string" ? existingConfig.awsRegion.trim() : "";
    const isDisableOnly =
      enabled === false &&
      awsRegion === undefined &&
      !configSpecifiesRegion &&
      awsAccessKeyId === undefined &&
      awsSecretAccessKey === undefined &&
      !useDefaultCredentials;

    if (awsRegion !== undefined && !trimmedAwsRegion) {
      return errorResponse(BEDROCK_REGION_REQUIRED_ERROR, 400);
    }
    if (awsRegion !== undefined && !isValidAwsRegion(trimmedAwsRegion)) {
      return errorResponse(BEDROCK_REGION_INVALID_ERROR, 400);
    }
    if (configSpecifiesRegion && awsRegion === undefined && !configRegion) {
      return errorResponse(BEDROCK_REGION_REQUIRED_ERROR, 400);
    }
    if (configSpecifiesRegion && awsRegion === undefined && !isValidAwsRegion(configRegion)) {
      return errorResponse(BEDROCK_REGION_INVALID_ERROR, 400);
    }
    const effectiveRegion =
      awsRegion !== undefined
        ? trimmedAwsRegion
        : configSpecifiesRegion
          ? configRegion
          : existingRegion;
    if (!effectiveRegion && !isDisableOnly) {
      return errorResponse(BEDROCK_REGION_REQUIRED_ERROR, 400);
    }
    if (effectiveRegion && !isDisableOnly && !isValidAwsRegion(effectiveRegion)) {
      return errorResponse(BEDROCK_REGION_INVALID_ERROR, 400);
    }
    if (config !== undefined || awsRegion !== undefined) {
      data.config = {
        ...existingConfig,
        ...(config || {}),
        ...(effectiveRegion ? { awsRegion: effectiveRegion } : {}),
      };
    }
  } else if (config !== undefined || trimmedAwsRegion) {
    data.config = {
      ...existingConfig,
      ...(config || {}),
      ...(trimmedAwsRegion ? { awsRegion: trimmedAwsRegion } : {}),
    };
  }

  // Handle credential updates
  if (existing.adapter === "amazon-bedrock") {
    if (useDefaultCredentials) {
      data.keyCipher = encryptKey(BEDROCK_USE_DEFAULT_CREDENTIALS);
      data.keyPreview = "Default AWS credentials";
    } else if (awsAccessKeyId !== undefined && isTemporaryAwsAccessKeyId(awsAccessKeyId)) {
      return errorResponse(BEDROCK_TEMP_CREDENTIALS_ERROR, 400);
    } else if (awsAccessKeyId?.trim() && awsSecretAccessKey?.trim()) {
      const trimmedKeyId = awsAccessKeyId.trim();
      const trimmedSecret = awsSecretAccessKey.trim();
      const creds = JSON.stringify({
        awsAccessKeyId: trimmedKeyId,
        awsSecretAccessKey: trimmedSecret,
      });
      data.keyCipher = encryptKey(creds);
      data.keyPreview = maskKey(trimmedKeyId);
    }
  } else if (apiKey) {
    data.keyCipher = encryptKey(apiKey);
    data.keyPreview = maskKey(apiKey);
  }

  if (endpointChanged && data.keyCipher === undefined) {
    return errorResponse("Re-enter credentials when changing the Base URL.", 400);
  }

  try {
    const updated = await prisma.modelProvider.update({
      // A concurrent destination change must not receive a key rotation intended for the old URL.
      where: {
        id: providerId,
        workspaceId,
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
