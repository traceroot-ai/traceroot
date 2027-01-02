/**
 * The contract every internal write route shares. The caller (the public API
 * route or the agent binding, and through the cookie routes the web app) has
 * already authenticated the actor; trust is the X-Internal-Secret plus that
 * verified identity. The role and validation decisions live in the write
 * service, whose 400s pass through unchanged, so the schemas here are
 * shape-level only: re-declaring a range would shadow the service's message
 * with zod's generic text. Never log ids.
 */
import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import type { Provenance } from "@/lib/write-services/types";

/** The string-typed error covers missing/wrong-type input too, so the
 *  surfaced message is deterministic whether the field is absent or empty. */
export const requiredId = (field: string) =>
  z.string(`${field} is required`).min(1, `${field} is required`);

/** The envelope beside the resource fields: who acts, and over which transport. */
export const envelopeShape = {
  actorUserId: requiredId("actorUserId"),
  transport: z.enum(["public-api", "agent", "ui"]),
  agentSessionId: z.string().min(1).optional(),
};

/** The envelope of a project-scoped write. */
export const projectEnvelopeShape = { ...envelopeShape, projectId: requiredId("projectId") };

/**
 * The client field of a route in the MCP write set (set_signal_status,
 * create_detector, create_widget). Only those routes add `"mcp"` to their
 * transport enum, because only their services record the client
 * (`auditProvenance`); every other route refuses `mcp`. Whether the field
 * may or must be present is `parseInternalWrite`'s rule.
 */
export const oauthClientIdField = z.string().min(1).optional();

export const OAUTH_CLIENT_REQUIRED_MESSAGE = "oauthClientId is required with transport mcp";
export const OAUTH_CLIENT_REFUSED_MESSAGE = "oauthClientId is only accepted with transport mcp";

/**
 * `oauthClientId` names the assistant behind an `mcp` write and nothing else:
 * required with `mcp`, refused with every other transport. It reads the body
 * itself, so a route whose schema leaves the field out (and would strip it)
 * still refuses it.
 */
function oauthClientProblem(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const { transport, oauthClientId } = body as Record<string, unknown>;
  if (transport === "mcp") {
    return typeof oauthClientId === "string" && oauthClientId.length > 0
      ? null
      : OAUTH_CLIENT_REQUIRED_MESSAGE;
  }
  return oauthClientId === undefined ? null : OAUTH_CLIENT_REFUSED_MESSAGE;
}

export type ParsedInternalWrite<S extends z.ZodType> =
  | { ok: true; data: z.output<S>; raw: unknown }
  | { ok: false; response: NextResponse };

/**
 * Secret check, JSON parse, the OAuth client rule, then the
 * envelope-plus-fields schema, each answered with the same status and message
 * every internal write uses. `raw` is the parsed body before the schema, for
 * routes that forward it whole (the alert rule rides beside the envelope in
 * one flat body).
 */
export async function parseInternalWrite<S extends z.ZodType>(
  request: NextRequest,
  schema: S,
): Promise<ParsedInternalWrite<S>> {
  if (!verifyInternalSecret(request)) {
    return { ok: false, response: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
  }
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return { ok: false, response: NextResponse.json({ error: "Invalid JSON" }, { status: 400 }) };
  }
  const clientProblem = oauthClientProblem(raw);
  if (clientProblem) {
    return { ok: false, response: NextResponse.json({ error: clientProblem }, { status: 400 }) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      response: NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 }),
    };
  }
  return { ok: true, data: parsed.data, raw };
}

export function provenanceOf(envelope: {
  transport: Provenance["transport"];
  agentSessionId?: string;
  oauthClientId?: string;
}): Provenance {
  return {
    transport: envelope.transport,
    agentSessionId: envelope.agentSessionId ?? null,
    ...(envelope.oauthClientId ? { oauthClientId: envelope.oauthClientId } : {}),
  };
}

export function serviceErrorResponse(result: { status: number; error: string }): NextResponse {
  return NextResponse.json({ error: result.error }, { status: result.status });
}
