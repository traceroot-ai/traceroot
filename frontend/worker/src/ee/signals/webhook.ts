import { decryptKey } from "@traceroot/core";
import { buildSignalWebhookBodies, sendSignalWebhook } from "@traceroot/core/signal-webhook";
import type { DigestItem } from "./digest.js";
import { signalUrl } from "./digest-render.js";

/** All parts of one digest together get this long; later parts are skipped past it. */
const DELIVERY_BUDGET_MS = 15_000;
/** A part is not started with less than this left, and none runs past the budget. */
const MIN_ATTEMPT_MS = 1_000;

/**
 * Send the digest's new and reopened signals to the project's webhook: one
 * signed request for the window (more only past 50 signals). Never throws and
 * never retries: a failure is logged by class and the caller carries on. Logs
 * carry the project id and a reason, never the URL, the body or the secret.
 */
export async function deliverSignalWebhook(params: {
  projectId: string;
  webhook: { url: string; encryptedSecret: string };
  items: readonly DigestItem[];
}): Promise<boolean> {
  const { projectId, webhook, items } = params;
  try {
    let secret: string;
    try {
      secret = decryptKey(webhook.encryptedSecret);
    } catch {
      console.error(
        `[Digest] signals webhook failed project=${projectId} reason=secret-unreadable`,
      );
      return false;
    }
    const bodies = buildSignalWebhookBodies({
      projectId,
      signals: items.map((i) => ({
        signalId: i.signalId,
        title: i.title,
        summary: i.summary,
        hitCount: i.hitCount,
        detectorName: i.detectorName,
        kind: i.kind,
      })),
      now: new Date(),
      signalUrl: (signalId) => signalUrl(projectId, { signalId }),
    });
    const started = Date.now();
    for (const body of bodies) {
      const remaining = DELIVERY_BUDGET_MS - (Date.now() - started);
      if (remaining < MIN_ATTEMPT_MS) {
        console.error(
          `[Digest] signals webhook failed project=${projectId} reason=deadline part=${body.part}/${body.parts}`,
        );
        return false;
      }
      const result = await sendSignalWebhook({
        url: webhook.url,
        secret,
        body: JSON.stringify(body),
        timeoutMs: remaining,
      });
      if (!result.ok) {
        console.error(
          `[Digest] signals webhook failed project=${projectId} reason=${result.reason ?? "unknown"}` +
            `${result.status ? ` status=${result.status}` : ""} part=${body.part}/${body.parts}`,
        );
        return false; // the remaining parts are skipped; nothing is retried
      }
    }
    console.log(
      `[Digest] sent signals webhook project=${projectId} signals=${items.length} requests=${bodies.length}`,
    );
    return true;
  } catch {
    console.error(`[Digest] signals webhook failed project=${projectId} reason=unexpected-error`);
    return false;
  }
}
