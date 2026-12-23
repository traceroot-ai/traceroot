import { NextRequest, NextResponse } from "next/server";
import { verifyInternalSecret } from "@/lib/auth-helpers";
import { runFollowUps } from "@/lib/lifecycle/follow-up-job";
import { runWelcomeFallback } from "@/lib/email/welcome/welcome-schedule";
import { runNewsletterJob } from "@/lib/newsletter-job";
import { cleanupTraceSnapshots } from "@/lib/trace-snapshot-cleanup";
import { reportDailyTraceCounts } from "@/lib/trace-count";
import { syncPendingEmailPreferences } from "@/lib/lifecycle/email-preference-sync";

// POST /api/internal/scheduled-tick
//
// The web app's periodic work, called every 15 minutes by the detector service's
// BullMQ job scheduler (frontend/worker/src/web-tick). Each task here is safe to
// run twice and in two overlapping ticks, so the caller may retry freely: each
// workspace owner's daily trace_count (lib/trace-count.ts), the welcome emails
// that fell due without the sign-up questions sending them
// (lib/email/welcome/welcome-schedule.ts, cloud only), and the follow-up emails
// (lib/lifecycle/follow-up-job.ts, off unless enabled), and adding people to
// the newsletter segment 14 days after sign-up (lib/newsletter-job.ts, off
// unless enabled). The welcome runs before
// the follow-ups, which only go to people who have had it. Each task catches its
// own failure, so one failing never stops the others. Trust is the X-Internal-Secret. Never log addresses.
export async function POST(request: NextRequest) {
  if (!verifyInternalSecret(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const snapshotCleanup = await cleanupTraceSnapshots().catch((error: unknown) => {
    console.error(`[trace-snapshots] cleanup failed: ${String(error)}`);
    return null;
  });
  const traceCounts = await reportDailyTraceCounts().catch((error: unknown) => {
    console.error(`[trace-count] daily report failed: ${String(error)}`);
    return { error: "failed" as const };
  });
  const welcomes = await runWelcomeFallback().catch((error: unknown) => {
    console.error(`[welcome] scheduled run failed: ${String(error)}`);
    return { error: "failed" as const };
  });
  const followUps = await runFollowUps().catch((error: unknown) => {
    console.error(`[follow-ups] run failed: ${String(error)}`);
    return { error: "failed" as const };
  });
  // Finishes the product-email choices whose provider sync did not complete on
  // the unsubscribe page (lib/lifecycle/email-preference-sync.ts). Before the
  // newsletter, which reads the provider's topic; bounded in people and time,
  // like the newsletter, so a slow provider leaves the newsletter its turn
  // within the worker's timeout.
  const emailPreferences = await syncPendingEmailPreferences().catch((error: unknown) => {
    console.error(`[email-preferences] sync failed: ${String(error)}`);
    return { error: "failed" as const };
  });
  const newsletter = await runNewsletterJob().catch((error: unknown) => {
    console.error(`[newsletter] scheduled run failed: ${String(error)}`);
    return { error: "failed" as const };
  });
  return NextResponse.json({
    snapshotCleanup,
    traceCounts,
    welcomes,
    followUps,
    emailPreferences,
    newsletter,
  });
}
