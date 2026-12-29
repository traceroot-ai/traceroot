import { prisma, type PrismaClient } from "@traceroot/core";
import { findingKeyOfGroupKey, loopSignalGroupKey } from "@traceroot/core/loops";
import { lockSignalPartition, readSignalSource } from "@traceroot/core/signals";
import { mapWithConcurrency } from "../../alerts/concurrency.js";
import { resolveRecipients } from "../../notifications/digest-recipients.js";
import { alertWindowMs, getDigestQueue } from "../../notifications/digest-schedule.js";
import { sendEmail } from "../../notifications/email.js";
import { isPermanentEmailError } from "../../notifications/email-errors.js";
import { postSlackMessage } from "../../notifications/slack.js";
import {
  buildSignalDigestBlocks,
  buildSignalDigestEmail,
  digestHeadline,
} from "./digest-render.js";
import { signalsAvailable } from "./config.js";
import {
  FIRST_LOOK_EMAIL_KEY,
  FIRST_LOOK_EMAIL_TO_KEY,
  firstLookEmailEnabled,
  recipientKey,
  sendFirstLookEmail,
} from "../../loops/first-look-email.js";
import { deliverSignalWebhook } from "./webhook.js";

/** The project's notification window in ms (its alert window setting). */
async function projectWindowMs(
  db: Pick<PrismaClient, "detectorAlertConfig">,
  projectId: string,
): Promise<number> {
  const config = await db.detectorAlertConfig.findUnique({
    where: { projectId },
    select: { alertWindow: true },
  });
  return alertWindowMs(config?.alertWindow);
}

/**
 * Enqueue the project's signal digest, by default to send one notification
 * window (the project's alert window) after this change. One job per project;
 * while one is waiting, later enqueues are no-ops, so the changes of a window
 * share a digest.
 */
export async function enqueueSignalDigest(projectId: string, delayMs?: number): Promise<void> {
  const delay = delayMs ?? (await projectWindowMs(prisma, projectId));
  await getDigestQueue().add(
    `signal-digest-${projectId}`,
    { kind: "signals", projectId },
    {
      jobId: `signal-digest-${projectId}`,
      delay,
      removeOnComplete: true,
      removeOnFail: true,
    },
  );
}

/** A signal with something the digest has not reported yet. */
export interface PendingSignal {
  id: string;
  title: string;
  /** The signal's summary: its "covers" criteria, as the signal page shows it. */
  criteriaCovers: string;
  detectorId: string;
  status: string;
  hitCount: number;
  reopenSeq: number;
  notifiedReopenSeq: number | null;
  notifiedHitCount: number;
  mergedIntoId: string | null;
  /** A Loop signal's key (loop:<finding key>); null for model-assigned signals. */
  groupKey: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  /** Exact unreported hits visible in the same snapshot as the counts. */
  runIds: string[];
}

export interface DigestItem {
  signalId: string;
  title: string;
  detectorId: string;
  detectorName: string;
  kind: "new" | "reopened";
  hitCount: number;
  /** The signal's summary. RCA results and status stay on the signal page. */
  summary: string;
}

export interface DigestPlan {
  /** What to send now; empty means send nothing. */
  items: DigestItem[];
  /** First look delivery receipts apply only to email. Other channels get every item. */
  emailOmitted: { signalId: string; recipientKeys: readonly string[] }[];
  /** Signals whose state is recorded as reported: the sent ones and the silently counted ones. */
  consumed: { id: string; reopenSeq: number; hitCount: number; sent: boolean; runIds: string[] }[];
}

/**
 * Decide the project's next signal digest. New and reopened signals are
 * announced once each, with their summary; the digest neither waits for nor
 * reports RCA, so it reads the same whether RCA is off, running, done or
 * failed. Further hits on an announced signal are counted silently, as are
 * dismissed, resolved and merged signals and detectors no longer grouping.
 */
