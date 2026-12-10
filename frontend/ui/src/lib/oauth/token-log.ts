import { isAPIError } from "better-auth/api";
import { z } from "zod";
import { captureServerEvent } from "@/lib/posthog-server";

// What a token request, its refusal (RFC 6749 §5.2) and its token (§5.1) say
// about it. A field of the wrong type reads as absent. No token, code, verifier
// or assertion is read.
const requestSchema = z
  .object({
    grant_type: z.string().optional().catch(undefined),
    client_id: z.string().optional().catch(undefined),
  })
  .catch({});

const refusalSchema = z
  .object({
    error: z.string().optional().catch(undefined),
    error_description: z.string().optional().catch(undefined),
    code: z.string().optional().catch(undefined),
    message: z.string().optional().catch(undefined),
  })
  .catch({});

const issuedSchema = z
  .object({
    access_token: z.string().optional().catch(undefined),
    refresh_token: z.string().optional().catch(undefined),
    scope: z.string().optional().catch(undefined),
  })
  .catch({});

// Cut short: the client sends client_id, so it may be long or hold a newline.
const cut = (value: string | undefined) => (value ?? "").slice(0, 300);
const quote = (value: string | undefined) => JSON.stringify(cut(value));

// client_secret_basic sends the client id in the Authorization header, not the
// body (RFC 6749 §2.3.1). Only the part before the colon is read.
function basicAuthClientId(headers: Headers | undefined): string | undefined {
  const value = headers?.get("authorization");
  if (!value || !/^basic /i.test(value)) return undefined;
  try {
    const decoded = Buffer.from(value.slice(6).trim(), "base64").toString("utf8");
    const id = decoded.slice(0, Math.max(decoded.indexOf(":"), 0));
    return id ? decodeURIComponent(id) : undefined;
  } catch {
    return undefined;
  }
}

function describeRequest(body: unknown, headers: Headers | undefined) {
  const { grant_type, client_id = basicAuthClientId(headers) } = requestSchema.parse(body);
  return {
    fields: { grant_type: cut(grant_type), client_id: cut(client_id) },
    line: `grant_type=${quote(grant_type)} client_id=${quote(client_id)}`,
  };
}

// Anyone can call the token endpoint with any client_id, so every event shares
// one distinct id, with the client as a property, and needs no person profile.
const DISTINCT_ID = "oauth-token-endpoint";

function capture(event: string, properties: Record<string, unknown>) {
  captureServerEvent(DISTINCT_ID, event, {
    ...properties,
    $process_person_profile: false,
  });
}

/** Logs a token request as it arrives, before anything can refuse it. */
export function logTokenRequest(body: unknown, headers?: Headers): void {
  console.info(`[oauth] token request: ${describeRequest(body, headers).line}`);
}

/**
 * Logs what the token endpoint answered and records it as an event, which
 * outlives the pod's logs: a refusal with its reason, or an issued token, so a
 * failed connection can be told apart from a request that never arrived.
 */
export function logTokenResult(returned: unknown, body: unknown, headers?: Headers): void {
  const request = describeRequest(body, headers);
  if (isAPIError(returned)) {
    const reason = refusalSchema.parse(returned.body);
    const error = reason.error ?? reason.code;
    const description = reason.error_description ?? reason.message;
    console.warn(
      `[oauth] token request refused: status=${returned.statusCode} error=${quote(error)} ` +
        `error_description=${quote(description)} ${request.line}`,
    );
    capture("oauth_token_refused", {
      ...request.fields,
      status: returned.statusCode,
      error: cut(error),
      error_description: cut(description),
    });
    return;
  }
  const issued = issuedSchema.parse(returned);
  if (!issued.access_token) return;
  const refreshToken = issued.refresh_token !== undefined;
  console.info(
    `[oauth] token issued: ${request.line} scope=${quote(issued.scope)} ` +
      `refresh_token=${refreshToken ? "yes" : "no"}`,
  );
  capture("oauth_token_issued", {
    ...request.fields,
    scope: cut(issued.scope),
    refresh_token: refreshToken,
  });
}
