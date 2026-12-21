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
 * It is a product email, so it honours the product-email opt-out as the
 * follow-ups do: each recipient address that belongs to a TraceRoot user gets
 * their own copy, with their own unsubscribe link, unless they have
 * unsubscribed (user_onboarding.unsubscribed_at, the column the follow-ups
 * read). An address with no user behind it has no opt-out to record, so it gets
 * none. Where product mail is configured (cloud) it is sent as product mail, so
 * the provider's topic also enforces an opt-out made there; elsewhere it goes
 * through the SMTP transport. Without an unsubscribe signing secret there is no
 * opt-out link to give, and the email is skipped.
 *
 * A sent run whose email named every problem it recorded also records the
 * addresses the email reached (metadata.firstLookEmailTo). The signal digest
 * leaves that run's new signals out of its email only when the First look
 * email reached every digest recipient (see digestEmailItems): anyone it did
 * not reach, a run whose email listed only some ("+N more"), and a run whose
 * email is pending, skipped or gave up all leave the digest as it was.
 *
 * Sending is at most once: the claim marks the run "sent" before it sends, so
 * a worker that stops mid-send, or a failed write back to "pending", leaves
 * the run "sent" and it is not tried again.
 */
import { prisma } from "@traceroot/core";
import {
  isProductMailConfigured,
  resendConfig,
  sendEmail as sendProductEmail,
  signUnsubscribeToken,
  unsubscribeHeaders,
  UNSUBSCRIBE_PATH,
} from "@traceroot/core/email";
import type { LoopRunStatus, LoopRunTrigger } from "@traceroot/core/loops";
import { signalsAvailable } from "../ee/signals/config.js";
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

/** Whether an unsubscribe link can be signed on this deployment. */
function canSignUnsubscribe(): boolean {
  try {
    signUnsubscribeToken("probe@example.invalid");
    return true;
  } catch {
    return false;
  }
}

/** The metadata entry that holds a First look run's email state. */
export const FIRST_LOOK_EMAIL_KEY = "firstLookEmail";
/** The metadata entry that counts the run's failed sends. */
export const FIRST_LOOK_EMAIL_ATTEMPTS_KEY = "firstLookEmailAttempts";
/** The addresses a sent run's email reached, lowercased (a JSON array). */
export const FIRST_LOOK_EMAIL_TO_KEY = "firstLookEmailTo";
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
  loopName: string;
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

/**
 * Record the addresses a sent run's email reached, for the signal digest.
 * Never throws: the email is out, so a failed write must not send it again;
 * the digest then simply leaves nothing out.
 */
async function recordReached(runId: string, reached: string[]): Promise<void> {
  try {
    await prisma.$executeRaw`
      UPDATE loop_runs
      SET metadata = jsonb_set(metadata, ARRAY[${FIRST_LOOK_EMAIL_TO_KEY}::text], ${JSON.stringify(reached)}::jsonb)
      WHERE id = ${runId} AND metadata->>${FIRST_LOOK_EMAIL_KEY}::text = 'sent'`;
  } catch (error) {
    console.error(`[First look] run=${runId} could not record who the email reached:`, error);
  }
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
  const email = buildFirstLookEmail(input, {
    firstName: greetingName(reader.name),
    unsubscribeUrl,
  });
  if (isProductMailConfigured()) {
    const { replyTo } = resendConfig();
    const result = await sendProductEmail({
      to: reader.email,
      subject: email.subject,
      text: email.text,
      html: email.html,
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
    { to: [reader.email], subject: email.subject, text: email.text, html: email.html },
    FIRST_LOOK_EMAIL_SEND_TIMEOUT_MS,
  );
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
              (SELECT name FROM loops WHERE loops.id = loop_runs.loop_id) AS "loopName",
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
    if (!canSignUnsubscribe()) {
      // A product email must carry its opt-out link, and none can be signed.
      await settle(run, "skipped");
      log(`run=${run.id} email skipped: product email is not configured`);
      return "skipped";
    }
    const readers = await readersFor(recipients.emailAddresses);
    const optedOut = readers.filter((reader) => reader.unsubscribed).length;
    const to = readers.filter((reader) => !reader.unsubscribed);
    if (to.length === 0) {
      await settle(run, "skipped");
      log(
        `run=${run.id} email skipped: no recipient takes product email ` +
          `(${optedOut} unsubscribed, ${recipients.emailAddresses.length - readers.length} without an account)`,
      );
      return "skipped";
    }
    const input: FirstLookEmailInput = {
      projectId: run.projectId,
      projectName: recipients.projectName,
      loopId: run.loopId,
      loopName: run.loopName,
      runId: run.id,
      status: run.status,
      agentStatus: run.agentStatus,
      summary: run.summary,
      findingCount: run.findingKeys.length,
      signalsAvailable: signalsAvailable(),
    };
    // Each reader's send stands alone: one address the server rejects does not
    // hold back the rest, and once any copy has gone out the run is not sent
    // again, so nobody gets it twice.
    const reached: string[] = [];
    let noTransport = 0;
    const failures: unknown[] = [];
    for (const reader of to) {
      try {
        if (await deliver(run.id, reader, input)) reached.push(reader.email.toLowerCase());
        else noTransport += 1;
      } catch (error) {
        failures.push(error);
      }
    }
    const sent = reached.length;
    if (sent === 0 && failures.length > 0) {
      // Nobody got it: the first failure decides between a retry and giving up.
      throw failures.find((error) => !isPermanentEmailError(error)) ?? failures[0];
    }
    if (sent === 0) {
      // Neither product mail nor an SMTP transport is configured.
      await settle(run, "skipped");
      log(`run=${run.id} email skipped: email is not configured`);
      return "skipped";
    }
    // An email that named only some of the run's problems covers none of them.
    if (firstLookEmailBody(input).namesEveryFinding) await recordReached(run.id, reached);
    const failed = failures.length
      ? `; ${failures.length} failed (code=${failures.map(failureCode).join(",")})`
      : "";
    log(
      `run=${run.id} email sent (${firstLookEmailBody(input).variant}) to ${sent} of ${recipients.emailAddresses.length} recipients ` +
        `(${optedOut} unsubscribed${noTransport ? `, ${noTransport} with no transport` : ""})${failed}`,
    );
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
