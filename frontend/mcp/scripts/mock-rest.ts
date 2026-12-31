/**
 * A stand-in for the public API that answers the 28 exposed routes from
 * fixtures/*.json. FIXTURES, NOT THE REAL BACKEND: it gives the parity harness
 * a fast loop and never counts as the live result. Any bearer but the key it
 * was started with is a 401.
 */
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { EXPOSED_TOOLS, exposedEntries } from "../src/exposure.js";

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), "utf8"));

const traces = fixture("traces");
const sessions = fixture("sessions");
const findings = fixture("findings");
const signals = fixture("signals");
const detectors = fixture("detectors");
const alerts = fixture("alerts");
const dashboards = fixture("dashboards");
const datasets = fixture("datasets");
const evaluations = fixture("evaluations");
const sql = fixture("sql");
let queries = 0;

/** Each exposed tool's 200 response; the route it answers on is the registry's. */
export const FIXTURES: Record<(typeof EXPOSED_TOOLS)[number], () => unknown> = {
  list_traces: () => traces.list,
  get_trace: () => traces.detail,
  list_sessions: () => sessions.list,
  get_session: () => sessions.detail,
  list_findings: () => findings.list,
  get_finding: () => findings.detail,
  get_finding_by_trace: () => findings.detail,
  list_signals: () => signals.list,
  get_signal: () => signals.detail,
  list_detectors: () => detectors.list,
  get_detector: () => detectors.detail,
  list_alerts: () => alerts.list,
  get_alert: () => alerts.detail,
  list_dashboards: () => dashboards.list,
  get_dashboard: () => dashboards.detail,
  get_dashboard_data: () => dashboards.data,
  run_widget_query: () => dashboards.query,
  get_widget: () => dashboards.widget,
  get_widget_data: () => dashboards.widgetData,
  list_evaluations: () => evaluations.list,
  list_evaluation_runs: () => evaluations.runs,
  get_evaluation_run: () => fixture("evaluation-run"),
  list_datasets: () => datasets.list,
  get_dataset: () => datasets.detail,
  list_dataset_versions: () => datasets.versions,
  get_dataset_version: () => datasets.version,
  get_sql_schema: () => sql.schema,
  // elapsed_ms changes on every call, as a real query's does.
  run_sql: () => ({ ...(sql.result as object), elapsed_ms: 10 + ++queries }),
};

/** The routes as path segments; a literal segment outranks a `{param}` one. */
const ROUTES = exposedEntries()
  .map((entry) => ({
    name: entry.name as keyof typeof FIXTURES,
    method: entry.method.toUpperCase(),
    parts: entry.path.split("/"),
  }))
  .sort(
    (a, b) =>
      a.parts.filter((part) => part.startsWith("{")).length -
      b.parts.filter((part) => part.startsWith("{")).length,
  );

function match(method: string, path: string) {
  const got = path.split("/");
  return ROUTES.find(
    (route) =>
      route.method === method &&
      route.parts.length === got.length &&
      route.parts.every((part, i) => part.startsWith("{") || part === got[i]),
  );
}

export function startMockRest(apiKey: string, port = 0): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      return send(401, { detail: "Invalid API key" });
    }
    const route = match(req.method ?? "GET", new URL(req.url ?? "/", "http://mock").pathname);
    if (route === undefined) return send(404, { detail: "Not found" });
    send(200, FIXTURES[route.name]());
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${address.port}` });
    }),
  );
}
