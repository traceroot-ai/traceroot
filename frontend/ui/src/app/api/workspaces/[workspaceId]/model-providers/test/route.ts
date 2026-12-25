import {
  assertPublicProviderUrl,
  InvalidProviderUrlError,
  providerFetch,
  trimTrailingSlashes,
} from "@traceroot/core/provider-url";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { z } from "zod";
import {
  Role,
  LLMAdapter,
  ADAPTER_DEFAULT_BASE_URL,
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
import { withTimeout } from "./timeout";
import { baseUrlSchema } from "../base-url";
import { withWorkspaceRateLimit } from "@/lib/workspace-rate-limit";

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

const testSchema = z.object({
  adapter: z.enum(ADAPTER_VALUES),
  apiKey: z.string().trim().optional(),
  baseUrl: baseUrlSchema.optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  // Bedrock-specific
  awsAccessKeyId: z.string().optional(),
  awsSecretAccessKey: z.string().optional(),
  awsRegion: z.string().optional(),
  useDefaultCredentials: z.boolean().optional(),
});

type RouteParams = { params: Promise<{ workspaceId: string }> };

// Add the check path to the pathname so a query or fragment cannot replace it.
function checkUrl(adapter: LLMAdapter, baseUrl?: string): string {
  const url = new URL(baseUrl || ADAPTER_DEFAULT_BASE_URL[adapter]);
  url.hash = "";
  let path = trimTrailingSlashes(url.pathname);
  if (adapter === "azure") {
    // Match the Azure rewrite used by the model client.
    const azureHost = [".openai.azure.com", ".cognitiveservices.azure.com", ".ai.azure.com"].some(
      (suffix) => url.hostname.endsWith(suffix),
    );
    if (azureHost && ["", "/openai", "/openai/v1/responses"].includes(path)) {
      path = "/openai/v1";
    }
    url.searchParams.set("api-version", "v1");
  }
  const CHECK_PATH: Partial<Record<LLMAdapter, string>> = {
    anthropic: "/v1/messages",
    mistral: "/v1/models",
  };
  url.pathname = path + (CHECK_PATH[adapter] ?? "/models");
  return url.href;
}

function checkRequest(adapter: LLMAdapter, apiKey: string): RequestInit {
  switch (adapter) {
    case "anthropic":
      return {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "claude-haiku-4-5",
          max_tokens: 1,
          messages: [{ role: "user", content: "hi" }],
        }),
      };
    case "google":
      return { headers: { "x-goog-api-key": apiKey } };
    case "azure":
      return { headers: { "api-key": apiKey } };
    default:
      return { headers: { Authorization: `Bearer ${apiKey}` } };
  }
}

const connectionFailed = { success: false, error: "Connection failed" } as const;
const invalidKey = { success: false, error: "Invalid API key" } as const;

async function checkEndpoint(adapter: LLMAdapter, apiKey: string, baseUrl?: string) {
  const url = checkUrl(adapter, baseUrl);
  return withTimeout(async (signal) => {
    const res = await providerFetch(url, {
      ...checkRequest(adapter, apiKey),
      redirect: "error",
      signal,
    });
    if (res.ok) return { success: true };
    // A caller-selected host must not reveal its status or response body.
    if (baseUrl) return connectionFailed;
    if (res.status === 401) return invalidKey;
    if (res.status === 403) return { success: false, error: "API lacks permission" };

    // A valid Anthropic key can still get a model-specific rejection.
    if (adapter === "anthropic" && res.status === 400) return { success: true };

    // Only these built-in endpoints use a 400 response body to report a bad key.
    if (res.status === 400 && (adapter === "google" || adapter === "xai")) {
      const body = await res.json();
      const message = typeof body?.error === "string" ? body.error : body?.error?.message;
      if (typeof message === "string" && /api key not valid|incorrect api key/i.test(message)) {
        return invalidKey;
      }
    }
    return connectionFailed;
  });
}

// POST /api/workspaces/[workspaceId]/model-providers/test
async function handlePOST(request: NextRequest, { params }: RouteParams) {
  const { workspaceId } = await params;

  const authResult = await requireAuth();
  if (authResult.error) return authResult.error;

  const membershipResult = await requireWorkspaceMembership(
    authResult.user.id,
    workspaceId,
    Role.ADMIN,
  );
  if (membershipResult.error) return membershipResult.error;

  return withWorkspaceRateLimit(workspaceId, () => testProvider(request));
}

async function testProvider(request: NextRequest) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return errorResponse("Invalid JSON", 400);
  }

  const result = testSchema.safeParse(body);
  if (!result.success) {
    return errorResponse(result.error.issues[0].message, 400);
  }

  const { adapter, baseUrl, awsAccessKeyId, awsSecretAccessKey, awsRegion, useDefaultCredentials } =
    result.data;

  // Keep input validation separate from failures discovered during DNS lookup.
  if (baseUrl) {
    try {
      assertPublicProviderUrl(baseUrl);
    } catch (error) {
      if (error instanceof InvalidProviderUrlError) return errorResponse(error.message, 400);
      throw error;
    }
  }

  if (adapter === "amazon-bedrock") {
    // Bedrock validates the credential format and region without a network request.
    if (!awsRegion?.trim()) {
      return successResponse({ success: false, error: BEDROCK_REGION_REQUIRED_ERROR });
    }
    if (!isValidAwsRegion(awsRegion)) {
      return successResponse({ success: false, error: BEDROCK_REGION_INVALID_ERROR });
    }
    if (useDefaultCredentials) return successResponse({ success: true });
    const trimmedKeyId = awsAccessKeyId?.trim();
    const trimmedSecret = awsSecretAccessKey?.trim();
    if (!trimmedKeyId || !trimmedSecret) {
      return successResponse({
        success: false,
        error: "AWS Access Key ID and Secret Access Key are required",
      });
    }
    if (isTemporaryAwsAccessKeyId(trimmedKeyId)) {
      return successResponse({ success: false, error: BEDROCK_TEMP_CREDENTIALS_ERROR });
    }
    if (!trimmedKeyId.startsWith("AKIA")) {
      return successResponse({ success: false, error: "Invalid AWS Access Key ID format" });
    }
    return successResponse({ success: true });
  }

  // A check must never pair a stored credential with a caller-supplied destination.
  const apiKey = result.data.apiKey;
  if (!apiKey) {
    return successResponse({
      success: false,
      error: "Re-enter the API key to test this connection.",
    });
  }
  if (adapter === "azure" && !baseUrl) {
    return successResponse({ success: false, error: "Base URL is required for Azure OpenAI" });
  }

  try {
    return successResponse(await checkEndpoint(adapter, apiKey, baseUrl));
  } catch {
    return successResponse(connectionFailed);
  }
}
export const POST = withImpersonationPolicy(handlePOST);
