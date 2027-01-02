/**
 * The scheduled tick's newsletter task: adds people to the newsletter segment
 * 14 days after they sign up (@traceroot/core/email's runNewsletterAudience).
 * Cloud only. Enrollment needs NEWSLETTER_SEGMENT_ENABLED, but pending
 * removals run independently on production ticks. With
 * NEWSLETTER_SEGMENT_DRY_RUN "true" it reads and counts but writes nothing.
 * The follow-up switches do not apply: the newsletter is not a follow-up.
 */
import { prisma } from "@traceroot/core";
import {
  retryBounceRemovals,
  runNewsletterAudience,
  type AudienceRun,
} from "@traceroot/core/email";
import { isCloud } from "@/lib/server/cloud";

/**
 * People per tick, and how long it may spend on them. The provider allows a few
 * calls a second and the tick's caller gives up after 60 seconds, after the
 * other tasks have run; a backlog is worked through over several ticks.
 */
const PER_TICK = 10;
const TICK_BUDGET_MS = 20_000;

export type NewsletterMode = "off" | "dry_run" | "apply";

export function newsletterMode(
  environment: Record<string, string | undefined> = process.env,
): NewsletterMode {
  const on = (name: string) => environment[name]?.trim().toLowerCase() === "true";
  if (on("NEWSLETTER_SEGMENT_DRY_RUN")) return "dry_run";
  return on("NEWSLETTER_SEGMENT_ENABLED") ? "apply" : "off";
}

export async function runNewsletterJob(
  options: { now?: Date; fetchImpl?: typeof fetch } = {},
): Promise<AudienceRun | { mode: "off" }> {
  const mode = newsletterMode();
  if (!isCloud()) return { mode: "off" };
  const start = Date.now();
  const applying = mode === "apply";
  const attempted = await retryBounceRemovals(prisma, {
    limit: applying ? PER_TICK / 2 : PER_TICK,
    budgetMs: applying ? TICK_BUDGET_MS / 2 : TICK_BUDGET_MS,
    fetchImpl: options.fetchImpl,
  });
  if (mode === "off") return { mode: "off" };
  return runNewsletterAudience(prisma, {
    mode: { kind: "scheduled", now: options.now ?? new Date() },
    apply: mode === "apply",
    limit: PER_TICK - attempted,
    budgetMs: Math.max(0, TICK_BUDGET_MS - (Date.now() - start)),
    fetchImpl: options.fetchImpl,
  });
}
