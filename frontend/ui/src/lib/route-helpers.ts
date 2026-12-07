import type { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { isPlainObject } from "@/lib/is-plain-object";
import {
  errorResponse,
  requireAuth,
  requireProjectAccess,
  type AuthenticatedUser,
  type WorkspaceMembership,
  type Role,
} from "@/lib/auth-helpers";

/**
 * Require an authenticated user with access to the project named in the
 * route's params. Resolves the params promise so callers can destructure any
 * additional route segments off `params`.
 *
 * Pass `minRole` on every mutating handler — without it a VIEWER-role member
 * passes the membership check and can write.
 */
export async function requireProjectAuth<P extends { projectId: string }>(
  params: Promise<P>,
  minRole?: Role,
): Promise<
  | { user: AuthenticatedUser; params: P; membership: WorkspaceMembership; error?: never }
  | { user?: never; params?: never; error: NextResponse }
> {
  const authResult = await requireAuth();
  if (authResult.error) return { error: authResult.error };
  const resolved = await params;
  const accessResult = await requireProjectAccess(authResult.user.id, resolved.projectId, minRole);
  if (accessResult.error) return { error: accessResult.error };
  return { user: authResult.user, params: resolved, membership: accessResult.membership };
}

/** The highest `page` a list read accepts, so `page * limit` stays a small, safe offset. */
export const MAX_PAGE = 10_000;

/** `page` (0-based, at most `MAX_PAGE`) and `limit` (1-200, default 50) from the query string. */
export function readPaging(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const rawLimit = parseInt(searchParams.get("limit") ?? "50", 10);
  const rawPage = parseInt(searchParams.get("page") ?? "0", 10);
  return {
    limit: isNaN(rawLimit) ? 50 : Math.min(Math.max(rawLimit, 1), 200),
    page: isNaN(rawPage) ? 0 : Math.min(Math.max(rawPage, 0), MAX_PAGE),
  };
}

/**
 * Parse a request body as a JSON object. Rejects invalid JSON and payloads
 * that aren't destructure-friendly (null, arrays, scalars).
 */
export async function parseJsonObject(
  req: Request,
): Promise<
  { body: Record<string, unknown>; error?: never } | { body?: never; error: NextResponse }
> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return { error: errorResponse("Invalid JSON", 400) };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { error: errorResponse("Body must be a JSON object", 400) };
  }
  return { body: body as Record<string, unknown> };
}

/**
 * True when a Prisma mutation failed because the row was already gone —
 * a concurrent delete between a scoped findFirst and the write. Callers map
 * this to a 404 instead of letting it bubble as a 500.
 */
export function isRecordGone(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2025";
}

/**
 * The reason a cookie-session delete records on its audit row when the web
 * app sends none. The app's confirm dialogs are the consent step on this
 * surface and send no body today; a body carrying `reason` is honored when
 * one arrives.
 */
export const UI_DELETE_REASON = "Deleted from the web app";

/**
 * The optional JSON object a cookie-session delete may carry. No body, a
 * non-object or unparsable JSON all read as an empty object: the web app's
 * deletes send nothing today.
 */
export async function readJsonObject(req: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return {};
  }
  return isPlainObject(body) ? body : {};
}

export async function readDeleteReason(req: Request): Promise<string> {
  const { reason } = await readJsonObject(req);
  return typeof reason === "string" ? reason : UI_DELETE_REASON;
}
