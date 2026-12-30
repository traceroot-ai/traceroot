import { assertPublicProviderUrl, InvalidProviderUrlError } from "@traceroot/core/provider-url";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { z } from "zod";
import {
  prisma,
  Role,
  encryptKey,
  maskKey,
  hasEntitlement,
  type PlanType,
  LLMAdapter,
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
import { DEMO_VIEWER_FORBIDDEN, isDemoViewer } from "@/lib/demo-workspace";
import { auditProviderEndpoint } from "./audit";
import { baseUrlSchema } from "./base-url";
import { isPrismaKnownError } from "@/lib/eval/prisma-errors";

const ADAPTER_VALUES = [
  LLMAdapter.OPENAI,
  LLMAdapter.ANTHROPIC,
  LLMAdapter.AZURE,
  LLMAdapter.GOOGLE,
  LLMAdapter.AMAZON_BEDROCK,
  LLMAdapter.DEEPSEEK,
  LLMAdapter.OPENROUTER,
  LLMAdapter.XAI,
  LLMAdapter.MOONSHOT,
  LLMAdapter.ZAI,
  LLMAdapter.TYPESAFE,
  LLMAdapter.MISTRAL,
] as const;

const createSchema = z.object({
  adapter: z.enum(ADAPTER_VALUES),
  provider: z.string().min(1).max(100), // user-defined label
  // Trimmed, so a blank key fails the required check below. Not required for
  // bedrock with default creds.
  apiKey: z.string().trim().optional(),
  baseUrl: baseUrlSchema.url().optional(),
  customModels: z.array(z.string().min(1)).default([]),
  withDefaultModels: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()).optional(),
  enabled: z.boolean().optional(),
  // Bedrock-specific
  awsAccessKeyId: z.string().optional(),
  awsSecretAccessKey: z.string().optional(),
  awsRegion: z.string().optional(),
  useDefaultCredentials: z.boolean().optional(),
});

type RouteParams = { params: Promise<{ workspaceId: string }> };

// GET /api/workspaces/[workspaceId]/model-providers
async function handleGET(request: NextRequest, { params }: RouteParams) {
  const { workspaceId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;

  const membershipResult = await requireWorkspaceMembership(authResult.user.id, workspaceId);
  if (membershipResult.error) return membershipResult.error;
  if (isDemoViewer(workspaceId, membershipResult.membership.role)) {
    return errorResponse(DEMO_VIEWER_FORBIDDEN, 403);
  }

  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { billingPlan: true },
  });

  const byokEnabled = workspace ? hasEntitlement(workspace.billingPlan as PlanType, "byok") : false;

  const providers = await prisma.modelProvider.findMany({
    where: { workspaceId },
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
    orderBy: { createTime: "asc" },
  });

  return successResponse({ providers, byokEnabled });
}

// POST /api/workspaces/[workspaceId]/model-providers
async function handlePOST(request: NextRequest, { params }: RouteParams) {
  const { workspaceId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;
  const { user } = authResult;

  const membershipResult = await requireWorkspaceMembership(user.id, workspaceId, Role.ADMIN);
  if (membershipResult.error) return membershipResult.error;

  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { billingPlan: true },
  });
  if (!workspace || !hasEntitlement(workspace.billingPlan as PlanType, "byok")) {
    return errorResponse("BYOK is not available on your current plan", 403);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON", 400);
  }

  const result = createSchema.safeParse(body);
  if (!result.success) {
    return errorResponse(result.error.issues[0].message, 400);
  }

  const {
    adapter,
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

  if (baseUrl) {
    try {
      assertPublicProviderUrl(baseUrl);
    } catch (error) {
      if (error instanceof InvalidProviderUrlError) return errorResponse(error.message, 400);
      throw error;
    }
  }

  // Determine the credential to encrypt
  let credentialToEncrypt: string;
  let credentialPreview: string;
  const trimmedAwsRegion = awsRegion?.trim();

  if (adapter === "amazon-bedrock") {
    if (!trimmedAwsRegion) {
      return errorResponse(BEDROCK_REGION_REQUIRED_ERROR, 400);
    }
    if (!isValidAwsRegion(trimmedAwsRegion)) {
      return errorResponse(BEDROCK_REGION_INVALID_ERROR, 400);
    }
    if (useDefaultCredentials) {
      credentialToEncrypt = BEDROCK_USE_DEFAULT_CREDENTIALS;
      credentialPreview = "Default AWS credentials";
    } else if (awsAccessKeyId?.trim() && awsSecretAccessKey?.trim()) {
      const trimmedKeyId = awsAccessKeyId.trim();
      const trimmedSecret = awsSecretAccessKey.trim();
      if (isTemporaryAwsAccessKeyId(trimmedKeyId)) {
        return errorResponse(BEDROCK_TEMP_CREDENTIALS_ERROR, 400);
      }
      const creds = JSON.stringify({
        awsAccessKeyId: trimmedKeyId,
        awsSecretAccessKey: trimmedSecret,
      });
      credentialToEncrypt = creds;
      credentialPreview = maskKey(trimmedKeyId);
    } else {
      return errorResponse("AWS credentials or default credentials option required", 400);
    }
  } else {
    if (!apiKey) {
      return errorResponse("API key is required", 400);
    }
    credentialToEncrypt = apiKey;
    credentialPreview = maskKey(apiKey);
  }

  const keyCipher = encryptKey(credentialToEncrypt);

  // Build config with adapter-specific fields
  const providerConfig: Record<string, unknown> = { ...(config || {}) };
  if (adapter === "amazon-bedrock" && trimmedAwsRegion) {
    providerConfig.awsRegion = trimmedAwsRegion;
  } else if (trimmedAwsRegion) {
    providerConfig.awsRegion = trimmedAwsRegion;
  }

  const existingProvider = await prisma.modelProvider.findUnique({
    where: {
      workspaceId_provider: { workspaceId, provider },
    },
  });
  if (existingProvider) {
    return errorResponse("A provider with this name already exists in this workspace", 409);
  }

  try {
    const modelProvider = await prisma.modelProvider.create({
      data: {
        workspaceId,
        adapter,
        provider,
        keyCipher,
        keyPreview: credentialPreview,
        baseUrl: baseUrl || null,
        customModels,
        withDefaultModels,
        config: Object.keys(providerConfig).length > 0 ? (providerConfig as object) : undefined,
        enabled: enabled ?? true,
        createdBy: user.id,
      },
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

    if (baseUrl) {
      await auditProviderEndpoint({
        actorUserId: user.id,
        workspaceId,
        providerId: modelProvider.id,
        previousBaseUrl: null,
        baseUrl,
      });
    }
    return successResponse(modelProvider, 201);
  } catch (error) {
    if (isPrismaKnownError(error, "P2002")) {
      return errorResponse("A provider with this name already exists in this workspace", 409);
    }
    throw error;
  }
}
export const GET = withImpersonationPolicy(handleGET);
export const POST = withImpersonationPolicy(handlePOST);
