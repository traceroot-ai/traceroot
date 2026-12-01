import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { directoryVerification, parseCommaList } from "./directory-verification.js";
import { FeedbackDesk, parseFeedbackConfig } from "./feedback.js";
import { parseOAuthConfig } from "./oauth.js";
import { parseMaxResultChars } from "./server.js";
import { flushTelemetry, initTelemetry } from "./telemetry.js";

const MCP_SERVICE_URL = process.env.MCP_SERVICE_URL || "http://localhost:8200";
const PORT = parseInt(new URL(MCP_SERVICE_URL).port || "8200", 10);

const oauth = parseOAuthConfig(process.env);

// Every call logs a line to stdout; with TRACEROOT_API_KEY set, it is also
// exported as a span.
const { recorder, exportOrigin } = initTelemetry();

const app = createApp({
  backendUrl: process.env.BACKEND_INTERNAL_URL || "http://localhost:8000",
  timeoutMs: 60_000,
  allowedHosts: parseCommaList(process.env.MCP_ALLOWED_HOSTS),
  oauth,
  maxResultChars: parseMaxResultChars(process.env.MCP_MAX_RESULT_CHARS),
  recorder,
  feedback: new FeedbackDesk(parseFeedbackConfig(process.env)),
});
app.route("/", directoryVerification(process.env));

serve({ fetch: app.fetch, port: PORT });
console.log(
  `TraceRoot MCP server listening on :${PORT}` +
    (exportOrigin ? `; exporting tool-call spans to ${exportOrigin}` : ""),
);

// Send the spans still waiting before the container stops (at most 5 s).
if (exportOrigin) {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void Promise.race([
        flushTelemetry(),
        new Promise((resolve) => setTimeout(resolve, 5_000)),
      ]).then(() => process.exit(0));
    });
  }
}
