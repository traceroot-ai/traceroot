/**
 * The project's signal webhook: one signed endpoint that receives the signal
 * digest, next to email and Slack. ADMIN only, because the URL and the secret
 * are administrative settings. The secret is created on the first save, shown
 * once, and kept encrypted; later reads carry only its last four characters.
 */
import type { Prisma } from "@prisma/client";
import { decryptKey, encryptKey, prisma, Role } from "@traceroot/core";
import {
  buildTestWebhookBody,
  checkWebhookUrl,
  generateWebhookSecret,
  resolvePublicAddresses,
  secretLast4,
  sendSignalWebhook,
  WEBHOOK_TIMEOUT_MS,
  type WebhookFailureReason,
} from "@traceroot/core/signal-webhook";
import { isPrismaKnownError } from "@/lib/eval/prisma-errors";
import { runtimeConfig } from "@/lib/runtime-config";
import { writeAudit } from "./audit";
import { requireProjectMember } from "./project-access";
import type { Provenance } from "./types";

export interface SignalWebhookConfig {
  enabled: boolean;
  url: string | null;
  secret_last4: string | null;
}

export interface SignalWebhookTestResult {
  ok: boolean;
  status?: number;
  reason?: WebhookFailureReason;
  duration_ms: number;
}

type Failure = { ok: false; status: 400 | 403 | 404 | 409 | 503; error: string };
type Result<T> = { ok: true; data: T } | Failure;

const REASON_MESSAGE: Record<string, string> = {
  "invalid-url": "The URL must be a public https address without a username or password.",
  "blocked-address":
    "The URL points to a private, loopback or reserved address, which is not allowed.",
  "dns-failure": "The URL's host name could not be resolved.",
};
const NOT_CONFIGURED = "Set up the webhook before testing it.";
const UNREADABLE_SECRET =
  "The stored signing secret cannot be read with this server's encryption key. Remove the webhook and set it up again.";
const NO_ENCRYPTION =
  "Webhook secrets cannot be stored because encryption is not configured on this server.";

const adminAccess = (workspaceId: string) => ({
  minRole: Role.ADMIN,
  workspaceId,
  include: { alertConfig: true } as const,
});

const toConfig = (
  row: {
    webhookEnabled: boolean;
    webhookUrl: string | null;
    webhookSecretLast4: string | null;
  } | null,
): SignalWebhookConfig => ({
  enabled: row?.webhookEnabled ?? false,
  url: row?.webhookUrl ?? null,
  secret_last4: row?.webhookSecretLast4 ?? null,
});

interface StoredWebhook {
  webhookEnabled: boolean;
  webhookUrl: string | null;
  webhookSecretEncrypted: string | null;
  webhookSecretLast4: string | null;
}

interface Target {
  actorUserId: string;
  projectId: string;
  workspaceId: string;
}

async function withAdmin<T>(
  input: Target,
  run: (tx: Prisma.TransactionClient, existing: StoredWebhook | null) => Promise<T>,
): Promise<Failure | { ok: true; value: T }> {
  return prisma.$transaction(async (tx) => {
    const access = await requireProjectMember(
      tx,
      input.projectId,
      input.actorUserId,
      adminAccess(input.workspaceId),
    );
    if (!access.ok) return access;
    return { ok: true as const, value: await run(tx, access.project.alertConfig) };
  });
}

export async function getSignalWebhook(input: Target): Promise<Result<SignalWebhookConfig>> {
  const r = await withAdmin(input, async (_tx, existing) => toConfig(existing));
  return r.ok ? { ok: true, data: r.value } : r;
}

const STALE_SAVE =
  "This webhook was changed or removed while you were saving. Reload the page and try again.";

/**
 * Saves and removals of one project's webhook take this row lock first, so they run
 * one after another and each reads the row it is about to change.
 */
