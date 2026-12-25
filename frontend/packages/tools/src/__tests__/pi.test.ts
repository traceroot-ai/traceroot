import { describe, expect, it, vi } from "vitest";
import { ApiClient } from "../client.js";
import { INTERNAL_BINDINGS, INTERNAL_WRITE_BINDINGS } from "../internal.js";
import { toPiAgentTool } from "../pi.js";
import type { RegistryEntry } from "../types.js";

function fakeFetch(status: number, body: unknown) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );
}

const listTracesEntry: RegistryEntry = {
  name: "list_traces",
  description: "List traces.",
  method: "get",
  path: "/api/v1/public/traces",
  inputSchema: {
    type: "object",
    properties: {
      limit: { type: "integer", description: "Items per page" },
      filters: {
        type: "array",
        items: { anyOf: [{ type: "object" }] },
        description: "Typed filter predicates",
      },
    },
    required: [],
    additionalProperties: false,
  },
};

describe("toPiAgentTool", () => {
  const createProjectEntry: RegistryEntry = {
    name: "create_project",
    description: "Create a project.",
    method: "post",
    path: "/api/v1/public/projects",
    inputSchema: {
      type: "object",
      properties: {
        workspace_id: { type: "string" },
        name: { type: "string" },
        trace_ttl_days: { type: "integer" },
      },
      required: ["workspace_id", "name", "trace_ttl_days"],
      additionalProperties: false,
    },
    bodyParams: ["workspace_id", "name", "trace_ttl_days"],
    agentHiddenParams: ["trace_ttl_days"],
    policy: { approvalClass: "none", minRole: "MEMBER", tenancy: "workspace" },
  };

  it("hides agentHiddenParams from the model's schema", () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: {},
      fetchImpl: fakeFetch(200, {}),
    });
    const tool = toPiAgentTool(createProjectEntry, { client });
    expect(Object.keys(tool.parameters.properties)).not.toContain("trace_ttl_days");
    expect(tool.parameters.properties).toHaveProperty("name");
    expect(tool.parameters.required).not.toContain("trace_ttl_days");
    expect(tool.parameters.required).toContain("workspace_id");
  });

  it("drops an agentHiddenParam the model supplied anyway", async () => {
    const fetchImpl = fakeFetch(200, { id: "p1" });
    const client = new ApiClient({ baseUrl: "http://x", headers: {}, fetchImpl });
    const tool = toPiAgentTool(createProjectEntry, { client });
    await tool.execute("call-1", {
      label: "make it",
      workspace_id: "w1",
      name: "P1",
      trace_ttl_days: 365,
    });
    const [, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ workspace_id: "w1", name: "P1" });
  });

  it("does not let a default bring an agentHiddenParam back", async () => {
    const fetchImpl = fakeFetch(200, { id: "p1" });
    const client = new ApiClient({ baseUrl: "http://x", headers: {}, fetchImpl });
    const tool = toPiAgentTool(createProjectEntry, {
      client,
      defaults: () => ({ trace_ttl_days: 365 }),
    });
    await tool.execute("call-1", { label: "make it", workspace_id: "w1", name: "P1" });
    const [, init] = fetchImpl.mock.calls[0]! as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({ workspace_id: "w1", name: "P1" });
  });

  it("injects a required label param and strips it before dispatch", async () => {
    const fetchImpl = fakeFetch(200, { data: [] });
    const client = new ApiClient({ baseUrl: "http://x", headers: {}, fetchImpl });
    const tool = toPiAgentTool(listTracesEntry, { client });

    expect(tool.name).toBe("list_traces");
    expect(tool.description).toBe("List traces.");
    expect(tool.parameters.properties).toHaveProperty("label");
    expect(tool.parameters.required).toContain("label");

    await tool.execute("call-1", { label: "Searching traces", limit: 3 });
    const [url] = fetchImpl.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.searchParams.get("limit")).toBe("3");
    expect(parsed.searchParams.has("label")).toBe(false);
  });

  it("passes structured param schemas through unchanged for the model", () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: {},
      fetchImpl: fakeFetch(200, {}),
    });
    const tool = toPiAgentTool(listTracesEntry, { client });
    expect(tool.parameters.properties.filters).toEqual(
      listTracesEntry.inputSchema.properties.filters,
    );
  });

  it("hides fixedArgs from the model schema but sends them, honoring pathOverride", async () => {
    const fetchImpl = fakeFetch(200, { data: [] });
    const client = new ApiClient({ baseUrl: "http://x", headers: {}, fetchImpl });
    const tool = toPiAgentTool(listTracesEntry, {
      client,
      pathOverride: "/api/v1/projects/{project_id}/traces",
      fixedArgs: { project_id: "p9", limit: 10 },
    });

    expect(tool.parameters.properties).not.toHaveProperty("project_id");
    expect(tool.parameters.properties).not.toHaveProperty("limit");

    await tool.execute("call-1", { label: "Searching" });
    const [url] = fetchImpl.mock.calls[0]!;
    const parsed = new URL(String(url));
    expect(parsed.pathname).toBe("/api/v1/projects/p9/traces");
    expect(parsed.searchParams.get("limit")).toBe("10");
  });

  it("formats results with formatResult, defaulting to pretty JSON", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: {},
      fetchImpl: fakeFetch(200, { data: [{ trace_id: "t1" }] }),
    });
    const formatted = toPiAgentTool(listTracesEntry, {
      client,
      formatResult: (result) => `rows: ${(result as { data: unknown[] }).data.length}`,
    });
    const formattedResult = await formatted.execute("call-1", { label: "x" });
    expect(formattedResult).toEqual({
      content: [{ type: "text", text: "rows: 1" }],
      details: undefined,
    });

    const plain = toPiAgentTool(listTracesEntry, {
      client: new ApiClient({
        baseUrl: "http://x",
        headers: {},
        fetchImpl: fakeFetch(200, { data: [] }),
      }),
    });
    const plainResult = await plain.execute("call-1", { label: "x" });
    expect(plainResult.content[0]!.text).toBe(JSON.stringify({ data: [] }, null, 2));
  });

  it("attaches structured details beside the text when the binding asks, and never otherwise", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: {},
      fetchImpl: fakeFetch(200, { data: [{ trace_id: "t1" }] }),
    });
    const withDetails = toPiAgentTool(listTracesEntry, {
      client,
      formatResult: () => "one row",
      details: (result) => ({
        kind: "trace_list",
        ids: (result as { data: { trace_id: string }[] }).data.map((r) => r.trace_id),
      }),
    });
    await expect(withDetails.execute("call-1", { label: "x" })).resolves.toEqual({
      content: [{ type: "text", text: "one row" }],
      details: { kind: "trace_list", ids: ["t1"] },
    });

    // A failure carries no details: the surface must not card a result that
    // is really an error message.
    const failing = toPiAgentTool(listTracesEntry, {
      client: new ApiClient({
        baseUrl: "http://x",
        headers: {},
        fetchImpl: fakeFetch(500, { detail: "boom" }),
      }),
      details: () => ({ kind: "trace_list" }),
    });
    const failed = await failing.execute("call-1", { label: "x" });
    expect(failed.details).toBeUndefined();
    expect(failed.content[0]!.text).toContain("Error calling");
  });

  it("renders errors as text instead of throwing", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: {},
      fetchImpl: fakeFetch(403, { detail: "Forbidden" }),
    });
    const tool = toPiAgentTool(listTracesEntry, { client });
    const result = await tool.execute("call-1", { label: "x" });
    expect(result.details).toBeUndefined();
    expect(result.content[0]!.text).toContain("list_traces");
    expect(result.content[0]!.text).toContain("Forbidden");
  });

  it("customizes error rendering with formatError when defined", async () => {
    const client = new ApiClient({
      baseUrl: "http://x",
      headers: {},
      fetchImpl: fakeFetch(404, { detail: "Not found" }),
    });
    const tool = toPiAgentTool(listTracesEntry, {
      client,
      formatError: (error) => (error.status === 404 ? "Custom 404 message" : undefined),
    });

    const result404 = await tool.execute("call-1", { label: "x" });
    expect(result404.content[0]!.text).toBe("Custom 404 message");

    const client500 = new ApiClient({
      baseUrl: "http://x",
      headers: {},
      fetchImpl: fakeFetch(500, { detail: "Server error" }),
    });
    const tool500 = toPiAgentTool(listTracesEntry, {
      client: client500,
      formatError: (error) => (error.status === 404 ? "Custom 404 message" : undefined),
    });
    const result500 = await tool500.execute("call-1", { label: "x" });
    expect(result500.content[0]!.text).toBe(
      "Error calling list_traces: API error 500: Server error",
    );
  });
});

