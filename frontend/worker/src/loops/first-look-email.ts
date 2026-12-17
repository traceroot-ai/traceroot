/**
 * First look's one-time email: an outbox on the run row, sent by the Loop tick.
 *
 * The finish of a First look run that ended quiet or succeeded marks it with
 * metadata.firstLookEmail = "pending" (see firstLookEmailMark), in the same
 * write that accepts its findings, so the mark exists before any of its
 * signals can. The tick then sends the email from the run's own summary: it
 * needs no signal, so it does not wait on the signals round.
 *
 * Each run is sent at most once: a send first claims the run by moving the mark
 * from "pending" to "sent" in one conditional write, so of two ticks or
 * replicas only one sends. A send that throws puts the mark back to "pending"
 * for the next tick, up to FIRST_LOOK_EMAIL_MAX_ATTEMPTS attempts; an SMTP
 * server that rejects the email for good, the last attempt, or a run still
 * pending FIRST_LOOK_EMAIL_GIVE_UP_MS after its finish ends at "gave_up". A
 * project with no email recipients, or a deployment with no email transport,
 * ends at "skipped".
 *
 * Because the mark is on the run, the signal digest knows which signals this
 * email covers and leaves them out of its own email (see loadDigestInput).
 */
import { prisma } from "@traceroot/core";
import type { LoopRunStatus, LoopRunTrigger } from "@traceroot/core/loops";
import { resolveRecipients } from "../notifications/digest-recipients.js";
import { sendEmail } from "../notifications/email.js";
import { isPermanentEmailError } from "../notifications/email-errors.js";
import { signalsAvailable } from "../ee/signals/config.js";
import { buildFirstLookEmail } from "./first-look-email-render.js";

/** The metadata entry that holds a First look run's email state. */
export const FIRST_LOOK_EMAIL_KEY = "firstLookEmail";
/** The metadata entry that counts the run's failed sends. */
export const FIRST_LOOK_EMAIL_ATTEMPTS_KEY = "firstLookEmailAttempts";
export type FirstLookEmailState = "pending" | "sent" | "skipped" | "gave_up";

/** How long after its finish a run waits, so its signals can land before the button points at them. */
export const FIRST_LOOK_EMAIL_DELAY_MS = 2 * 60_000;
/** How long after its finish the tick stops trying to send a run's email. */
export const FIRST_LOOK_EMAIL_GIVE_UP_MS = 24 * 60 * 60_000;
/** Failed sends after which the run's email is given up. */
export const FIRST_LOOK_EMAIL_MAX_ATTEMPTS = 3;
/** One SMTP send's budget, so a hung server cannot hold the tick. */
export const FIRST_LOOK_EMAIL_SEND_TIMEOUT_MS = 30_000;
/** Runs one tick sends at most. */
export const FIRST_LOOK_EMAIL_BATCH = 10;

const log = (message: string) => console.log(`[First look] ${message}`);

/**
 * The finish metadata that queues the email: only a First look run that ended
 * quiet or succeeded. A failed or timed-out run, and every other trigger, gets none.
 */
export function firstLookEmailMark(
  trigger: LoopRunTrigger,
  status: LoopRunStatus,
): { [FIRST_LOOK_EMAIL_KEY]: FirstLookEmailState } | Record<string, never> {
  return trigger === "first_look" && (status === "quiet" || status === "succeeded")
    ? { [FIRST_LOOK_EMAIL_KEY]: "pending" }
    : {};
}

interface ClaimedRun {
  id: string;
  projectId: string;
  loopId: string;
  status: LoopRunStatus;
  summary: string | null;
  findingKeys: string[];
  agentStatus: string | null;
  /** Failed sends before this one. */
  attempts: number;
}

type Outcome = "sent" | "skipped" | "retry" | "gave_up" | "taken";

/**
 * Move the claimed run's mark from "sent" to `to`, with its count of failed
 * sends; true when this write did it.
 */
async function settle(run: ClaimedRun, to: FirstLookEmailState, attempts = run.attempts) {
  const moved = await prisma.$executeRaw`
    UPDATE loop_runs
    SET metadata = jsonb_set(
          jsonb_set(metadata, ARRAY[${FIRST_LOOK_EMAIL_ATTEMPTS_KEY}::text], to_jsonb(${attempts}::int)),
          ARRAY[${FIRST_LOOK_EMAIL_KEY}::text], to_jsonb(${to}::text))
    WHERE id = ${run.id} AND metadata->>${FIRST_LOOK_EMAIL_KEY}::text = 'sent'`;
  return moved > 0;
}

/** A failure's code for the log: never its message, which can name a recipient. */
function failureCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const { responseCode, code, name } = error as Record<string, unknown>;
    return String(responseCode ?? code ?? name ?? "unknown");
  }
  return "unknown";
}

