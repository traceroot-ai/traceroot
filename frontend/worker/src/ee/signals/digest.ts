import { prisma, type PrismaClient } from "@traceroot/core";
import { lockSignalPartition, readSignalSource } from "@traceroot/core/signals";
import { resolveRecipients } from "../../notifications/digest-recipients.js";
import { alertWindowMs, getDigestQueue } from "../../notifications/digest-schedule.js";
import { sendEmail } from "../../notifications/email.js";
import { postSlackMessage } from "../../notifications/slack.js";
import {
  buildSignalDigestBlocks,
  buildSignalDigestEmail,
  digestHeadline,
} from "./digest-render.js";
import { signalsAvailable } from "./config.js";
import { deliverSignalWebhook } from "./webhook.js";

/** Max consecutive all-channel delivery failures before dropping the pending digest. */
export const SIGNAL_DIGEST_MAX_RETRIES = 5;
/** Initial retry delay (doubles on each failed attempt, capped at 40m). */
export const SIGNAL_DIGEST_BACKOFF_BASE_MS = 5 * 60_000;
export const SIGNAL_DIGEST_BACKOFF_MAX_MS = 40 * 60_000;
const RETRY_KEY_TTL_MS = 7 * 24 * 3_600_000;

interface RetryState {
  attempts: number;
  nextRetryAt: number;
}

interface FallbackRetryEntry extends RetryState {
  expiresAt: number;
}

interface RedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: "PX", ttlMs: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

const fallbackRetryState = new Map<string, FallbackRetryEntry>();

export function nextRetryDelayMs(attempts: number): number {
  return Math.min(
    SIGNAL_DIGEST_BACKOFF_BASE_MS * 2 ** (attempts - 1),
    SIGNAL_DIGEST_BACKOFF_MAX_MS,
  );
}

function retryKey(projectId: string): string {
  return `signal-digest:retry:${projectId}`;
}

async function resolveRetryRedis(): Promise<RedisLike | null> {
  if (!(process.env.REDIS_URL || process.env.REDIS_HOST)) return null;
  const queue = getDigestQueue() as { client?: Promise<RedisLike> };
  if (!queue.client) return null;
  try {
    return await queue.client;
  } catch {
    return null;
  }
}

function readFallbackRetryState(projectId: string, now: number): RetryState | null {
  const entry = fallbackRetryState.get(projectId);
  if (!entry) return null;
  if (now >= entry.expiresAt) {
    fallbackRetryState.delete(projectId);
    return null;
  }
  return { attempts: entry.attempts, nextRetryAt: entry.nextRetryAt };
}