describe("INTERNAL_BINDINGS", () => {
  it("covers exactly the agent's current read set with project-scoped templates", () => {
    expect(INTERNAL_BINDINGS).toEqual({
      list_traces: "/api/v1/projects/{project_id}/traces",
      list_sessions: "/api/v1/projects/{project_id}/sessions",
      get_session: "/api/v1/projects/{project_id}/sessions/{session_id}",
      get_trace: "/api/v1/projects/{project_id}/traces/{trace_id}",
      list_detectors: "/api/v1/projects/{project_id}/detectors",
      get_detector: "/api/v1/projects/{project_id}/detectors/{detector_id}",
      list_findings: "/api/v1/projects/{project_id}/detectors/findings",
      get_finding: "/api/v1/projects/{project_id}/detectors/findings/{finding_id}",
      get_finding_by_trace: "/api/v1/projects/{project_id}/detectors/traces/{trace_id}/finding",
      list_dashboards: "/api/v1/internal/projects/{project_id}/dashboards",
      get_dashboard: "/api/v1/internal/projects/{project_id}/dashboards/{dashboard_id}",
      get_dashboard_data: "/api/v1/internal/projects/{project_id}/dashboards/{dashboard_id}/data",
      run_widget_query: "/api/v1/projects/{project_id}/widgets/query",
      get_widget: "/api/v1/internal/projects/{project_id}/widgets/{widget_id}",
      get_widget_data: "/api/v1/internal/projects/{project_id}/widgets/{widget_id}/data",
      list_alerts: "/api/v1/internal/projects/{project_id}/alerts",
      get_alert: "/api/v1/internal/projects/{project_id}/alerts/{alert_id}",
      get_evaluation_run: "/api/v1/internal/projects/{project_id}/evaluation-runs/{run_id}",
      list_datasets: "/api/v1/internal/projects/{project_id}/datasets",
      get_dataset: "/api/v1/internal/projects/{project_id}/datasets/{dataset_id}",
      list_dataset_versions:
        "/api/v1/internal/projects/{project_id}/datasets/{dataset_id}/versions",
      get_dataset_version: "/api/v1/internal/projects/{project_id}/dataset-versions/{version_id}",
      run_sql: "/api/v1/internal/projects/{project_id}/sql",
      get_sql_schema: "/api/v1/internal/projects/{project_id}/sql/schema",
    });
  });
});

