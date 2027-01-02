/**
 * A stand-in for the public API that answers the 28 exposed reads from
 * fixtures/*.json and the 3 writes from the request. FIXTURES, NOT THE REAL
 * BACKEND: it gives the parity harness a fast loop and never counts as the live
 * result. Any bearer but the key it was started with is a 401. Its credential
 * check says the key can write only when started with `canWrite`, and a write
 * must name the key's project, as the backend requires.
 */
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { PROBE_PATH } from "../src/credential-check.js";
import {
  EXPOSED_TOOLS,
  exposedEntries,
  exposedWriteEntries,
  type ExposedWriteTool,
} from "../src/exposure.js";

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

/** The project the mock's key is for, as the fixtures name it. */
export const MOCK_PROJECT = "project-fixture";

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

type Body = Record<string, unknown>;

/**
 * Each write's 200 response, in the public API's shape, built from the request
 * (body and path params) so a call that sent the wrong thing shows in the result.
 */
export const WRITE_ANSWERS: Record<
  ExposedWriteTool,
  (body: Body, params: Record<string, string>) => unknown
> = {
  set_signal_status: (body, params) => ({
    updated: true,
    changed: ["status"],
    signal: {
      signal_id: params.signal_id,
      project_id: body.project_id,
      detector_id: "detector-001",
      title: "Refund tool called without an order id",
      status: body.status,
      resolved_at: body.status === "resolved" ? "2026-06-02T10:00:00Z" : null,
      reopen_count: 0,
    },
  }),
  create_detector: (body) => ({
    id: "detector-002",
    name: body.name,
    project_id: body.project_id,
    enabled: body.enabled ?? true,
    sample_rate: body.sample_rate ?? 25,
    created: true,
  }),
  create_widget: (body) => ({
    id: "widget-002",
    dashboard_id: body.dashboard_id,
    title: body.title,
    type: body.type,
    created: true,
  }),
};

/** The credential check's answer for the mock's key: an OAuth sign-in when it can write. */
function credentialCheck(canWrite: boolean) {
  return {
    kind: canWrite ? "oauth" : "api_key",
    project_id: MOCK_PROJECT,
    project_name: "Fixture project",
    project_url: `http://ui.mock/projects/${MOCK_PROJECT}`,
    identity: canWrite
      ? {
          user_id: "user-fixture",
          name: "Fixture user",
          email: "fixture@example.com",
          api_key_name: null,
        }
      : { user_id: null, name: null, email: null, api_key_name: "fixture key" },
    can_write: canWrite,
  };
}

type Route = { method: string; parts: string[] } & (
  | { read: keyof typeof FIXTURES }
  | { write: ExposedWriteTool }
);

/** The routes as path segments; a literal segment outranks a `{param}` one. */
const ROUTES: Route[] = [
  ...exposedEntries().map((entry) => ({
    method: entry.method.toUpperCase(),
    parts: entry.path.split("/"),
    read: entry.name as keyof typeof FIXTURES,
  })),
  ...exposedWriteEntries().map((entry) => ({
    method: entry.method.toUpperCase(),
    parts: entry.path.split("/"),
    write: entry.name as ExposedWriteTool,
  })),
].sort(
  (a, b) =>
    a.parts.filter((part) => part.startsWith("{")).length -
    b.parts.filter((part) => part.startsWith("{")).length,
);

function match(method: string, path: string) {
  const got = path.split("/");
  const route = ROUTES.find(
    (route) =>
      route.method === method &&
      route.parts.length === got.length &&
      route.parts.every((part, i) => part.startsWith("{") || part === got[i]),
  );
  if (route === undefined) return undefined;
  const params = Object.fromEntries(
    route.parts.flatMap((part, i) =>
      part.startsWith("{") ? [[part.slice(1, -1), decodeURIComponent(got[i])]] : [],
    ),
  );
  return { route, params };
}

/** The request's JSON object body; anything else counts as an empty one. */
async function readBody(req: IncomingMessage): Promise<Body> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return body !== null && typeof body === "object" && !Array.isArray(body) ? (body as Body) : {};
  } catch {
    return {};
  }
}

export function startMockRest(
  apiKey: string,
  { canWrite = false, port = 0 }: { canWrite?: boolean; port?: number } = {},
): Promise<{ server: Server; url: string }> {
  const server = createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${apiKey}`) {
      return send(401, { detail: "Invalid API key" });
    }
    const path = new URL(req.url ?? "/", "http://mock").pathname;
    if (req.method === "GET" && path === PROBE_PATH) return send(200, credentialCheck(canWrite));
    const found = match(req.method ?? "GET", path);
    if (found === undefined) return send(404, { detail: "Not found" });
    const { route, params } = found;
    if ("read" in route) return send(200, FIXTURES[route.read]());
    if (!canWrite) {
      return send(403, {
        detail:
          'This connection is read-only. Reconnect and turn on "Allow changes" to make changes.',
      });
    }
    const body = await readBody(req);
    if (body.project_id !== MOCK_PROJECT) {
      return send(403, { detail: "project_id is not the project this credential is for" });
    }
    send(200, WRITE_ANSWERS[route.write](body, params));
  });
  return new Promise((resolve) =>
    server.listen(port, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${address.port}` });
    }),
  );
}
