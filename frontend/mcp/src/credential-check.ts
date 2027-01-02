import { createHash } from "node:crypto";

/**
 * Asks the backend whether a bearer credential is accepted, before a request
 * reaches the MCP SDK, so a credential the backend refuses gets an HTTP 401 a
 * client acts on (refresh, or sign in again) instead of a tool error.
 *
 * The probe is `GET /api/v1/public/whoami/check`, which runs the tools' own
 * auth and answers only about the credential: 401 invalid, expired or revoked
 * (an OAuth grant is checked live), 403 genuine without access, 400 a user
 * credential with no project. An accepted answer also says, in `can_write`,
 * whether the connection may make changes in its project.
 *
 * Verdicts are cached briefly by a hash of the credential, never the
 * credential itself: a revoked token is refused again within `ttlMs`.
 */

/** A connection the backend lets make changes, and the project they go to. */
export interface WriteGrant {
  /** The project the credential was granted for; the server sends every write there. */
  projectId: string;
}

/** What the backend said about a credential. */
export type CredentialVerdict =
  /** Refused as invalid, expired or revoked (401): answer the client 401. */
  | { status: "invalid"; detail: string }
  /**
   * Anything else the backend decided: accepted, or a genuine credential it
   * refuses for another reason (403 no access, 400 needs a project). The tool
   * results carry that reason; signing in again would not change it. `write`
   * is set only when the backend accepted the credential with
   * `can_write: true` and named its project; anything else is read-only.
   * `oauth` is set when the backend accepted it as a sign-in, not an API key.
   */
  | { status: "accepted"; write?: WriteGrant; oauth?: true }
  /** No decision (outage, timeout, rate limit): let the request through, uncached. */
  | { status: "unknown" };

export interface CredentialCheckOptions {
  /** Origin of the Python public API (`rest`). */
  backendUrl: string;
  fetchImpl?: typeof fetch;
  /** How long a verdict is reused. */
  ttlMs?: number;
  /** Most verdicts held; the oldest goes first. */
  maxEntries?: number;
  /** Timeout for one probe; past it the verdict is unknown. */
  timeoutMs?: number;
  /** Clock override, for tests. */
  now?: () => number;
}

export const PROBE_PATH = "/api/v1/public/whoami/check";
const DEFAULT_TTL_MS = 30_000;
const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_TIMEOUT_MS = 5_000;
export const INVALID_DETAIL = "The credential is invalid, expired or revoked";

type Cached = { verdict: CredentialVerdict; expiresAt: number };

export class CredentialCheck {
  private readonly cache = new Map<string, Cached>();
  private readonly inflight = new Map<string, Promise<CredentialVerdict>>();
  private readonly fetchImpl: typeof fetch;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly options: CredentialCheckOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  /** The backend's verdict on `bearer`, from the cache when fresh. */
  async check(bearer: string): Promise<CredentialVerdict> {
    const key = hashCredential(bearer);
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) return cached.verdict;
    this.cache.delete(key);

    // Concurrent requests with one credential share one probe.
    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.probe(bearer).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    const verdict = await pending;
    if (verdict.status !== "unknown") this.remember(key, verdict);
    return verdict;
  }

  private remember(key: string, verdict: CredentialVerdict): void {
    this.cache.delete(key);
    while (this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    this.cache.set(key, { verdict, expiresAt: this.now() + this.ttlMs });
  }

  private async probe(bearer: string): Promise<CredentialVerdict> {
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(PROBE_PATH, this.options.backendUrl).toString(), {
        headers: { Authorization: `Bearer ${bearer}` },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch {
      return { status: "unknown" };
    }
    if (response.status === 401) {
      return { status: "invalid", detail: await detailOf(response) };
    }
    if (response.status === 200) return { status: "accepted", ...(await accessOf(response)) };
    // Drain the body so the connection can be reused.
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 429 || response.status >= 500) return { status: "unknown" };
    return { status: "accepted" };
  }
}

/** The cache key: a credential is never held or logged in the clear. */
function hashCredential(bearer: string): string {
  return createHash("sha256").update(bearer).digest("hex");
}

type ProbeAnswer = { kind?: unknown; can_write?: unknown; project_id?: unknown } | null;

/**
 * What an accepted answer grants. Only `can_write: true`, the boolean, with a
 * project to send the writes to grants writes; a missing or other value, or a
 * body that is not JSON, leaves the connection read-only. `kind: "oauth"` marks
 * a sign-in.
 */
async function accessOf(response: Response): Promise<{ write?: WriteGrant; oauth?: true }> {
  try {
    const body = (await response.json()) as ProbeAnswer;
    const oauth = body?.kind === "oauth" ? { oauth: true as const } : {};
    const projectId = body?.project_id;
    if (body?.can_write === true && typeof projectId === "string" && projectId !== "") {
      return { ...oauth, write: { projectId } };
    }
    return oauth;
  } catch {
    // Not JSON: read-only.
  }
  return {};
}

/** The backend's `detail`, when it is a string; a fixed text otherwise. */
async function detailOf(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { detail?: unknown };
    if (typeof body.detail === "string" && body.detail.trim() !== "") return body.detail;
  } catch {
    // Not JSON: fall through to the fixed text.
  }
  return INVALID_DETAIL;
}