export function planSignalDigest(input: {
  signals: readonly PendingSignal[];
  /** Detectors in signals mode (switch on and signals available), by id → name. */
  groupingDetectors: ReadonlyMap<string, string>;
  /** Fingerprints of the readers who received every finding, by Loop signal key. */
  firstLookEmailed?: ReadonlyMap<string, ReadonlySet<string>>;
}): DigestPlan {
  const items: DigestItem[] = [];
  const silent: PendingSignal[] = [];

  for (const s of input.signals) {
    const detectorName = input.groupingDetectors.get(s.detectorId);
    const unannounced = s.notifiedReopenSeq === null || s.notifiedReopenSeq < s.reopenSeq;
    if (s.mergedIntoId || detectorName === undefined || s.status !== "open" || !unannounced) {
      silent.push(s);
      continue;
    }
    items.push({
      signalId: s.id,
      title: s.title,
      detectorId: s.detectorId,
      detectorName,
      hitCount: s.hitCount,
      kind: s.notifiedReopenSeq === null ? "new" : "reopened",
      summary: s.criteriaCovers,
    });
  }

  const byId = new Map(input.signals.map((s) => [s.id, s]));
  const consumed = [
    ...items.map((i) => {
      const s = byId.get(i.signalId)!;
      return {
        id: s.id,
        reopenSeq: s.reopenSeq,
        hitCount: s.hitCount,
        sent: true,
        runIds: s.runIds,
      };
    }),
    ...silent.map((s) => ({
      id: s.id,
      reopenSeq: s.reopenSeq,
      hitCount: s.hitCount,
      sent: false,
      runIds: s.runIds,
    })),
  ];
  // Only a first opening: a reopened signal is news First look's email never carried.
  const emailOmitted = items.flatMap((i) => {
    const s = byId.get(i.signalId)!;
    const reached =
      i.kind === "new" && s.reopenSeq === 0 && s.groupKey !== null
        ? input.firstLookEmailed?.get(firstLookSignalKey(s.detectorId, s.groupKey))
        : undefined;
    return reached?.size ? [{ signalId: i.signalId, recipientKeys: [...reached] }] : [];
  });
  return { items, emailOmitted, consumed };
}

// SMTP can accept a multi-address message even if a subset was refused.
// For filtered digests, give each reader an observable delivery result.
function digestEmailBatches(addresses: string[], plan: DigestPlan) {
  if (!plan.emailOmitted.length)
    return addresses.length ? [{ to: addresses, items: plan.items }] : [];
  return addresses.flatMap((address) => {
    const key = recipientKey(address);
    const omit = new Set(
      plan.emailOmitted.filter((o) => o.recipientKeys.includes(key)).map((o) => o.signalId),
    );
    const items = plan.items.filter((item) => !omit.has(item.signalId));
    return items.length ? [{ to: [address], items }] : [];
  });
}

/** A Loop signal's identity: its detector and group key. */
function firstLookSignalKey(detectorId: string, groupKey: string | null): string {
  return `${detectorId}\u0000${groupKey}`;
}

