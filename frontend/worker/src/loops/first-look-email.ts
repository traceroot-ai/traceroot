/**
 * Only one sender can claim a pending run. Each accepted or permanently
 * rejected copy gets a checkpoint before the next retry. An abandoned
 * claim can be reclaimed after the lease, and the previous owner cannot
 * change the new owner's state. Product mail reuses its idempotency key.
 * SMTP cannot disambiguate a crash between acceptance and checkpoint.
 */
import { createHash, randomUUID } from "node:crypto";
import { mapWithConcurrency } from "../alerts/concurrency.js";
import { isTruthyEnvValue } from "../scheduling/env-flag.js";
import { prisma } from "@traceroot/core";
import {
  isProductMailConfigured,
  resendConfig,
  sendEmail as sendProductEmail,
  signUnsubscribeToken,
  unsubscribeHeaders,
  UNSUBSCRIBE_PATH,
} from "@traceroot/core/email";
import type { LoopRunStatus } from "@traceroot/core/loops";

import { resolveRecipients } from "../notifications/digest-recipients.js";
import { sendEmail } from "../notifications/email.js";
import { isPermanentEmailError } from "../notifications/email-errors.js";
import {
  appBaseUrl,
  buildFirstLookEmail,
  firstLookEmailBody,
  type FirstLookEmailInput,
} from "./first-look-email-render.js";

