import { NextResponse } from "next/server";
import { prisma } from "@traceroot/core";
import { hashApiKey } from "@/lib/api-keys";
import { verifyInternalSecret } from "@/lib/internal-secret";
import { isCloud } from "@/lib/server/cloud";

/**
 * Bearer-API-key authentication for the public API surface.
 *
 * On cloud this surface is internal to the metered Python gateway. The gateway
 * authenticates itself and forwards the caller's Bearer token, so the key is
 * still re-validated by the one place that owns the key store. Self-hosted
 * deployments may also call it directly.
 *
 * This deliberately mirrors `internal/validate-api-key` (same lookup, same
 * rejection reasons, same `lastUseTime` bookkeeping). It is a separate function
 * only because that route is secret-authenticated for server-to-server use and
 * answers `{valid}` with HTTP 200, whereas a public route must answer with a
 * real 401. Any change to what makes a key acceptable belongs in both.
 */

/**
 * What a key is allowed to do.
 *
 * Deliberately three ordered levels, not a permission matrix: each includes the
 * one below it (`read < ingest < admin`). `read` is a key that can read project
 * data but not write it — for exports, BI tools, scripts and CI that only need
 * to look. `ingest` is the credential an instrumented
 * application carries — it must be able to send telemetry and read, and nothing
 * else, because it ships to wherever that application runs. `admin` is
 * everything the project allows. Anything finer is speculation until a real
 * caller needs it.
 */
export type ApiKeyScope = "read" | "ingest" | "admin";

const SCOPE_ORDER: Record<ApiKeyScope, number> = { read: 0, ingest: 1, admin: 2 };

/** Whether a key of scope `held` may do what `required` allows. Compares by order. */
function scopeCovers(held: ApiKeyScope, required: ApiKeyScope): boolean {
  return SCOPE_ORDER[held] >= SCOPE_ORDER[required];
}

/**
 * Narrows an arbitrary stored value. An exact `"read"` or `"admin"` is itself;
 * anything else (another casing, an unknown value, null) fails closed to
 * `ingest`, which is what every key could do before scopes were narrowed.
 *
 * `read` must be recognised and enforced here, and by `parse_scope` in the
 * Python service, *before* any key can be minted with it: a build that does not
 * know `read` narrows it to `ingest` like any other unknown value, and `ingest`
 * can write. `internal/validate-api-key` refuses a `read` key to a caller that
 * does not declare it understands the scope, for the same reason.
 */
export function parseScope(value: unknown): ApiKeyScope {
  return value === "read" ? "read" : value === "admin" ? "admin" : "ingest";
}

/** The read-only refusal text, shared verbatim by both public surfaces and the Python service. */
export const READ_ONLY_KEY_MESSAGE =
  "This API key is read-only and cannot send telemetry or make changes.";

/**
 * The scope a request needs by default: `read` for a GET/HEAD, `ingest` for
 * anything else. Applied to every request, so a write route that forgets to ask
 * for a scope still refuses a `read` key.
 *
 * Unlike the Python service, which also admits the POST reads the tool curation
 * marks `readOnly` (SQL, widget queries), this treats only GET/HEAD as reads:
 * no Next.js public route is a POST read today. A future POST read under
 * /api/public must be listed here explicitly, or a `read` key will be refused it.
 */
function methodFloor(request: Request): ApiKeyScope {
  // A request with no method is not taken for a read: fail closed.
  const method = request.method?.toUpperCase();
  return method === "GET" || method === "HEAD" ? "read" : "ingest";
}

/** The project a valid public API key grants access to. */
export interface PublicApiKeyAuth {
  /** Project the key belongs to. Every public request is scoped to this. */
  projectId: string;
  projectName: string;
  workspaceId: string;
  /** The id of the key that authenticated — never the key itself. */
  keyId: string;
  /** What this key may do. */
  scope: ApiKeyScope;
}

export type PublicAuthResult =
  | { ok: true; auth: PublicApiKeyAuth }
  | { ok: false; response: NextResponse };

/**
 * Why a key was refused, before any surface has turned it into HTTP.
 *
 * Kept separate from the response so the two public surfaces can keep their own
 * wire contracts over one implementation of *what makes a key acceptable*.
 * `expired` is reported distinctly even though the Bearer surface deliberately
 * collapses it into a flat "invalid" — the distinction has to exist here for a
 * caller that is allowed to make it, and discarding it is each caller's choice.
 */
export type ApiKeyRejection =
  | "missing_token"
  | "gateway_required"
  | "not_found"
  | "project_deleted"
  | "expired"
  | "insufficient_scope"
  | "read_only";

export type ApiKeyResolution =
  | { ok: true; auth: PublicApiKeyAuth }
  | { ok: false; reason: ApiKeyRejection };

/** `{detail}` is the error shape the public API and its SDK clients expect. */
export function publicError(detail: string, status: number): NextResponse {
  return NextResponse.json({ detail }, { status });
}

/** Reads a Bearer token from the Authorization header. */
function bearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header) {
    return null;
  }
  const match = header.match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  return token === undefined || token === "" ? null : token;
}