/** A claim or run-level outcome is never proof of delivery to an individual. */
async function loadFirstLookEmailed(
  db: Pick<PrismaClient, "$queryRaw">,
  projectId: string,
  signals: PendingSignal[],
  sendPending?: typeof sendFirstLookEmail,
): Promise<Map<string, Set<string>>> {
  const covered = new Map<string, Set<string>>();
  const candidates = signals.filter(
    (s) =>
      s.status === "open" &&
      !s.mergedIntoId &&
      s.notifiedReopenSeq === null &&
      s.reopenSeq === 0 &&
      s.firstSeenAt.getTime() === s.lastSeenAt.getTime() &&
      findingKeyOfGroupKey(s.groupKey),
  );
  if (!candidates.length) return covered;
  const detectorIds = [...new Set(candidates.map((s) => s.detectorId))];
  const read = () => db.$queryRaw<
    {
      id: string;
      detectorId: string;
      findingKeys: string[];
      finishedAt: Date;
      state: string | null;
      emailedTo: unknown;
      reportKeys: unknown;
    }[]
  >`
    SELECT r.id, r.finished_at AS "finishedAt", l.detector_id AS "detectorId", r.finding_keys AS "findingKeys",
           r.metadata->>${FIRST_LOOK_EMAIL_KEY}::text AS state,
           r.metadata->'firstLookEmailKeys' AS "reportKeys",
           r.metadata->${FIRST_LOOK_EMAIL_TO_KEY}::text AS "emailedTo"
    FROM loop_runs r JOIN loops l ON l.id = r.loop_id
    WHERE r.project_id = ${projectId}
      AND r.trigger = 'first_look' AND r.status = 'succeeded'
      AND l.detector_id = ANY(${detectorIds})`;
  // Loop hits are stamped at the accepting run's finish. A later run may
  // reuse the same key, including when the original publication failed.
  const seen = new Map(
    candidates.map((s) => [firstLookSignalKey(s.detectorId, s.groupKey), s.firstSeenAt.getTime()]),
  );
  let runs = await read();
  // A short digest window can beat the Loop tick. Give the matching review
  // one attempt under the same claim as the tick, then reread durable receipts.
  if (sendPending) {
    const pending = runs.find(
      (r) =>
        (r.state === "pending" || r.state === "sending") &&
        r.findingKeys.some(
          (k) =>
            seen.get(firstLookSignalKey(r.detectorId, loopSignalGroupKey(k))) ===
            r.finishedAt.getTime(),
        ),
    );
    if (pending) {
      try {
        await sendPending(pending.id);
      } catch {
        console.error(`[Digest] First look run=${pending.id} send failed, checking receipts`);
      }
      runs = await read();
    }
  }
  for (const run of runs) {
    if (!Array.isArray(run.emailedTo) || !Array.isArray(run.reportKeys)) continue;
    const recipients = run.emailedTo.filter((a): a is string => typeof a === "string");
    if (!recipients.length) continue;
    for (const key of run.findingKeys) {
      if (!run.reportKeys.includes(key)) continue;
      const signal = firstLookSignalKey(run.detectorId, loopSignalGroupKey(key));
      if (seen.get(signal) !== run.finishedAt.getTime()) continue;
      const reached = covered.get(signal) ?? new Set<string>();
      for (const recipient of recipients) reached.add(recipient);
      covered.set(signal, reached);
    }
  }
  return covered;
}

type DigestDb = Pick<
  PrismaClient,
  | "$queryRaw"
  | "$executeRaw"
  | "$transaction"
  | "detector"
  | "loop"
  | "signal"
  | "signalHit"
  | "detectorAlertConfig"
>;

/** Read the project's signals with unreported changes and what the plan needs. */
export async function loadDigestInput(
  db: DigestDb,
  projectId: string,
  sendPending?: typeof sendFirstLookEmail,
) {
  const signals = await db.$queryRaw<PendingSignal[]>`
    SELECT id, title, criteria_covers AS "criteriaCovers", detector_id AS "detectorId",
           status, hit_count AS "hitCount",
           reopen_seq AS "reopenSeq", notified_reopen_seq AS "notifiedReopenSeq",
           notified_hit_count AS "notifiedHitCount", merged_into_id AS "mergedIntoId",
           group_key AS "groupKey", first_seen_at AS "firstSeenAt", last_seen_at AS "lastSeenAt",
           ARRAY(SELECT h.run_id FROM signal_hits h
                 WHERE h.signal_id = signals.id AND h.reported_at IS NULL) AS "runIds"
    FROM signals
    WHERE project_id = ${projectId}
      AND (notified_reopen_seq IS DISTINCT FROM reopen_seq OR hit_count <> notified_hit_count)
    ORDER BY create_time
    LIMIT 1000`;
  const detectorIds = [...new Set(signals.map((s) => s.detectorId))];
  const [detectors, sources] = await Promise.all([
    db.detector.findMany({
      where: { id: { in: detectorIds } },
      select: { id: true, name: true, enableSignals: true },
    }),
    Promise.all(detectorIds.map((id) => readSignalSource(db, id))),
  ]);
  const sourceById = new Map(detectorIds.map((id, i) => [id, sources[i].source]));
  // Named as the signal page names the source: a Loop's signals by their Loop.
  const sourceName = (detectorId: string, name: string) => {
    const source = sourceById.get(detectorId);
    if (source?.kind === "loop") return `Found by loop ${source.loopName}`;
    return source?.kind === "deleted_loop" ? "Found by a deleted loop" : name;
  };
  const grouping = signalsAvailable();
  const groupingDetectors = new Map(
    detectors
      .filter((d) => d.enableSignals && grouping)
      .map((d) => [d.id, sourceName(d.id, d.name)]),
  );
  const firstLookEmailed = await loadFirstLookEmailed(
    db,
    projectId,
    signals.filter((s) => groupingDetectors.has(s.detectorId)),
    sendPending,
  );
  return { signals, groupingDetectors, firstLookEmailed };
}