async function readRetryState(projectId: string, now: number): Promise<RetryState | null> {
  const redis = await resolveRetryRedis();
  if (!redis) return readFallbackRetryState(projectId, now);
  try {
    const raw = await redis.get(retryKey(projectId));
    if (!raw) {
      // Redis key is absent or expired: do not resurrect stale in-memory state.
      fallbackRetryState.delete(projectId);
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<RetryState>;
    if (typeof parsed.attempts === "number" && typeof parsed.nextRetryAt === "number") {
      return { attempts: parsed.attempts, nextRetryAt: parsed.nextRetryAt };
    }
    return null;
  } catch {
    // Fail closed on Redis read error: preserve in-process state or treat as near-cap so
    // an outage cannot reset attempts to zero and bypass the retry cap.
    return (
      readFallbackRetryState(projectId, now) ?? {
        attempts: SIGNAL_DIGEST_MAX_RETRIES - 1,
        nextRetryAt: now + SIGNAL_DIGEST_BACKOFF_MAX_MS,
      }
    );
  }
}

async function writeRetryState(projectId: string, state: RetryState, now: number): Promise<void> {
  fallbackRetryState.set(projectId, { ...state, expiresAt: now + RETRY_KEY_TTL_MS });
  const redis = await resolveRetryRedis();
  if (!redis) return;
  try {
    await redis.set(retryKey(projectId), JSON.stringify(state), "PX", RETRY_KEY_TTL_MS);
  } catch {
    // In-process fallbackRetryState already holds the updated state.
  }
}

async function clearRetryState(projectId: string): Promise<void> {
  fallbackRetryState.delete(projectId);
  const redis = await resolveRetryRedis();
  if (!redis) return;
  try {
    await redis.del(retryKey(projectId));
  } catch {
    // Best-effort cleanup.
  }
}

/** Reset in-memory retry state (for tests where Queue.client is not mocked). */
export function resetSignalDigestRetryStateForTests(): void {
  fallbackRetryState.clear();
}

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
  return { items, consumed };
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
export async function loadDigestInput(db: DigestDb, projectId: string) {
  const signals = await db.$queryRaw<PendingSignal[]>`
    SELECT id, title, criteria_covers AS "criteriaCovers", detector_id AS "detectorId",
           status, hit_count AS "hitCount",
           reopen_seq AS "reopenSeq", notified_reopen_seq AS "notifiedReopenSeq",
           notified_hit_count AS "notifiedHitCount", merged_into_id AS "mergedIntoId",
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
  return { signals, groupingDetectors };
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
  let enqueued = 0;
  for (const r of due) {
    const retry = await readRetryState(r.projectId, now);
    if (retry && now < retry.nextRetryAt) continue;
    await enqueueSignalDigest(r.projectId, 0);
    enqueued++;
  }
  return enqueued;
}

/**
 * Build and send the project's signal digest, then record what it reported.
 * A project with no alert channels (no Slack, email or enabled webhook) still records its changes as reported, so
 * configuring a channel later does not flood it with old announcements. When
 * every send fails, nothing is recorded and the sweeper sends the digest again.
 */
export async function flushSignalDigest(
  projectId: string,
  now: number = Date.now(),
  db: DigestDb = prisma,
): Promise<DigestPlan | null> {
  const input = await loadDigestInput(db, projectId);
  if (input.signals.length === 0) return null;
  const plan = planSignalDigest(input);
  let webhook: { url: string; encryptedSecret: string } | null = null;
  if (plan.items.length > 0) {
    const recipients = await resolveRecipients(projectId);
    if (!recipients) {
      console.log(`[Digest] skip signals project=${projectId} reason=no-channels`);
    } else {
      const content = { projectId, projectName: recipients.projectName, items: plan.items };
      const sends: { channel: string; send: Promise<boolean> }[] = [];
      if (recipients.slackChannelId && recipients.encryptedBotToken) {
        sends.push({
          channel: "Slack",
          send: postSlackMessage({
            workspaceId: recipients.workspaceId,
            encryptedBotToken: recipients.encryptedBotToken,
            channelId: recipients.slackChannelId,
            blocks: buildSignalDigestBlocks(content),
            text: digestHeadline(plan.items, recipients.projectName),
          }),
        });
      }
      if (recipients.emailAddresses.length > 0) {
        sends.push({
          channel: "email",
          send: sendEmail({ to: recipients.emailAddresses, ...buildSignalDigestEmail(content) }),
        });
      }
      const results = await Promise.allSettled(sends.map((s) => s.send));
      results.forEach((r, i) => {
        if (r.status === "rejected") {
          console.error(
            `[Digest] signals ${sends[i].channel} send failed for ${projectId}:`,
            r.reason,
          );
        }
      });
      // Every send failed: back off with a retry cap. Once retries are
      // exhausted, escalate to console.error and record the digest so the
      // sweeper does not retry a broken channel forever.
      const delivered = results.some((r) => r.status === "fulfilled" && r.value);
      if (!delivered && results.some((r) => r.status === "rejected")) {
        const prev = await readRetryState(projectId, now);
        const attempts = (prev?.attempts ?? 0) + 1;
        if (attempts >= SIGNAL_DIGEST_MAX_RETRIES) {
          console.error(
            `[Digest] signals project=${projectId} failed after ${attempts} attempts; stopping retries`,
          );
          await clearRetryState(projectId);
          await recordDigest(db, plan, new Date(now));
          return plan;
        }
        const delayMs = nextRetryDelayMs(attempts);
        await writeRetryState(projectId, { attempts, nextRetryAt: now + delayMs }, now);
        console.warn(
          `[Digest] signals project=${projectId} not sent (attempt ${attempts}/${SIGNAL_DIGEST_MAX_RETRIES}); retrying in ${Math.round(delayMs / 60_000)}m`,
        );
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
  await clearRetryState(projectId);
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