describe("INTERNAL_WRITE_BINDINGS", () => {
  it("covers exactly the agent's current write set with flat trusted-caller routes", () => {
    expect(INTERNAL_WRITE_BINDINGS).toEqual({
      create_detector: "/api/internal/write/detectors",
      create_dashboard: "/api/internal/write/dashboards",
      create_widget: "/api/internal/write/widgets",
      create_alert: "/api/internal/write/alerts",
      create_test_case_from_trace: "/api/internal/write/test-cases",
      update_detector: "/api/internal/write/detectors/{id}",
      update_dashboard: "/api/internal/write/dashboards/{id}",
      update_widget: "/api/internal/write/widgets/{id}",
      update_alert: "/api/internal/write/alerts/{id}",
      set_alert_status: "/api/internal/write/alerts/{id}/status",
      delete_detector: "/api/internal/write/detectors/{id}",
      delete_dashboard: "/api/internal/write/dashboards/{id}",
      delete_widget: "/api/internal/write/widgets/{id}",
      delete_alert: "/api/internal/write/alerts/{id}",
    });
  });

  it("binds only project-tenancy tools: the workspace and project writes stay off the agent", () => {
    for (const name of Object.keys(INTERNAL_WRITE_BINDINGS)) {
      expect(name).not.toMatch(/_(workspace|project)$/);
    }
  });

  it("puts the resource id in the path of every update and delete, never in the body", () => {
    for (const [name, template] of Object.entries(INTERNAL_WRITE_BINDINGS)) {
      expect(template.includes("{id}")).toBe(!name.startsWith("create_"));
    }
  });
});