/**
 * Consume the exact hit snapshot, even if those hits moved while sending.
 * The partition lock serialises marking/recounting with moves and merges;
 * hits that arrived after the snapshot remain unreported.
 */
export async function recordDigest(db: DigestDb, plan: DigestPlan, sentAt: Date): Promise<void> {
  if (plan.consumed.length === 0) return;
  const ids = plan.consumed.map((c) => c.id);
  await db.$transaction(async (tx) => {
    const signals = await tx.signal.findMany({
      where: { id: { in: ids } },
      select: { projectId: true, detectorId: true },
    });
    const partitions = [
      ...new Map(signals.map((s) => [`${s.projectId}:${s.detectorId}`, s] as const)).entries(),
    ].sort(([a], [b]) => a.localeCompare(b));
    for (const [, s] of partitions) await lockSignalPartition(tx, s.projectId, s.detectorId);
    const runIds = [...new Set(plan.consumed.flatMap((c) => c.runIds))];
    // Array parameters keep a large backlog below Postgres's bind-parameter
    // limit; return distinct current owners rather than every hit again.
    const owners = await tx.$queryRaw<{ signalId: string }[]>`
      SELECT DISTINCT signal_id AS "signalId" FROM signal_hits WHERE run_id = ANY(${runIds})`;
    await tx.$executeRaw`
      UPDATE signal_hits SET reported_at = ${sentAt}
      WHERE run_id = ANY(${runIds}) AND reported_at IS NULL`;
    for (const c of plan.consumed) {
      await tx.$executeRaw`
        UPDATE signals
        SET notified_reopen_seq = GREATEST(COALESCE(notified_reopen_seq, -1), ${c.reopenSeq}),
            notified_at = CASE WHEN ${c.sent} THEN GREATEST(notified_at, ${sentAt}) ELSE notified_at END
        WHERE id = ${c.id}`;
    }
    const affected = [...new Set([...ids, ...owners.map((h) => h.signalId)])];
    // Counted down from hit_count, which still includes hits trace_ttl_days has
    // deleted: every hit not still waiting to be reported counts as reported.
    await tx.$executeRaw`
      UPDATE signals SET notified_hit_count = signals.hit_count - (
        SELECT count(*) FROM signal_hits h WHERE h.signal_id = signals.id AND h.reported_at IS NULL
      ) WHERE id = ANY(${affected})`;
  });
}

/**
 * Enqueue the digest of projects with unreported signal changes older than the
 * project's notification window, whose digest job was lost or failed to send.
 */
export async function sweepSignalDigests(
  db: Pick<PrismaClient, "$queryRaw">,
  now: number = Date.now(),
): Promise<number> {
  const rows = await db.$queryRaw<
    { projectId: string; oldest: Date; alertWindow: string | null }[]
  >`
    SELECT s.project_id AS "projectId", min(s.update_time) AS oldest,
           max(c.alert_window) AS "alertWindow"
    FROM signals s
    LEFT JOIN detector_alert_configs c ON c.project_id = s.project_id
    WHERE (s.notified_reopen_seq IS DISTINCT FROM s.reopen_seq
           OR s.hit_count <> s.notified_hit_count)
    GROUP BY s.project_id
    ORDER BY oldest
    LIMIT 500`;
  const due = rows.filter((r) => now - r.oldest.getTime() >= alertWindowMs(r.alertWindow));
  for (const r of due) await enqueueSignalDigest(r.projectId, 0);
  return due.length;
}

