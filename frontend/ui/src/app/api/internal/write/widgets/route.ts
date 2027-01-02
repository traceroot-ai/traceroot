import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  oauthClientIdField,
  parseInternalWrite,
  provenanceOf,
  serviceErrorResponse,
} from "@/lib/internal-write-route";
import { WIDGET_TYPES } from "@/features/dashboards/types";
import { createWidget } from "@/lib/write-services/dashboards";

// Shape-level checks only: the deep field validation (length caps, exact
// messages) lives in the write service, whose 400s pass through unchanged.
const bodySchema = z.object({
  // The string-typed error covers missing/wrong-type input too, so the
  // surfaced message is deterministic whether the field is absent or empty.
  actorUserId: z.string("actorUserId is required").min(1, "actorUserId is required"),
  projectId: z.string("projectId is required").min(1, "projectId is required"),
  dashboardId: z.string("dashboardId is required").min(1, "dashboardId is required"),
  title: z.string("title is required").min(1, "title is required"),
  type: z.enum(WIDGET_TYPES),
  spec: z.record(z.string(), z.unknown()),
  displayConfig: z.record(z.string(), z.unknown()).optional(),
  // In the MCP write set, so it also takes `mcp`.
  transport: z.enum(["public-api", "agent", "mcp"]),
  agentSessionId: z.string().min(1).optional(),
  oauthClientId: oauthClientIdField,
});

// POST /api/internal/write/widgets — trusted-caller write. The caller
// (the public API route or the agent binding) has already authenticated the
// actor; trust is the X-Internal-Secret plus that verified identity. The
// role/validation decision itself lives in the write service. Never log ids.
export async function POST(request: NextRequest) {
  const parsed = await parseInternalWrite(request, bodySchema);
  if (!parsed.ok) return parsed.response;
  const { transport, agentSessionId, oauthClientId, ...fields } = parsed.data;
  const result = await createWidget({
    ...fields,
    provenance: provenanceOf({ transport, agentSessionId, oauthClientId }),
  });
  if (!result.ok) return serviceErrorResponse(result);
  return NextResponse.json({ created: result.created, widget: result.data });
}