describe("toPiAgentTool defaults", () => {
  const queryEntry: RegistryEntry = {
    name: "run_widget_query",
    description: "Run a widget query.",
    method: "post",
    path: "/api/v1/public/widgets/query",
    inputSchema: {
      type: "object",
      properties: {
        project_id: { type: "string" },
        spec: { type: "object" },
        range: { type: "string", enum: ["1d", "7d"] },
      },
      required: ["spec"],
      additionalProperties: false,
    },
    bodyParams: ["spec", "range"],
    policy: { approvalClass: "none", minRole: "VIEWER", tenancy: "project" },
  };

  function toolWith(defaults: () => Record<string, unknown>) {
    const fetch = fakeFetch(200, { ok: true });
    const client = new ApiClient({ baseUrl: "http://x", headers: {}, fetchImpl: fetch });
    const tool = toPiAgentTool(queryEntry, {
      client,
      pathOverride: "/api/v1/projects/{project_id}/widgets/query",
      fixedArgs: { project_id: "p1" },
      defaults,
    });
    return { tool, fetch };
  }

  async function bodySent(fetch: ReturnType<typeof fakeFetch>) {
    const init = fetch.mock.calls[0][1] as RequestInit;
    return JSON.parse(init.body as string) as Record<string, unknown>;
  }

  it("fills a param the model omitted from the per-call defaults", async () => {
    // The page's selected range travels with the message; when the model
    // says nothing about a window, the query runs for that range.
    const { tool, fetch } = toolWith(() => ({ range: "7d" }));
    await tool.execute("c1", { label: "q", spec: { view: "spans" } });
    expect(await bodySent(fetch)).toEqual({ spec: { view: "spans" }, range: "7d" });
  });

  it("keeps the model's value when it names one", async () => {
    // "last day" in the message beats the page's picker: the user asked.
    const { tool, fetch } = toolWith(() => ({ range: "7d" }));
    await tool.execute("c1", { label: "q", spec: { view: "spans" }, range: "1d" });
    expect((await bodySent(fetch)).range).toBe("1d");
  });

  it("reads the defaults at call time, not when the tool was built", async () => {
    // Tools are built once per session; the window changes per message.
    let current = "1d";
    const { tool, fetch } = toolWith(() => ({ range: current }));
    current = "30d";
    await tool.execute("c1", { label: "q", spec: { view: "spans" } });
    expect((await bodySent(fetch)).range).toBe("30d");
  });

  it("reports a throwing defaults callback as tool-result text, like any failure", async () => {
    const { tool, fetch } = toolWith(() => {
      throw new Error("no window for this message");
    });
    const result = await tool.execute("c1", { label: "q", spec: { view: "spans" } });
    expect(result.content[0]).toEqual({
      type: "text",
      text: "Error calling run_widget_query: no window for this message",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("hands the model's args to the defaults function so it can stand down", async () => {
    const seen: unknown[] = [];
    const { tool, fetch } = toolWith((supplied) => {
      seen.push(supplied);
      return "range" in supplied ? {} : { range: "7d" };
    });
    await tool.execute("c1", { label: "q", spec: { view: "spans" }, range: "1d" });
    expect(seen).toEqual([{ spec: { view: "spans" }, range: "1d" }]);
    expect((await bodySent(fetch)).range).toBe("1d");
  });

  it("lets a surface replace the entry's description with the truth that applies to it", () => {
    const fetch = fakeFetch(200, {});
    const client = new ApiClient({ baseUrl: "http://x", headers: {}, fetchImpl: fetch });
    const tool = toPiAgentTool(queryEntry, { client, description: "Page-window edition." });
    expect(tool.description).toBe("Page-window edition.");
    expect(toPiAgentTool(queryEntry, { client }).description).toBe("Run a widget query.");
  });

  it("leaves the schema alone: a defaulted param stays visible and optional", () => {
    const { tool } = toolWith(() => ({ range: "7d" }));
    expect(tool.parameters.properties.range).toEqual({ type: "string", enum: ["1d", "7d"] });
    expect(tool.parameters.required).toEqual(["label", "spec"]);
  });
});
