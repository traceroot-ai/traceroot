import { serve } from "@hono/node-server";
import { createApp, parseAllowedHosts, parseVerificationTokens, parseListenPort } from "./app.js";
import { shouldServeAfterIssuerCheck } from "./issuer-check.js";
import { parseOAuthConfig } from "./oauth.js";
import { parseMaxResultChars } from "./server.js";
import { flushTelemetry, initTelemetry } from "./telemetry.js";

const MCP_SERVICE_URL = process.env.MCP_SERVICE_URL || "http://localhost:8200";
const PORT = parseListenPort(MCP_SERVICE_URL);

const oauth = parseOAuthConfig(process.env);

// With OAuth on, refuse to serve when the advertised issuer is not the
// authorization server's own: a mismatch fails every sign-in silently.
if (
  oauth &&
  !(await shouldServeAfterIssuerCheck(oauth, {
    internalOrigin: process.env.TRACEROOT_UI_URL || undefined,
  }))
) {
  process.exit(1);
}

// Every call logs a line to stdout; with TRACEROOT_API_KEY set, it is also
// exported as a span.
const { recorder, exportOrigin } = initTelemetry();

const app = createApp({
  backendUrl: process.env.BACKEND_INTERNAL_URL || "http://localhost:8000",
  timeoutMs: 60_000,
  allowedHosts: parseAllowedHosts(process.env.MCP_ALLOWED_HOSTS),
  oauth,
  maxResultChars: parseMaxResultChars(process.env.MCP_MAX_RESULT_CHARS),
  openaiAppsChallenge: process.env.MCP_OPENAI_APPS_CHALLENGE?.trim() || undefined,
  googleConnectedAppsTokens: parseVerificationTokens(process.env.MCP_GOOGLE_CONNECTED_APPS_TOKENS),
  recorder,
});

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