/**
 * The one place that decides whether an API-key-authenticated request is
 * acceptable, and which project it may act on.
 *
 * Both *public* API-key surfaces resolve their caller through this function:
 * the Bearer public API (`requireApiKeyProject`, below) and the SDK reporting
 * routes under `/api/public` (`requireEvalApiKeyProject` in `lib/eval/auth.ts`).
 * `internal/validate-api-key` is deliberately not one of them: it is
 * secret-authenticated for server-to-server use, answers `{valid}` with HTTP
 * 200, and still runs its own lookup — reporting the raw stored `scope` for the
 * Python service to enforce on its own routes rather than deciding anything
 * here.
 *
 * The scope a request needs is derived from its method (`read` for GET/HEAD,
 * `ingest` otherwise); `require` can only raise that, never lower it. A `read`
 * key refused by the method's floor (a write) is `read_only`; a key that clears
 * the floor but not an explicit `admin` requirement (a `read` key on an admin
 * read included) is `insufficient_scope`.
 *
 * It answers with a reason rather than a response because the surfaces do not
 * agree on the wire: the Bearer public API answers `{detail}` and tells an
 * unauthenticated caller nothing about *why*, while the SDK reporting routes
 * under `/api/public` answer `{error}` with their own longer-standing wording.
 * Those are both contracts with shipped clients, so they stay — but the rules
 * behind them must not be able to drift apart, which is what sharing this does.
 *
 * `lastUseTime` is advisory bookkeeping: a failed write must never fail an
 * otherwise valid request, and it is stamped off the critical path so it never
 * delays one either.
 */
export async function resolveApiKeyProject(
  request: Request,
  options: { require?: ApiKeyScope } = {},
): Promise<ApiKeyResolution> {
  const token = bearerToken(request);
  if (token === null) {
    return { ok: false, reason: "missing_token" };
  }

  if (isCloud() && !verifyInternalSecret(request)) {
    return { ok: false, reason: "gateway_required" };
  }

  const accessKey = await prisma.accessKey.findUnique({
    where: { secretHash: hashApiKey(token) },
    include: {
      project: {
        select: {
          id: true,
          name: true,
          deleteTime: true,
          workspace: { select: { id: true } },
        },
      },
    },
  });

  if (!accessKey) {
    return { ok: false, reason: "not_found" };
  }
  if (accessKey.project.deleteTime) {
    return { ok: false, reason: "project_deleted" };
  }
  if (accessKey.expireTime && accessKey.expireTime < new Date()) {
    return { ok: false, reason: "expired" };
  }

  // Stamped before the scope check, not after: the key is genuine and was in
  // fact used, and only the authorization decision below goes against it.
  //
  // Deliberately not awaited. This function runs on every API-key request,
  // including every SDK telemetry report, and the stamp is advisory display
  // data — it has no business adding a write round-trip to the caller's
  // latency. The SDK reporting surface already behaved this way before both
  // surfaces shared one resolver; awaiting it here regressed that path.
  //
  // `.catch` is attached synchronously so a failed write can never surface as
  // an unhandled rejection, `Promise.resolve` tolerates a client that answers
  // with a non-promise, and the `try` covers one that throws outright.
  try {
    void Promise.resolve(
      prisma.accessKey.update({
        where: { id: accessKey.id },
        data: { lastUseTime: new Date() },
      }),
    ).catch(() => {
      // A lost stamp is not worth reporting, let alone failing a request over.
    });
  } catch {
    // As above.
  }

  const scope = parseScope(accessKey.scope);

  const floor = methodFloor(request);
  const required =
    options.require !== undefined && !scopeCovers(floor, options.require) ? options.require : floor;
  if (!scopeCovers(scope, required)) {
    // `read_only` only when the method's floor is what refused the key, i.e. a
    // read key on a write. A read key that clears the floor but not an explicit
    // `admin` requirement (an admin read) is refused for the reason an ingest
    // key is. This matches the Python service, whose central check refuses a
    // read key on any write before an admin dependency runs.
    const readOnly = !scopeCovers(scope, floor);
    return { ok: false, reason: readOnly ? "read_only" : "insufficient_scope" };
  }

  return {
    ok: true,
    auth: {
      projectId: accessKey.project.id,
      projectName: accessKey.project.name,
      workspaceId: accessKey.project.workspace.id,
      keyId: accessKey.id,
      scope,
    },
  };
}

/**
 * Authenticates a Bearer public API request and resolves the project it may act
 * on.
 *
 * Returns a discriminated result rather than throwing so each route decides how
 * to respond, and so the failure path is impossible to forget.
 *
 * Every *credential* rejection — the key does not exist, has expired, or
 * belongs to a deleted project — is the same flat 401 that says nothing about
 * which of the three it was: telling an unauthenticated caller that much is
 * free reconnaissance. The two refusals that are not about the credential say
 * more, deliberately: a missing Authorization header names itself, because a
 * caller who presented nothing has nothing to learn, and a key that is genuine
 * but under-scoped gets a 403 rather than a 401.
 */
export async function requireApiKeyProject(
  request: Request,
  options: { require?: ApiKeyScope } = {},
): Promise<PublicAuthResult> {
  const result = await resolveApiKeyProject(request, options);
  if (result.ok) {
    return { ok: true, auth: result.auth };
  }

  switch (result.reason) {
    case "gateway_required":
      return {
        ok: false,
        response: publicError("Use the public API gateway at /api/v1/public.", 403),
      };
    case "missing_token":
      return {
        ok: false,
        response: publicError("Missing or malformed Authorization header", 401),
      };
    // A scope check is an authorization failure, not an authentication one: the
    // key is genuine and the caller should be told plainly what it lacks, rather
    // than being sent to re-authenticate with a credential that will never work.
    case "insufficient_scope":
      return {
        ok: false,
        response: publicError(
          "This API key is scoped to telemetry ingestion and cannot manage project settings.",
          403,
        ),
      };
    case "read_only":
      return { ok: false, response: publicError(READ_ONLY_KEY_MESSAGE, 403) };
    default:
      return { ok: false, response: publicError("Invalid API key", 401) };
  }
}
