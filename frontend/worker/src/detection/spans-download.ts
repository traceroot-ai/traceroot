/**
 * Downloads a trace's spans from the Python backend's internal API.
 *
 * The download reuses pooled keep-alive connections, which the backend closes after 5 s
 * idle. A pooled socket reused just as that close arrives (likelier after a long synchronous
 * judge-input build has held the event loop) fails with a socket error, and the backend never
 * serves the request. The GET is idempotent, so such a failure is retried once on a new
 * connection; HTTP status errors are not retried, and a second failure throws.
 */
import { UnrecoverableError } from "bullmq";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const BACKEND_URL = process.env.BACKEND_INTERNAL_URL || "http://localhost:8000";
const INTERNAL_API_SECRET = process.env.INTERNAL_API_SECRET || "";

const STALE_SOCKET_CODES = new Set(["UND_ERR_SOCKET", "UND_ERR_CLOSED", "ECONNRESET", "EPIPE"]);

/**
 * Total wall-clock deadline for detector-run internal GETs (spans-jsonl primary and
 * time-since-last-span). Chosen to match the stale-socket retry path's 300s *socket idle*
 * timeout so a legitimate large download is not cut off more aggressively on the primary
 * path than on retry. Quiescence responses are tiny and finish well under this.
 *
 * This is a total AbortSignal deadline (headers + body), not an idle-only socket timeout.
 * The retry helper below keeps its own `timeout: 300_000` idle timer — unchanged — because
 * it uses node:http, not fetch+AbortSignal.
 *
 * Override with INTERNAL_FETCH_TIMEOUT_MS (positive finite number). Invalid values throw
 * at module load (fail closed).
 */
export function resolveInternalFetchTimeoutMs(
  raw: string | undefined = process.env.INTERNAL_FETCH_TIMEOUT_MS,
): number {
  if (raw === undefined || raw === "") return 300_000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(
      `INTERNAL_FETCH_TIMEOUT_MS must be a positive finite number (got ${JSON.stringify(raw)})`,
    );
  }
  return n;
}

export const INTERNAL_FETCH_TIMEOUT_MS = resolveInternalFetchTimeoutMs();

/** True when fetch/undici aborted due to AbortSignal (deadline or caller abort). */
export function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = (err as { name?: string }).name;
  if (name === "AbortError" || name === "TimeoutError") return true;
  const code = (err as { code?: string }).code;
  return code === "ABORT_ERR";
}

/** The code of a fetch error caused by the server closing the socket (before or mid-body), else undefined. */
function staleSocketCode(err: unknown): string | undefined {
  const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && STALE_SOCKET_CODES.has(code) ? code : undefined;
}

export async function downloadSpansJsonl(projectId: string, traceId: string): Promise<string> {
  // Path-only in errors/logs — never the secret header or a secret-bearing query.
  const path = `/api/v1/internal/traces/${traceId}/spans-jsonl`;
  const url = `${BACKEND_URL}${path}?project_id=${projectId}`;
  const headers = { "X-Internal-Secret": INTERNAL_API_SECRET };
  // Abort covers headers and body: a server that stalls after 200 still frees the slot.
  // On abort we throw — never return empty spans that would let the judge run on nothing.
  const signal = AbortSignal.timeout(INTERNAL_FETCH_TIMEOUT_MS);
  let status: number;
  try {
    const response = await fetch(url, { headers, signal });
    if (response.ok) return await response.text();
    status = response.status;
  } catch (err) {
    if (isAbortError(err) || signal.aborted) {
      throw new Error(
        `spans-jsonl timed out after ${INTERNAL_FETCH_TIMEOUT_MS}ms for trace ${traceId}`,
      );
    }
    const code = staleSocketCode(err);
    if (!code) throw err;
    console.warn(`[Detector] GET ${path} failed (${code}); retrying once on a new connection`);
    const retried = await getOnNewConnection(url, { ...headers, "Accept-Encoding": "identity" });
    if (retried.status >= 200 && retried.status < 300) return retried.body;
    status = retried.status;
  }
  const message = `Failed to download spans for trace ${traceId}: HTTP ${status}`;
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    throw new UnrecoverableError(message);
  }
  throw new Error(message);
}

/** GET over a new connection that is closed afterwards (`agent: false`), so no pooled socket is reused. */
function getOnNewConnection(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const send = url.startsWith("https:") ? httpsRequest : httpRequest;
    // node:http has no default timeout; match fetch's 300 s idle limit so a stalled retry can't hang the job.
    // Kept as a socket idle timeout (separate from INTERNAL_FETCH_TIMEOUT_MS total deadline on the primary fetch).
    const req = send(url, { headers, agent: false, timeout: 300_000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`No data from backend for 300 s`)));
    req.on("error", reject);
    req.end();
  });
}