/** The first word of a user's name when it reads as a given name; else null and the greeting is "Hi,". */
export function greetingName(name: string | null | undefined): string | null {
  const first = name?.trim().split(/\s+/)[0] ?? "";
  return /^\p{L}[\p{L}'’-]{0,39}$/u.test(first) ? first : null;
}

// A missing app origin must never turn into a localhost unsubscribe link.
// Allow loopback HTTP only for local SMTP testing.
function validMailOrigin() {
  const raw = process.env.NEXT_PUBLIC_APP_URL;
  if (!raw || !/^https?:\/\/[^\s\\/?#@]+\/?$/i.test(raw) || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  const host = url.hostname.replace(/\.$/, "");
  const local =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(host);
  if (local) {
    const mode = process.env.NODE_ENV;
    return (mode === "development" || mode === "test") && !isProductMailConfigured();
  }
  return url.protocol === "https:";
}

/** Whether an unsubscribe link can be signed on this deployment. */
function canSignUnsubscribe(): boolean {
  try {
    signUnsubscribeToken("probe@example.invalid");
    return true;
  } catch {
    return false;
  }
}

export const firstLookEmailEnabled = () => isTruthyEnvValue(process.env.FIRST_LOOK_EMAIL_ENABLED);
export const FIRST_LOOK_EMAIL_KEY = "firstLookEmail";
export const FIRST_LOOK_EMAIL_TO_KEY = "firstLookEmailTo";
export const FIRST_LOOK_EMAIL_MAX_ATTEMPTS = 3;
export const FIRST_LOOK_EMAIL_SEND_TIMEOUT_MS = 10_000;
export const FIRST_LOOK_EMAIL_GIVE_UP_MS = 24 * 60 * 60_000;
const LEASE_MS = 5 * 60_000;
// Stop starting copies well before another worker can reclaim the run.
const SEND_BUDGET_MS = 60_000;
const SEND_CONCURRENCY = 5;
const log = (message: string) => console.log(`[First look] ${message}`);

interface ClaimedRun {
  id: string;
  projectId: string;
  loopId: string;
  status: LoopRunStatus;
  summary: string | null;
  findingKeys: string[];
  tracesRead: number;
  metadata: Record<string, unknown>;
  attempts: number;
}

type Outcome = "sent" | "skipped" | "retry" | "gave_up" | "taken";

// Never put recipient addresses or unsubscribe tokens in run metadata.
export function recipientKey(email: string) {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

/** A recipient address's TraceRoot user, and whether they opted out of product email. */
interface Reader {
  id: string;
  email: string;
  name: string | null;
  unsubscribed: boolean;
}

/** The users behind the recipient addresses, matched as the unsubscribe page matches them. */
async function readersFor(addresses: string[]): Promise<Reader[]> {
  const users = await prisma.user.findMany({
    where: {
      OR: addresses.map((address) => ({
        email: { equals: address.trim(), mode: "insensitive" as const },
      })),
    },
    select: { id: true, email: true, name: true, onboarding: { select: { unsubscribedAt: true } } },
    orderBy: { id: "asc" },
  });
  return users.map((user) => ({
    id: user.id,
    email: user.email,
    name: user.name,
    unsubscribed: !!user.onboarding?.unsubscribedAt,
  }));
}

/** Send one reader's copy; false when there is no transport to send it with. */
async function deliver(
  runId: string,
  reader: Reader,
  input: FirstLookEmailInput,
): Promise<boolean> {
  const unsubscribeUrl = `${appBaseUrl()}${UNSUBSCRIBE_PATH}?t=${signUnsubscribeToken(reader.email)}`;
  const product = isProductMailConfigured();
  const email = buildFirstLookEmail(
    input,
    {
      firstName: greetingName(reader.name),
      unsubscribeUrl,
    },
    product ? "product" : "smtp",
  );
  if (product) {
    const { replyTo } = resendConfig();
    const result = await sendProductEmail({
      to: reader.email,
      subject: email.subject,
      text: email.text,
      html: email.html,
      header: email.header,
      kind: "product",
      replyTo,
      // A retried run repeats the key, so the provider does not deliver it twice.
      idempotencyKey: `first_look/${runId}/${reader.id}`,
      tags: { category: "product", template: "first_look", variant: email.variant },
      headers: unsubscribeHeaders({ url: unsubscribeUrl, mailto: replyTo ?? "" }),
    });
    return result.sent;
  }
  return sendEmail(
    {
      to: [reader.email],
      subject: email.subject,
      text: email.text,
      html: email.html,
      header: email.header,
      headers:
        new URL(unsubscribeUrl).protocol === "https:"
          ? unsubscribeHeaders({ url: unsubscribeUrl })
          : undefined,
    },
    FIRST_LOOK_EMAIL_SEND_TIMEOUT_MS,
  );
}

// Only numeric protocol codes are safe. Driver messages and error codes may contain addresses.
function failureCode(error: unknown) {
  const { status, responseCode } = (error ?? {}) as { status?: number; responseCode?: number };
  const code = responseCode ?? status;
  return typeof code === "number" ? code : "unknown";
}

function permanent(error: unknown) {
  const status = (error as { status?: number } | null)?.status;
  return (
    isPermanentEmailError(error) ||
    (typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      ![408, 409, 425, 429].includes(status))
  );
}

export async function sendFirstLookEmail(runId: string, now = new Date()): Promise<Outcome> {
  if (!firstLookEmailEnabled()) return "taken";
  const lease = randomUUID();
  const deadline = Date.now() + SEND_BUDGET_MS;
  const [run] = await prisma.$queryRaw<ClaimedRun[]>`
    UPDATE loop_runs SET metadata = metadata || jsonb_build_object(
      'firstLookEmail', 'sending', 'firstLookEmailLease', ${lease}::text,
      'firstLookEmailUntil', ${now.getTime() + LEASE_MS}::bigint)
    WHERE id = ${runId} AND trigger = 'first_look' AND status IN ('quiet','succeeded')
      AND finished_at >= ${new Date(now.getTime() - FIRST_LOOK_EMAIL_GIVE_UP_MS).toISOString()}::timestamp
      AND (metadata->>'firstLookEmail' = 'pending' OR
           (metadata->>'firstLookEmail' = 'sending' AND (metadata->>'firstLookEmailUntil')::bigint <= ${now.getTime()}))
    RETURNING id, project_id AS "projectId", loop_id AS "loopId", status, summary,
              finding_keys AS "findingKeys", traces_read AS "tracesRead", metadata,
              COALESCE((metadata->>'firstLookEmailAttempts')::int,0) AS attempts`;
  if (!run) return "taken";
  log(`run=${runId} email claimed`);

  async function settle(outcome: Exclude<Outcome, "taken">, countFailure = true): Promise<Outcome> {
    const state = outcome === "retry" ? "pending" : outcome;
    const attempts =
      run.attempts + Number(countFailure && (outcome === "gave_up" || outcome === "retry"));
    const moved = await prisma.$executeRaw`
      UPDATE loop_runs SET metadata = (metadata - 'firstLookEmailLease' - 'firstLookEmailUntil') ||
        jsonb_build_object('firstLookEmail', ${state}::text, 'firstLookEmailAttempts', ${attempts}::int)
      WHERE id=${runId} AND metadata->>'firstLookEmailLease'=${lease}`;
    if (!moved) return "taken";
    log(`run=${runId} email ${state}`);
    return outcome;
  }

  const retry = () =>
    settle(run.attempts + 1 >= FIRST_LOOK_EMAIL_MAX_ATTEMPTS ? "gave_up" : "retry");
  try {
    if (
      !validMailOrigin() ||
      !canSignUnsubscribe() ||
      (resendConfig().apiKey && !isProductMailConfigured())
    )
      return settle("skipped");
    const recipients = await resolveRecipients(run.projectId);
    if (!recipients?.emailAddresses.length) return settle("skipped");
    const readers = await readersFor(recipients.emailAddresses);
    const delivered = new Set([
      ...((run.metadata.firstLookEmailDelivered ?? []) as string[]),
      ...((run.metadata[FIRST_LOOK_EMAIL_TO_KEY] ?? []) as string[]),
    ]);
    const rejected = new Set((run.metadata.firstLookEmailRejected ?? []) as string[]);
    // Count only failed attempts. Prioritize untried readers on the next
    // pass when a slow transport uses up the budget mid-list.
    const failures = new Map<string, number>();
    for (const key of (run.metadata.firstLookEmailFailures ?? []) as string[]) {
      failures.set(key, (failures.get(key) ?? 0) + 1);
    }
    const addresses = new Set(recipients.emailAddresses.map(recipientKey));
    for (const reader of readers)
      if (reader.unsubscribed) addresses.delete(recipientKey(reader.email));
    const to = readers.filter(({ email }) => {
      const key = recipientKey(email);
      return addresses.delete(key) && !delivered.has(key) && !rejected.has(key);
    });
    const attempts = (reader: Reader) => failures.get(recipientKey(reader.email)) ?? 0;
    to.sort((a, b) => attempts(a) - attempts(b));
    const input: FirstLookEmailInput = {
      projectId: run.projectId,
      projectName: recipients.projectName,
      loopId: run.loopId,
      runId,
      status: run.status,
      summary: run.summary,
      tracesRead: run.tracesRead,
      agentStatus: typeof run.metadata.agentStatus === "string" ? run.metadata.agentStatus : null,
      metadata: run.metadata,
      findingCount: run.findingKeys.length,
    };
    // Report items have no individual finding keys. A partial list can
    // checkpoint delivery for retries but cannot cover any digest item.
    const receiptField =
      firstLookEmailBody(input).namesEveryFinding &&
      new Set(run.findingKeys).size === run.findingKeys.length
        ? FIRST_LOOK_EMAIL_TO_KEY
        : "firstLookEmailDelivered";
    const results = await mapWithConcurrency(to, SEND_CONCURRENCY, async (reader) => {
      if (Date.now() >= deadline) return "deferred";
      const key = recipientKey(reader.email);
      let field = receiptField;
      try {
        if (!(await deliver(runId, reader, input))) return "skipped";
        delivered.add(key);
      } catch (error) {
        log(`run=${runId} send failed (code=${failureCode(error)})`);
        if (!permanent(error) && attempts(reader) + 1 < FIRST_LOOK_EMAIL_MAX_ATTEMPTS) {
          field = "firstLookEmailFailures";
        } else {
          rejected.add(key);
          field = "firstLookEmailRejected";
        }
      }
      // Do not release the lease if a checkpoint fails. Other sends may still be in flight.
      const written = await prisma.$executeRaw`
        UPDATE loop_runs SET metadata=jsonb_set(metadata,ARRAY[${field}::text],
          COALESCE(metadata->${field}::text,'[]'::jsonb) || jsonb_build_array(${key}::text))
        WHERE id=${runId} AND metadata->>'firstLookEmailLease'=${lease}`.catch(() => 0);
      if (!written) return "lost";
      return field === "firstLookEmailFailures" ? "retry" : "done";
    });
    if (results.includes("lost")) {
      log(`run=${runId} email checkpoint failed or lease lost`);
      return "taken";
    }
    if (results.includes("deferred")) return settle("retry", false);
    if (results.includes("retry")) return settle("retry");
    return settle(delivered.size ? "sent" : rejected.size ? "gave_up" : "skipped");
  } catch (error) {
    log(`run=${runId} email failed (code=${failureCode(error)})`);
    return retry();
  }
}

/** The run report is complete at settlement, even if Signal publication needs a retry. */
export async function sendFirstLookEmails(now: Date, batch = 10) {
  const counts = { sent: 0, skipped: 0, retry: 0, gave_up: 0 };
  if (!firstLookEmailEnabled()) return counts;

  const started = Date.now();
  // Keep the partial index predicate literal so a generic plan can use it.
  // The extra claim check also protects concurrent digests and other replicas.
  const due = await prisma.$queryRaw<{ id: string; expired: boolean }[]>`
    SELECT id, finished_at < ${new Date(now.getTime() - FIRST_LOOK_EMAIL_GIVE_UP_MS).toISOString()}::timestamp AS expired
    FROM loop_runs
    WHERE trigger = 'first_look' AND status IN ('succeeded','quiet')
      AND metadata->>'firstLookEmail' IN ('pending','sending')
      AND finished_at <= ${now.toISOString()}::timestamp
      AND (metadata->>'firstLookEmail' = 'pending' OR (metadata->>'firstLookEmailUntil')::bigint <= ${now.getTime()})
    ORDER BY COALESCE((metadata->>'firstLookEmailAttempts')::int,0), finished_at, id
    LIMIT ${batch}`;
  await mapWithConcurrency(due, 2, async ({ id, expired }) => {
    try {
      if (expired) {
        const expiredCount = await prisma.$executeRaw`
          UPDATE loop_runs SET metadata = jsonb_set(metadata - 'firstLookEmailLease' - 'firstLookEmailUntil',
             '{firstLookEmail}', '"gave_up"')
          WHERE id=${id} AND (metadata->>'firstLookEmail' = 'pending' OR
            (metadata->>'firstLookEmail' = 'sending' AND (metadata->>'firstLookEmailUntil')::bigint <= ${now.getTime()}))`;
        counts.gave_up += expiredCount;
        return;
      }
      // A later batch may start minutes after the scan. Give it a full lease.
      const outcome = await sendFirstLookEmail(
        id,
        new Date(now.getTime() + (Date.now() - started)),
      );
      if (outcome !== "taken") counts[outcome] += 1;
    } catch (error) {
      console.error(`[First look] run=${id} email failed (code=${failureCode(error)})`);
    }
  });
  return counts;
}
