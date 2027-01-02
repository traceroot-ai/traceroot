/**
 * The fast loop: start the fixture-backed rest stand-in and the MCP app on
 * local ports, then run the parity harness against them. FIXTURES, NOT THE LIVE
 * RESULT: the numbers this prints say the harness and the service agree on fake
 * data, nothing more. With --writes the stand-in's key can write and the run
 * makes the 3 writes too.
 *
 *   pnpm --filter @traceroot/mcp parity:mock [--only get_trace] [--writes]
 */
import { serve } from "@hono/node-server";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createApp } from "../src/app.js";
import { startMockRest } from "./mock-rest.js";
import { report, runParity, type ParityOptions, type Verdict } from "./parity.js";

const KEY = "tr-fixture-key";

export async function runParityMock(
  options: Pick<ParityOptions, "only" | "writes"> = {},
): Promise<Verdict[]> {
  const { only, writes = false } = options;
  const rest = await startMockRest(KEY, { canWrite: writes });
  const app = serve({
    fetch: createApp({ backendUrl: rest.url }).fetch,
    port: 0,
    hostname: "127.0.0.1",
  });
  await new Promise((resolve) => app.once("listening", resolve));
  const url = `http://127.0.0.1:${(app.address() as { port: number }).port}/mcp`;
  try {
    return await runParity({ url, key: KEY, host: rest.url, only, writes });
  } finally {
    app.close();
    rest.server.close();
  }
}

async function main() {
  // Only --only and --writes: the fixtures fix the endpoint, key and host, and
  // the run id is found as on a live run, so a flag that would point the run
  // somewhere else is refused as unknown.
  const { values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: { only: { type: "string" }, writes: { type: "boolean" } },
  });
  console.log("FIXTURE-BACKED RUN\n");
  process.exit(report(await runParityMock(values), values) ? 0 : 1);
}

// `vite-node --script` puts this file in argv[1]; importing it runs nothing.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
