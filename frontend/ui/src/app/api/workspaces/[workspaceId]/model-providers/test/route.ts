import {
  assertPublicProviderUrl,
  InvalidProviderUrlError,
  providerFetch,
} from "@traceroot/core/provider-url";
import { withImpersonationPolicy } from "@/lib/support/route-guard";
import { NextRequest } from "next/server";
import { z } from "zod";
import { Role, LLMAdapter, ADAPTER_DEFAULT_BASE_URL } from "@traceroot/core";
import {
  requireAuth,
  requireWorkspaceMembership,
  errorResponse,
  successResponse,
} from "@/lib/auth-helpers";
// Connectivity checks must be bounded: a provider host — or a user-supplied
// baseUrl — that accepts the socket but never responds would otherwise leave
// this handler hanging. `withTimeout` keeps the deadline armed across the whole
// provider check (including the error-body reads below).
import { TimeoutError, withTimeout } from "./timeout";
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
] as const;

const testSchema = z.object({
  adapter: z.enum(ADAPTER_VALUES),
  apiKey: z.string().trim().optional(),
  baseUrl: z.string().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  models: z.array(z.string()).optional(), // model IDs the provider will be saved with
  // Bedrock-specific
  awsAccessKeyId: z.string().optional(),
  awsSecretAccessKey: z.string().optional(),
  awsRegion: z.string().optional(),
  useDefaultCredentials: z.boolean().optional(),
});

type RouteParams = { params: Promise<{ workspaceId: string }> };

// Extract a provider's `{ error: { message } }` text from an error response.
// Runs inside the withTimeout operation, so a stalled body read is still bounded
// by the deadline: if the abort fired mid-read, rethrow so withTimeout reports a
// timeout; a merely unparseable/empty body falls back to the HTTP status line.
async function readErrorMessage(res: Response, signal: AbortSignal): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown } | string };
    if (body?.error && typeof body.error === "object" && "message" in body.error) {
      return body.error.message ? String(body.error.message) : undefined;
    }
    if (typeof body?.error === "string") {
      return body.error;
    }
    return undefined;
  } catch (err) {
    if (signal.aborted) throw err;
    return undefined;
  }
}

// Bounded connectivity check for a "list models"-style GET endpoint. Both the
// fetch and the error-body read run under a single deadline.
// With `listIds`, a 200 body is also parsed as an OpenAI-style `{ data: [{ id }] }`
// list; `ids` stays undefined when the body has no such list.
async function checkEndpoint(
  url: string,
  headers: Record<string, string>,
  listIds = false,
): Promise<{ ok: true; ids?: string[] } | { ok: false; error: string; detail?: string }> {
  return withTimeout(async (signal) => {
    const res = await providerFetch(url, { headers, signal, redirect: "error" });
    if (res.ok) {
      if (!listIds) return { ok: true as const };
      try {
        const body = (await res.json()) as { data?: unknown };
        const ids = Array.isArray(body?.data)
          ? body.data.map((m: { id?: unknown }) => String(m?.id))
          : undefined;
        return { ok: true as const, ids };
      } catch (err) {
        if (signal.aborted) throw err;
        return { ok: true as const };
      }
    }

    // Check status before reading the body — 401/403 never need the provider's message.
    if (res.status === 401) {
      return { ok: false as const, error: "Invalid API key" };
    }
    if (res.status === 403) {
      return { ok: false as const, error: "API lacks permission" };
    }

    const message = await readErrorMessage(res, signal);
    const isGoogleInvalidKey = /api key not valid/i.test(message ?? "");

    let normalizedError: string;
    let errorDetail: string | undefined;
    if (res.status === 400 && isGoogleInvalidKey) {
      // Google's machine-readable API_KEY_INVALID lives in error.details[].reason, which
      // readErrorMessage does not surface — so match the prose in error.message instead.
      normalizedError = "Invalid API key";
    } else if (res.status === 400 && message && /incorrect api key/i.test(message)) {
      // xAI returns 400 with a plain-string error mentioning "Incorrect API key".
      normalizedError = "Invalid API key";
    } else {
      normalizedError = "Connection failed";
      errorDetail = message ?? `HTTP ${res.status}: ${res.statusText}`;
    }
    return { ok: false as const, error: normalizedError, detail: errorDetail };
  });
}