async function lockProject(tx: Prisma.TransactionClient, projectId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM projects WHERE id = ${projectId} FOR NO KEY UPDATE`;
}

/** Whether the webhook's URL or its secret's presence differs between two reads of the row. */
function webhookChanged(a: StoredWebhook | null, b: StoredWebhook | null): boolean {
  return (
    (a?.webhookUrl ?? null) !== (b?.webhookUrl ?? null) ||
    Boolean(a?.webhookSecretEncrypted) !== Boolean(b?.webhookSecretEncrypted)
  );
}

type SaveStep =
  | { kind: "stale" }
  | { kind: "refused"; message: string }
  | { kind: "unavailable" }
  | { kind: "saved"; row: StoredWebhook; changed: string[] };

export async function saveSignalWebhook(
  input: Target & { enabled?: boolean; url?: string; provenance: Provenance },
): Promise<Result<{ config: SignalWebhookConfig; secret?: string }>> {
  // A refused caller learns nothing about the URL, and an unchanged saved URL is not
  // looked up again: turning the webhook off must work even when its host name no
  // longer resolves. Turning it on with an unchanged URL is not looked up either; a
  // dead host then fails at send time, where it is logged by class. The same
  // checks run again on every send.
  const current = await withAdmin(input, async (_tx, existing) => existing);
  if (!current.ok) return current;
  if (input.url !== undefined && input.url !== current.value?.webhookUrl) {
    const checked = checkWebhookUrl(input.url);
    if (!checked.ok) return { ok: false, status: 400, error: REASON_MESSAGE[checked.reason] };
    const host = checked.url.hostname.replace(/^\[|\]$/g, "");
    if (!/^[0-9.]+$/.test(host) && !host.includes(":")) {
      // The same limit as a send, so a slow resolver cannot hold this request.
      let timer: NodeJS.Timeout | undefined;
      const resolved = await Promise.race([
        resolvePublicAddresses(host),
        new Promise<{ ok: false; reason: "dns-failure" }>((timedOut) => {
          timer = setTimeout(
            () => timedOut({ ok: false, reason: "dns-failure" }),
            WEBHOOK_TIMEOUT_MS,
          );
        }),
      ]).finally(() => clearTimeout(timer));
      if (!resolved.ok) return { ok: false, status: 400, error: REASON_MESSAGE[resolved.reason] };
    }
  }

  let newSecret: string | undefined;
  let outcome: Awaited<ReturnType<typeof withAdmin<SaveStep>>>;
  try {
    outcome = await withAdmin(input, async (tx): Promise<SaveStep> => {
      // Take the lock, then read the row again: what is checked and written below is
      // what is stored now, not what this request read before it validated the URL.
      // A save that raced a removal, or another save, is refused rather than applied
      // to a row it did not see (which could enable a webhook that has no secret).
      await lockProject(tx, input.projectId);
      const existing = await tx.detectorAlertConfig.findUnique({
        where: { projectId: input.projectId },
      });
      if (webhookChanged(current.value, existing)) return { kind: "stale" } as const;
      const enabled = input.enabled ?? existing?.webhookEnabled ?? false;
      const url = input.url ?? existing?.webhookUrl ?? null;
      if (input.enabled === undefined && input.url === undefined) {
        return { kind: "refused", message: "Nothing to update." } as const;
      }
      if (enabled && !url)
        return { kind: "refused", message: "Enter a URL before turning the webhook on." } as const;

      const data = { webhookEnabled: enabled, webhookUrl: url };
      const changed: string[] = [];
      if (enabled !== (existing?.webhookEnabled ?? false)) changed.push("webhook_enabled");
      if (url !== (existing?.webhookUrl ?? null)) changed.push("webhook_url");

      // Seal the new secret before anything is written, so a server without an
      // encryption key refuses instead of saving a half-set-up webhook.
      let fresh: { secret: string; sealed: string } | null = null;
      if (url && !existing?.webhookSecretEncrypted) {
        const secret = generateWebhookSecret();
        try {
          fresh = { secret, sealed: encryptKey(secret) };
        } catch {
          return { kind: "unavailable" } as const;
        }
      }

      await tx.detectorAlertConfig.upsert({
        where: { projectId: input.projectId },
        create: { projectId: input.projectId, ...data },
        update: data,
      });
      if (fresh) {
        // Compare-and-set: of two admins saving at once, only the one whose write
        // finds no secret keeps its secret, so the secret that is shown is the one
        // that is stored.
        const won = await tx.detectorAlertConfig.updateMany({
          where: { projectId: input.projectId, webhookSecretEncrypted: null },
          data: {
            webhookSecretEncrypted: fresh.sealed,
            webhookSecretLast4: secretLast4(fresh.secret),
          },
        });
        if (won.count === 1) {
          newSecret = fresh.secret;
          changed.push("webhook_secret");
        }
      }
      const row = await tx.detectorAlertConfig.findUniqueOrThrow({
        where: { projectId: input.projectId },
      });
      return { kind: "saved", row, changed } as const;
    });
  } catch (e) {
    // Two first saves racing on the project's single config row.
    if (isPrismaKnownError(e, "P2002")) {
      return {
        ok: false,
        status: 409,
        error: "Another change was saved at the same time. Try again.",
      };
    }
    throw e;
  }

  if (!outcome.ok) return outcome;
  const v = outcome.value;
  if (v.kind === "stale") return { ok: false, status: 409, error: STALE_SAVE };
  if (v.kind === "refused") return { ok: false, status: 400, error: v.message };
  if (v.kind === "unavailable") return { ok: false, status: 503, error: NO_ENCRYPTION };
  if (v.changed.length > 0) {
    await writeAudit(prisma, {
      actorUserId: input.actorUserId,
      operation: "update_signal_webhook",
      resourceType: "project",
      resourceId: input.projectId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      // Field names only: never the URL or the secret.
      summary: { changed: v.changed },
      transport: input.provenance.transport,
      agentSessionId: input.provenance.agentSessionId ?? null,
    });
  }
  return { ok: true, data: { config: toConfig(v.row), ...(newSecret && { secret: newSecret }) } };
}

export async function clearSignalWebhook(
  input: Target & { provenance: Provenance },
): Promise<Result<SignalWebhookConfig>> {
  const outcome = await withAdmin(input, async (tx) => {
    await lockProject(tx, input.projectId);
    await tx.detectorAlertConfig.updateMany({
      where: { projectId: input.projectId },
      data: {
        webhookEnabled: false,
        webhookUrl: null,
        webhookSecretEncrypted: null,
        webhookSecretLast4: null,
      },
    });
  });
  if (!outcome.ok) return outcome;
  await writeAudit(prisma, {
    actorUserId: input.actorUserId,
    operation: "clear_signal_webhook",
    resourceType: "project",
    resourceId: input.projectId,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    summary: {},
    transport: input.provenance.transport,
    agentSessionId: input.provenance.agentSessionId ?? null,
  });
  return { ok: true, data: toConfig(null) };
}

/**
 * Send one test event to the saved URL. The request body names no URL, so this
 * cannot be aimed at an arbitrary host. The answer is the HTTP status or a
 * classified reason, never the receiver's response body or raw error text.
 */
export async function testSignalWebhook(input: Target): Promise<Result<SignalWebhookTestResult>> {
  const outcome = await withAdmin(input, async (_tx, existing) => existing);
  if (!outcome.ok) return outcome;
  const cfg = outcome.value;
  if (!cfg?.webhookUrl || !cfg.webhookSecretEncrypted) {
    return { ok: false, status: 400, error: NOT_CONFIGURED };
  }
  let secret: string;
  try {
    secret = decryptKey(cfg.webhookSecretEncrypted);
  } catch {
    return { ok: false, status: 503, error: UNREADABLE_SECRET };
  }
  const appUrl = runtimeConfig().appUrl;
  const body = buildTestWebhookBody({
    projectId: input.projectId,
    now: new Date(),
    projectSignalsUrl: `${appUrl}/projects/${encodeURIComponent(input.projectId)}/signals`,
  });
  const r = await sendSignalWebhook({ url: cfg.webhookUrl, secret, body: JSON.stringify(body) });
  return {
    ok: true,
    data: {
      ok: r.ok,
      ...(r.status !== undefined && { status: r.status }),
      ...(r.reason && { reason: r.reason }),
      duration_ms: r.durationMs,
    },
  };
}