/** Claim one run and send its email. */
export async function sendFirstLookEmail(runId: string): Promise<Outcome> {
  const [run] = await prisma.$queryRaw<ClaimedRun[]>`
    UPDATE loop_runs
    SET metadata = jsonb_set(metadata, ARRAY[${FIRST_LOOK_EMAIL_KEY}::text], '"sent"')
    WHERE id = ${runId} AND metadata->>${FIRST_LOOK_EMAIL_KEY}::text = 'pending'
    RETURNING id, project_id AS "projectId", loop_id AS "loopId", status, summary,
              finding_keys AS "findingKeys", metadata->>'agentStatus' AS "agentStatus",
              COALESCE((metadata->>${FIRST_LOOK_EMAIL_ATTEMPTS_KEY}::text)::int, 0) AS attempts`;
  if (!run) return "taken"; // another tick sent it, or it is no longer pending
  log(`run=${run.id} email claimed`);

  try {
    const recipients = await resolveRecipients(run.projectId);
    if (!recipients || recipients.emailAddresses.length === 0) {
      await settle(run, "skipped");
      log(`run=${run.id} email skipped: no email recipients`);
      return "skipped";
    }
    const email = buildFirstLookEmail({
      projectId: run.projectId,
      projectName: recipients.projectName,
      loopId: run.loopId,
      status: run.status,
      agentStatus: run.agentStatus,
      summary: run.summary,
      findingCount: run.findingKeys.length,
      signalsAvailable: signalsAvailable(),
    });
    const delivered = await sendEmail(
      {
        to: recipients.emailAddresses,
        subject: email.subject,
        text: email.text,
        html: email.html,
      },
      FIRST_LOOK_EMAIL_SEND_TIMEOUT_MS,
    );
    if (!delivered) {
      // sendEmail returns false only when no SMTP transport is configured.
      await settle(run, "skipped");
      log(`run=${run.id} email skipped: email is not configured`);
      return "skipped";
    }
    log(`run=${run.id} email sent (${email.variant})`);
    return "sent";
  } catch (error) {
    const attempts = run.attempts + 1;
    const code = failureCode(error);
    if (isPermanentEmailError(error) || attempts >= FIRST_LOOK_EMAIL_MAX_ATTEMPTS) {
      await settle(run, "gave_up", attempts);
      log(
        `run=${run.id} email gave up: ` +
          (isPermanentEmailError(error)
            ? `rejected by the mail server (code=${code})`
            : `attempt ${attempts} of ${FIRST_LOOK_EMAIL_MAX_ATTEMPTS} failed (code=${code})`),
      );
      return "gave_up";
    }
    console.error(
      `[First look] run=${run.id} email attempt ${attempts} of ` +
        `${FIRST_LOOK_EMAIL_MAX_ATTEMPTS} failed (code=${code}); the tick retries it`,
    );
    await settle(run, "pending", attempts);
    return "retry";
  }
}

/**
 * The tick's step: give up on runs pending longer than `giveUpMs` after their
 * finish, then send at most `batch` runs pending longer than `delayMs` whose
 * findings are published: fewest failed sends first, so a run that keeps
 * failing never holds back a newer one, then oldest first.
 */
export async function sendFirstLookEmails(
  now: Date,
  {
    delayMs = FIRST_LOOK_EMAIL_DELAY_MS,
    giveUpMs = FIRST_LOOK_EMAIL_GIVE_UP_MS,
    batch = FIRST_LOOK_EMAIL_BATCH,
  } = {},
): Promise<{ sent: number; skipped: number; retry: number; gave_up: number }> {
  // finished_at is `timestamp without time zone` holding UTC: bind it as text.
  const before = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const gaveUp = await prisma.$queryRaw<{ id: string }[]>`
    UPDATE loop_runs
    SET metadata = jsonb_set(metadata, ARRAY[${FIRST_LOOK_EMAIL_KEY}::text], '"gave_up"')
    WHERE trigger = 'first_look'
      AND metadata->>${FIRST_LOOK_EMAIL_KEY}::text = 'pending'
      AND finished_at < ${before(giveUpMs)}::timestamp
    RETURNING id`;
  for (const { id } of gaveUp) log(`run=${id} email gave up: still unsent a day after the run`);

  const due = await prisma.$queryRaw<{ id: string }[]>`
    SELECT id FROM loop_runs
    WHERE trigger = 'first_look'
      AND metadata->>${FIRST_LOOK_EMAIL_KEY}::text = 'pending'
      AND metadata->'pendingFindings' IS NULL
      AND finished_at < ${before(delayMs)}::timestamp
    ORDER BY COALESCE((metadata->>${FIRST_LOOK_EMAIL_ATTEMPTS_KEY}::text)::int, 0), finished_at, id
    LIMIT ${batch}`;
  const counts = { sent: 0, skipped: 0, retry: 0, gave_up: gaveUp.length };
  for (const { id } of due) {
    try {
      const outcome = await sendFirstLookEmail(id);
      if (outcome !== "taken") counts[outcome] += 1;
    } catch (error) {
      // The claim or the settle failed: logged, and the next tick looks again.
      console.error(`[First look] run=${id} email failed (code=${failureCode(error)})`);
    }
  }
  return counts;
}