function adapterBaseUrl(adapter: string, baseUrl?: string): string {
  return (baseUrl || ADAPTER_DEFAULT_BASE_URL[adapter]).replace(/\/$/, "");
}

// Same Azure base URL rewrite pi-ai applies at runtime.
function azureBaseUrl(baseUrl: string): string {
  const base = adapterBaseUrl(LLMAdapter.AZURE, baseUrl);
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return base;
  }
  const isAzureHost = [".openai.azure.com", ".cognitiveservices.azure.com", ".ai.azure.com"].some(
    (suffix) => url.hostname.endsWith(suffix),
  );
  const path = url.pathname.replace(/\/+$/, "");
  if (isAzureHost && ["", "/openai", "/openai/v1/responses"].includes(path)) {
    return `${url.origin}/openai/v1`;
  }
  return base;
}

// A Base URL on another host than the adapter's default points at a self-hosted
// or proxied server (Ollama, vLLM, LiteLLM), which only serves the models it lists.
function isCustomHost(adapter: string, baseUrl?: string): boolean {
  if (!baseUrl) return false;
  try {
    return new URL(baseUrl).host !== new URL(ADAPTER_DEFAULT_BASE_URL[adapter]).host;
  } catch {
    return false;
  }
}

// Ollama lists `name:latest` but also serves the bare `name`. Only the listed side
// gets the alias: a configured `name:latest` must be listed as is.
const withBareLatest = (ids: string[]) => ids.flatMap((id) => [id, id.replace(/:latest$/, "")]);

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

  return withWorkspaceRateLimit(workspaceId, () => testProvider(request, workspaceId));
}

