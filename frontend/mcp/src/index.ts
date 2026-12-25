import type { Server } from "node:http";
import { createApp, listen } from "./app.js";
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

// listen() passes serve() no createServer option, so this is a plain HTTP server.
const server = listen(app, PORT) as Server;
console.log(
  `TraceRoot MCP server listening on :${PORT}` +
    (exportOrigin ? `; exporting tool-call spans to ${exportOrigin}` : ""),
);

// The calls being answered right now, so a stop can let them finish. A stop
// waits for these, not for the connections: a keep-alive connection that was
// busy when the server closed stays open after its call. A call ends on
// "close", which also comes when the client hangs up before the answer.
let running = 0;
let lastCallDone = () => {};
server.on("request", (_request, response) => {
  running += 1;
  response.once("close", () => {
    running -= 1;
    if (running === 0) lastCallDone();
  });
});

// Stop on SIGTERM and SIGINT, with or without telemetry. In the container Node
// is PID 1, which keeps running through a stop signal the program doesn't
// handle, so the stop would wait out the grace period and end in a kill. Take
// no new connections, let the calls already running finish, send the spans
// still waiting, then exit: all of it within 5 s.
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => {
    server.close();
    const finished = new Promise<void>((resolve) => {
      lastCallDone = resolve;
      if (running === 0) resolve();
    });
    // With no call left, close the kept connections too, so no new call can
    // start on one while the spans go out.
    const idle = finished.then(() => server.closeIdleConnections());
    const done = exportOrigin ? idle.then(flushTelemetry) : idle;
    const limit = new Promise((resolve) => setTimeout(resolve, 5_000));
    void Promise.race([done, limit]).then(() => process.exit(0));
  });
}