/**
 * Build and send the project's signal digest, then record what it reported.
 * A project with no alert channels (no Slack, email or enabled webhook) still records its changes as reported, so
 * configuring a channel later does not flood it with old announcements. When
 * every send fails, or a split email batch fails temporarily, nothing is recorded
 * and the sweeper sends the digest again.
 */
export async function flushSignalDigest(
  projectId: string,
  now: number = Date.now(),
  db: DigestDb = prisma,
): Promise<DigestPlan | null> {
  const input = await loadDigestInput(
    db,
    projectId,
    firstLookEmailEnabled() ? sendFirstLookEmail : undefined,
  );
  if (input.signals.length === 0) return null;
  const plan = planSignalDigest(input);
  let webhook: { url: string; encryptedSecret: string } | null = null;
  if (plan.items.length > 0) {
    const recipients = await resolveRecipients(projectId);
    if (!recipients) {
      console.log(`[Digest] skip signals project=${projectId} reason=no-channels`);
    } else {
      const content = { projectId, projectName: recipients.projectName, items: plan.items };
      const sends: { channel: string; send: () => Promise<boolean> }[] = [];
      const { slackChannelId, encryptedBotToken } = recipients;
      if (slackChannelId && encryptedBotToken) {
        sends.push({
          channel: "Slack",
          send: () =>
            postSlackMessage({
              workspaceId: recipients.workspaceId,
              encryptedBotToken,
              channelId: slackChannelId,
              blocks: buildSignalDigestBlocks(content),
              text: digestHeadline(plan.items, recipients.projectName),
            }),
        });
      }
      const batches = digestEmailBatches(recipients.emailAddresses, plan);
      for (const { to, items } of batches) {
        sends.push({
          channel: "email",
          send: () => sendEmail({ to, ...buildSignalDigestEmail({ ...content, items }) }),
        });
      }
      const results = await mapWithConcurrency(
        sends,
        5,
        async ({ send }): Promise<PromiseSettledResult<boolean>> => {
          try {
            return { status: "fulfilled", value: await send() };
          } catch (reason) {
            return { status: "rejected", reason };
          }
        },
      );
      results.forEach((r, i) => {
        if (r.status === "rejected") {
          console.error(`[Digest] signals ${sends[i].channel} send failed for ${projectId}`);
        }
      });
      // Every send failed: leave the changes unreported so the sweeper sends
      // them again. A channel that is not set up (no SMTP, no Slack plan)
      // counts as no channel, like a project without recipients.
      const delivered = results.some((r) => r.status === "fulfilled" && r.value);
      // A transient failure for one reader must not be masked by
      // another successful delivery. A permanent rejection cannot be retried.
      const missedBatch =
        plan.emailOmitted.length > 0 &&
        results.some(
          (r, i) =>
            r.status === "rejected" &&
            sends[i].channel === "email" &&
            !isPermanentEmailError(r.reason),
        );
      if (missedBatch || (!delivered && results.some((r) => r.status === "rejected"))) {
        console.log(`[Digest] signals project=${projectId} not sent; retrying later`);
        return plan;
      }
      // The webhook is sent after the digest is recorded, below: a retry of a
      // failed Slack or email send, or a failed record, then never repeats it.
      webhook = recipients.webhook;
      console.log(
        `[Digest] sent signals project=${projectId} ` +
          SECTION_KINDS.map((k) => `${k}=${plan.items.filter((i) => i.kind === k).length}`).join(
            " ",
          ),
      );
    }
  }
  await recordDigest(db, plan, new Date(now));
  // Its outcome never changes what was recorded; a failure is only logged (no retry).
  if (webhook) {
    try {
      await deliverSignalWebhook({ projectId, webhook, items: plan.items });
    } catch {
      console.error(`[Digest] signals webhook failed project=${projectId} reason=unexpected-error`);
    }
  }
  return plan;
}

const SECTION_KINDS = ["new", "reopened"] as const;