async function testProvider(request: NextRequest, workspaceId: string) {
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

  const { adapter, baseUrl, awsAccessKeyId, awsSecretAccessKey, useDefaultCredentials } =
    result.data;

  // A connectivity check must not turn a write-only stored key into an outbound credential.
  const apiKey = result.data.apiKey;
  if (adapter !== "amazon-bedrock" && !apiKey) {
    return successResponse({
      success: false,
      error: "Re-enter the API key to test this connection.",
    });
  }

  try {
    if (baseUrl) assertPublicProviderUrl(baseUrl);
    switch (adapter) {
      case "openai": {
        const openaiBase = adapterBaseUrl(adapter, baseUrl);
        const url = `${openaiBase}/models`;
        const models = (result.data.models ?? []).map((m) => m.trim()).filter(Boolean);
        const listIds = models.length > 0 && isCustomHost(adapter, baseUrl);
        const check = await checkEndpoint(url, { Authorization: `Bearer ${apiKey}` }, listIds);
        if (!check.ok)
          return successResponse({ success: false, error: check.error, detail: check.detail });
        // Reachable is not enough: a server that enforces model names answers
        // 404 on every call to a model it doesn't serve.
        if (check.ids) {
          const served = new Set(withBareLatest(check.ids));
          const missing = models.filter((m) => !served.has(m));
          if (missing.length > 0) {
            return successResponse({
              success: false,
              error: `Connected, but the server doesn't serve: ${missing.join(", ")}`,
              detail: check.ids.length
                ? `Available models: ${check.ids.slice(0, 20).join(", ")}`
                : "The server lists no models",
            });
          }
        }
        break;
      }

      case "anthropic": {
        // Anthropic has no list-models endpoint; a minimal message call only
        // distinguishes an invalid key (401) from a reachable provider.
        const anthropicBase = adapterBaseUrl(adapter, baseUrl);
        const check = await withTimeout(async (signal) => {
          const res = await providerFetch(`${anthropicBase}/v1/messages`, {
            method: "POST",
            redirect: "error",
            headers: {
              "x-api-key": apiKey || "",
              "anthropic-version": "2023-06-01",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: "claude-haiku-4-5",
              max_tokens: 1,
              messages: [{ role: "user", content: "hi" }],
            }),
            signal,
          });
          if (res.ok) return { invalid: false as const };
          if (res.status === 401) return { invalid: true as const, error: "Invalid API key" };
          if (res.status === 403) return { invalid: true as const, error: "API lacks permission" };
          return { invalid: false as const };
        });
        if (check.invalid) return successResponse({ success: false, error: check.error });
        break;
      }

      case "google": {
        const googleBase = adapterBaseUrl(adapter, baseUrl);
        const check = await checkEndpoint(`${googleBase}/models`, {
          "x-goog-api-key": apiKey || "",
        });
        if (!check.ok)
          return successResponse({ success: false, error: check.error, detail: check.detail });
        break;
      }

      case "azure": {
        if (!baseUrl) {
          return successResponse({
            success: false,
            error: "Base URL is required for Azure OpenAI",
          });
        }
        const check = await checkEndpoint(`${azureBaseUrl(baseUrl)}/models?api-version=v1`, {
          "api-key": apiKey || "",
        });
        if (!check.ok)
          return successResponse({ success: false, error: check.error, detail: check.detail });
        break;
      }

      case "amazon-bedrock": {
        // For Bedrock, validate credential format. No network request is made,
        // so this branch intentionally runs outside withTimeout.
        if (useDefaultCredentials) {
          // Cannot fully validate server-side without AWS SDK; accept as valid format
          break;
        }
        if (!awsAccessKeyId || !awsSecretAccessKey) {
          return successResponse({
            success: false,
            error: "AWS Access Key ID and Secret Access Key are required",
          });
        }
        if (!awsAccessKeyId.startsWith("AKIA") && !awsAccessKeyId.startsWith("ASIA")) {
          return successResponse({
            success: false,
            error: "Invalid AWS Access Key ID format",
          });
        }
        break;
      }

      case "deepseek": {
        const deepseekBase = adapterBaseUrl(adapter, baseUrl);
        const check = await checkEndpoint(`${deepseekBase}/models`, {
          Authorization: `Bearer ${apiKey}`,
        });
        if (!check.ok)
          return successResponse({ success: false, error: check.error, detail: check.detail });
        break;
      }

      case "openrouter": {
        const openrouterBase = adapterBaseUrl(adapter, baseUrl);
        const check = await checkEndpoint(`${openrouterBase}/models`, {
          Authorization: `Bearer ${apiKey}`,
        });
        if (!check.ok)
          return successResponse({ success: false, error: check.error, detail: check.detail });
        break;
      }

      case "xai": {
        const xaiBase = adapterBaseUrl(adapter, baseUrl);
        const check = await checkEndpoint(`${xaiBase}/models`, {
          Authorization: `Bearer ${apiKey}`,
        });
        if (!check.ok)
          return successResponse({ success: false, error: check.error, detail: check.detail });
        break;
      }

      case "moonshot": {
        const moonshotBase = adapterBaseUrl(adapter, baseUrl);
        const check = await checkEndpoint(`${moonshotBase}/models`, {
          Authorization: `Bearer ${apiKey}`,
        });
        if (!check.ok)
          return successResponse({ success: false, error: check.error, detail: check.detail });
        break;
      }

      case "zai": {
        const zaiBase = adapterBaseUrl(adapter, baseUrl);
        const check = await checkEndpoint(`${zaiBase}/models`, {
          Authorization: `Bearer ${apiKey}`,
        });
        if (!check.ok)
          return successResponse({ success: false, error: check.error, detail: check.detail });
        break;
      }

      case "typesafe": {
        // GET /models answers 401 for a bad key. Only the status is checked: the
        // list names aliases (jev-latest), not every version /systemone accepts.
        const typesafeBase = adapterBaseUrl(adapter, baseUrl);
        const check = await checkEndpoint(`${typesafeBase}/models`, {
          Authorization: `Bearer ${apiKey}`,
        });
        if (!check.ok)
          return successResponse({ success: false, error: check.error, detail: check.detail });
        break;
      }
    }

    return successResponse({ success: true });
  } catch (err) {
    if (
      err instanceof InvalidProviderUrlError ||
      (err instanceof Error && err.cause instanceof InvalidProviderUrlError)
    ) {
      return errorResponse(new InvalidProviderUrlError().message, 400);
    }
    // A timeout message stands on its own as a headline. Transport failures
    // ("fetch failed", "ECONNREFUSED") are raw runtime text, so they belong in
    // the detail line under a normalized headline.
    if (err instanceof TimeoutError) {
      return successResponse({ success: false, error: err.message });
    }
    return successResponse({
      success: false,
      error: "Connection failed",
      detail: err instanceof Error ? err.message : undefined,
    });
  }
}
export const POST = withImpersonationPolicy(handlePOST);
