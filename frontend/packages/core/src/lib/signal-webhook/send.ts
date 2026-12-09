import { request } from "node:https";
import type { LookupFunction } from "node:net";
import {
  checkWebhookUrl,
  isBlockedAddress,
  resolvePublicAddresses,
  systemResolver,
  type AddressResolver,
  type WebhookFailureReason,
} from "./url-guard.ts";
import { signWebhookBody } from "./sign.ts";

export const WEBHOOK_TIMEOUT_MS = 5_000;
export const WEBHOOK_USER_AGENT = "TraceRoot-Webhook/1";

export interface WebhookSendResult {
  ok: boolean;
  /** The HTTP status when the receiver answered. */
  status?: number;
  /** Set when ok is false. A class of failure, never raw error text. */
  reason?: WebhookFailureReason;
  durationMs: number;
}

export interface SenderOptions {
  /** Test seams. Production code uses the defaults, which enforce the full address policy. */
  resolve?: AddressResolver;
  isBlocked?: (address: string) => boolean;
  /** Extra trusted CA, for the TLS tests only. */
  ca?: string;
  timeoutMs?: number;
}

const TLS_CODES =
  /^(ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_|HOSTNAME_MISMATCH|ERR_SSL)/;

function classify(error: unknown): WebhookFailureReason {
  const code = String((error as { code?: unknown })?.code ?? "");
  if (TLS_CODES.test(code)) return "tls-error";
  if (code === "ETIMEDOUT" || code === "ESOCKETTIMEDOUT") return "timeout";
  return "connect-failed";
}

/**
 * Build the sender. One POST of the exact body, signed, to a public https
 * endpoint: the host is resolved once and every address must be public, the
 * connection goes to those addresses only, redirects are never followed and
 * the response body is never read.
 */
export function createSignalWebhookSender(options: SenderOptions = {}) {
  const resolve = options.resolve ?? systemResolver;
  const blocked = options.isBlocked ?? isBlockedAddress;
  const defaultTimeoutMs = options.timeoutMs ?? WEBHOOK_TIMEOUT_MS;

  return async function send(input: {
    url: string;
    secret: string;
    body: string;
    /** A tighter limit for this request, never a looser one. */
    timeoutMs?: number;
  }): Promise<WebhookSendResult> {
    const timeoutMs = Math.min(defaultTimeoutMs, input.timeoutMs ?? defaultTimeoutMs);
    const started = Date.now();
    const done = (r: Omit<WebhookSendResult, "durationMs">): WebhookSendResult => ({
      ...r,
      durationMs: Date.now() - started,
    });

    const checked = checkWebhookUrl(input.url);
    if (!checked.ok) return done({ ok: false, reason: checked.reason });
    const target = checked.url;
    const host = target.hostname.replace(/^\[|\]$/g, "");

    const isLiteral = /^[0-9.]+$/.test(host) || host.includes(":");
    // One deadline covers name resolution and the request, so a resolver that
    // never answers cannot hold the digest.
    let resolveTimer: NodeJS.Timeout | undefined;
    const resolved = isLiteral
      ? ({ ok: true, addresses: [{ address: host, family: host.includes(":") ? 6 : 4 }] } as const)
      : await Promise.race([
          resolvePublicAddresses(host, resolve, blocked),
          new Promise<{ ok: false; reason: "timeout" }>((resolveTimeout) => {
            resolveTimer = setTimeout(
              () => resolveTimeout({ ok: false, reason: "timeout" }),
              timeoutMs,
            );
          }),
        ]).finally(() => clearTimeout(resolveTimer));
    if (!resolved.ok) return done({ ok: false, reason: resolved.reason });
    const addresses = resolved.addresses;

    // Connect to the addresses that were checked, whatever DNS says later.
    const pinned: LookupFunction = (_hostname, opts, callback) => {
      if (opts?.all) {
        (callback as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
      } else {
        callback(null, addresses[0].address, addresses[0].family);
      }
    };

    const body = Buffer.from(input.body, "utf8");
    const headers = {
      "Content-Type": "application/json",
      "Content-Length": String(body.length),
      "User-Agent": WEBHOOK_USER_AGENT,
      ...signWebhookBody(input.secret, input.body),
    };

    return new Promise<WebhookSendResult>((resolveResult) => {
      let finished = false;
      const finish = (r: Omit<WebhookSendResult, "durationMs">) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        req.destroy();
        resolveResult(done(r));
      };
      const req = request(
        {
          protocol: "https:",
          hostname: host,
          port: target.port || 443,
          path: `${target.pathname}${target.search}`,
          method: "POST",
          headers,
          lookup: pinned,
          agent: false,
          ca: options.ca,
          servername: isLiteral ? undefined : host,
        },
        (res) => {
          // The status line is all that is used; the body is dropped unread.
          const status = res.statusCode ?? 0;
          if (status >= 200 && status < 300) finish({ ok: true, status });
          else if (status >= 300 && status < 400) {
            finish({ ok: false, status, reason: "redirect-not-followed" });
          } else finish({ ok: false, status, reason: "http-error" });
        },
      );
      const remaining = Math.max(1, timeoutMs - (Date.now() - started));
      const timer = setTimeout(() => finish({ ok: false, reason: "timeout" }), remaining);
      req.on("error", (e) => finish({ ok: false, reason: classify(e) }));
      req.end(body);
    });
  };
}

/** The sender every caller uses: full address policy, 5 seconds for resolution and request together. */
export const sendSignalWebhook = createSignalWebhookSender();
