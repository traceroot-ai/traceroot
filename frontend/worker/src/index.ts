/**
 * traceroot Billing Worker
 *
 * Background job processor for:
 * - Billing (hourly): usage stats, free plan blocking, Stripe metering
 */

import { prisma, syncStandardPrices } from "@traceroot/core";
import { runBillingJob, closeClickHouseClient } from "./ee/billing/index.js";
import { drainCronTicks, startCronTick, type CronTickHandle } from "./scheduling/cron-tick.js";

// Graceful shutdown handling
let isShuttingDown = false;
let billingTick: CronTickHandle | undefined;

// The job sends a workspace's overage to Stripe and then saves what it sent.
// Exiting between the two makes the next run bill those units again, so
// shutdown waits for the workspace in flight. The job stops before the next
// workspace, which keeps the wait to one workspace rather than the whole pass.
// Kept under the billing service's stop_grace_period in docker-compose.prod.yml.
const BILLING_DRAIN_TIMEOUT_MS = 50_000;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`\n[Billing Worker] Received ${signal}, shutting down gracefully...`);

  try {
    if (billingTick) await drainCronTicks([billingTick], BILLING_DRAIN_TIMEOUT_MS);
    await closeClickHouseClient();
    await prisma.$disconnect();
    console.log("[Billing Worker] Cleanup complete");
    process.exit(0);
  } catch (error) {
    console.error("[Billing Worker] Error during shutdown:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

async function main(): Promise<void> {
  console.log("[Billing Worker] traceroot Billing Worker starting...");

  // Test database connection
  try {
    const projectCount = await prisma.project.count();
    console.log(`[Billing Worker] Connected to database. Found ${projectCount} projects.`);
  } catch (error) {
    console.error("[Billing Worker] Failed to connect to database:", error);
    process.exit(1);
  }

  // Sync standard model pricing from JSON → DB
  await syncStandardPrices();

  // Schedule billing job (default: every hour at minute 5)
  const billingCron = process.env.USAGE_METERING_CRON || "5 * * * *";
  billingTick = startCronTick({
    label: "Billing Worker",
    expression: billingCron,
    tick: async () => {
      console.log("[Billing Worker] Running scheduled billing job...");
      await runBillingJob({ shouldStop: () => isShuttingDown });
    },
  });

  console.log("[Billing Worker] Scheduled jobs:");
  console.log(`  - Billing: ${billingCron}`);
  console.log("[Billing Worker] Worker is running. Press Ctrl+C to stop.");

  // Keep the process alive
  await new Promise(() => {});
}

main().catch((error) => {
  console.error("[Billing Worker] Fatal error:", error);
  process.exit(1);
});
