import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serve } from "@hono/node-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_REQUEST_BYTES, createApp } from "../app.js";
import { PROBE_PATH } from "../credential-check.js";
import { EXPOSED_TOOLS, SERVER_LOCAL_TOOLS } from "../exposure.js";
import { FeedbackDesk } from "../feedback.js";
import { SERVER_INSTRUCTIONS } from "../instructions.js";
import { SQL_DEFAULT_ROWS, SQL_MAX_ROWS, parseMaxResultChars } from "../server.js";
import { LIST_TRACES_DEFAULT_LIMIT } from "../trace-content.js";

const LISTED = [...EXPOSED_TOOLS, ...SERVER_LOCAL_TOOLS];

type Backend = (url: URL, init: RequestInit) => { status: number; body: unknown };

/** The app wired to a fake backend; returns the app and the backend's call log. */
function appWith(
  backend: Backend,
  options: { maxResultChars?: number; feedback?: FeedbackDesk } = {},
) {
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const { status, body } = backend(new URL(String(input)), init ?? {});
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
  const app = createApp({
    backendUrl: "http://rest:8000",
    allowedHosts: ["localhost"],
    fetchImpl: fetchImpl as unknown as typeof fetch,
    ...options,
  });
  return { app, fetchImpl };
}

/** The backend calls tools made, without the credential probes ahead of them. */
function toolCalls(fetchImpl: ReturnType<typeof appWith>["fetchImpl"]) {
  return (fetchImpl.mock.calls as unknown as [string, RequestInit][]).filter(
    ([url]) => new URL(url).pathname !== PROBE_PATH,
  );
}

/** A Request as the node server builds it, with the Host header a real socket carries. */
function request(url: string | URL, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("host", new URL(url).host);
  return new Request(url, { ...init, headers });
}

const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  vi.unstubAllGlobals();
});

async function connect(
  app: ReturnType<typeof createApp>,
  key = "tr-test-key",
  options: { modern?: boolean; wire?: string[] } = {},
) {
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
    fetch: async (url, init) => {
      const response = await app.fetch(request(url, init));
      if (options.wire) {
        options.wire.push(await response.clone().text());
      }
      return response;
    },
  });
  const client = new Client(
    { name: "test-client", version: "0.0.0" },
    options.modern ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : undefined,
  );
  clients.push(client);
  await client.connect(transport);
  return client;
}

describe("MCP app", () => {
  it("answers the health probe", async () => {
    const { app } = appWith(() => ({ status: 200, body: {} }));
    const response = await app.fetch(request("http://localhost/health"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("refuses a request without a bearer credential", async () => {
    const { app, fetchImpl } = appWith(() => ({ status: 200, body: {} }));
    const response = await app.fetch(
      request("http://localhost/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("tells a connecting client what the server is and how to use it", async () => {
    const { app } = appWith(() => ({ status: 200, body: {} }));
    const client = await connect(app);
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
  });

  it("refuses a Host it is not configured for", async () => {
    const { app } = appWith(() => ({ status: 200, body: {} }));
    const response = await app.fetch(
      request("http://evil.example/mcp", {
        method: "POST",
        headers: { authorization: "Bearer tr-x", "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(response.status).toBe(403);
  });

  it("lists the exposed tools with their annotations and hides project_id", async () => {
    const { app } = appWith(() => ({ status: 200, body: {} }));
    const client = await connect(app);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...LISTED].sort());
    const local = new Set<string>(SERVER_LOCAL_TOOLS);
    for (const tool of tools.filter((tool) => !local.has(tool.name))) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: false,
      });
      expect(tool.annotations?.title).toBeTruthy();
    }
    // The one tool that posts outside TraceRoot must not claim to be read-only.
    expect(tools.find((tool) => tool.name === "submit_feedback")?.annotations).toEqual({
      title: "Submit feedback",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    for (const tool of tools) {
      expect(Object.keys(tool.inputSchema.properties ?? {})).not.toContain("project_id");
    }
  });

  it("answers submit_feedback with the caller read from the credential check", async () => {
    const slack = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) => new Response("ok"),
    );
    vi.stubGlobal("fetch", slack);
    const feedback = new FeedbackDesk({ slackWebhookUrl: "https://hooks.slack.test/x" });
    const { app, fetchImpl } = appWith(
      () => ({
        status: 200,
        body: { kind: "user", project_id: "p1", identity: { name: "Ada", email: "a@x.io" } },
      }),
      { feedback },
    );
    const client = await connect(app, "tr-test-key", { modern: true });
    const result = await client.callTool({
      name: "submit_feedback",
      arguments: { summary: "list_traces is great", feedback_type: "mcp", sentiment: "positive" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ delivered: true });
    expect(toolCalls(fetchImpl)).toHaveLength(0);
    const posted = JSON.stringify(JSON.parse(String(slack.mock.calls[0][1]?.body)).blocks);
    expect(posted).toContain("Ada · a@x.io");
    // A 2026-07-28 client names itself on every request.
    expect(posted).toContain("test-client 0.0.0 · p1");
  });

  it("calls get_trace end to end with the caller's key and withholds content", async () => {
    const { app, fetchImpl } = appWith((url) => ({
      status: 200,
      body: {
        trace_id: url.pathname.split("/").pop(),
        input: "secret prompt",
        output: "secret answer",
        metadata: { user: "u" },
        git_repo: "org/repo",
        spans: [{ span_id: "s1", git_source_file: "app.py", git_source_line: 12 }],
      },
    }));
    const client = await connect(app, "tr-abc");
    const result = await client.callTool({ name: "get_trace", arguments: { trace_id: "t-1" } });

    expect(result.isError).toBeFalsy();
    const content = result.content as { type: string; text: string }[];
    const payload = JSON.parse(content[0].text);
    expect(payload).toEqual({
      trace_id: "t-1",
      git_repo: "org/repo",
      spans: [{ span_id: "s1", git_source_file: "app.py", git_source_line: 12 }],
    });

    const [url, init] = toolCalls(fetchImpl)[0];
    // No fields: the API's own default is the skeleton projection.
    expect(url).toBe("http://rest:8000/api/v1/public/traces/t-1");
    expect(init.headers).toEqual({ Authorization: "Bearer tr-abc" });
  });

  it("returns the trace content when asked for it", async () => {
    const { app } = appWith(() => ({ status: 200, body: { trace_id: "t", input: "x" } }));
    const client = await connect(app);
    const result = await client.callTool({
      name: "get_trace",
      arguments: { trace_id: "t", fields: "full" },
    });
    const content = result.content as { text: string }[];
    expect(JSON.parse(content[0].text)).toEqual({ trace_id: "t", input: "x" });
  });

  it("sends run_sql as a JSON body", async () => {
    const { app, fetchImpl } = appWith(() => ({ status: 200, body: { rows: [[1]] } }));
    const client = await connect(app);
    const result = await client.callTool({ name: "run_sql", arguments: { query: "SELECT 1" } });
    expect(result.isError).toBeFalsy();
    const [url, init] = toolCalls(fetchImpl)[0];
    expect(new URL(url).pathname).toBe("/api/v1/public/sql");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      query: "SELECT 1",
      max_rows: SQL_DEFAULT_ROWS,
    });
  });

  it("caps run_sql rows on this surface and refuses more than the cap", async () => {
    const { app, fetchImpl } = appWith(() => ({ status: 200, body: { rows: [] } }));
    const client = await connect(app);
    const { tools } = await client.listTools();
    const maxRows = tools.find((tool) => tool.name === "run_sql")!.inputSchema.properties!
      .max_rows as Record<string, unknown>;
    expect(maxRows).toMatchObject({ maximum: SQL_MAX_ROWS, default: SQL_DEFAULT_ROWS });

    const ok = await client.callTool({
      name: "run_sql",
      arguments: { query: "SELECT 1", max_rows: SQL_MAX_ROWS },
    });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(String(toolCalls(fetchImpl)[0][1].body)).max_rows).toBe(SQL_MAX_ROWS);

    const refused = await client.callTool({
      name: "run_sql",
      arguments: { query: "SELECT 1", max_rows: SQL_MAX_ROWS + 1 },
    });
    expect(refused.isError).toBe(true);
    expect((refused.content as { text: string }[])[0].text).toContain("max_rows");
    expect(toolCalls(fetchImpl)).toHaveLength(1);
  });

  it("lists traces compactly, with a smaller default limit", async () => {
    const row = {
      trace_id: "t1",
      name: "checkout",
      duration_ms: 1200,
      input: "user prompt",
      output: "model answer",
      metadata_map: { tenant: "acme" },
      trace_url: "https://app/t1",
    };
    const { app, fetchImpl } = appWith(() => ({
      status: 200,
      body: { data: [row], meta: { page: 0, limit: LIST_TRACES_DEFAULT_LIMIT, total: 1 } },
    }));
    const client = await connect(app);
    const result = await client.callTool({ name: "list_traces", arguments: {} });

    const payload = JSON.parse((result.content as { text: string }[])[0].text);
    expect(payload.data).toEqual([
      { trace_id: "t1", name: "checkout", duration_ms: 1200, trace_url: "https://app/t1" },
    ]);
    const url = new URL(toolCalls(fetchImpl)[0][0]);
    expect(url.searchParams.get("limit")).toBe(String(LIST_TRACES_DEFAULT_LIMIT));

    await client.callTool({ name: "list_traces", arguments: { limit: 150 } });
    expect(new URL(toolCalls(fetchImpl)[1][0]).searchParams.get("limit")).toBe("150");
  });

  it("returns a session's traces without their content", async () => {
    const { app } = appWith(() => ({
      status: 200,
      body: {
        session_id: "s1",
        traces: [{ trace_id: "t1", name: "turn", status: "ok", input: "prompt", output: "answer" }],
      },
    }));
    const client = await connect(app);
    const tools = await client.listTools();
    expect(tools.tools.find((tool) => tool.name === "get_session")!.description).toContain(
      "read those for one trace with get_trace",
    );
    const result = await client.callTool({ name: "get_session", arguments: { session_id: "s1" } });

    const payload = JSON.parse((result.content as { text: string }[])[0].text);
    expect(payload.traces).toEqual([{ trace_id: "t1", name: "turn", status: "ok" }]);
  });

  it("serves a 2025-era client on the same endpoint", async () => {
    const { app, fetchImpl } = appWith(() => ({ status: 200, body: { traces: [] } }));
    const response = await app.fetch(
      request("http://localhost/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer tr-legacy",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_traces", arguments: {} },
        }),
      }),
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain('{\\"traces\\":[]}');
    const [, init] = toolCalls(fetchImpl)[0];
    expect(init.headers).toEqual({ Authorization: "Bearer tr-legacy" });
  });

  it("answers a key the backend refuses with 401 invalid_token before the SDK", async () => {
    const { app, fetchImpl } = appWith(() => ({
      status: 401,
      body: { detail: "Invalid API key" },
    }));
    const response = await app.fetch(
      request("http://localhost/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer tr-wrong",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(
      'Bearer error="invalid_token", error_description="Invalid API key"',
    );
    expect(await response.json()).toEqual({ error: "Invalid API key" });
    expect(toolCalls(fetchImpl)).toHaveLength(0);
  });

  /** A raw tools/call for list_traces, as a client sends it. */
  const callListTraces = (app: ReturnType<typeof createApp>, key: string) =>
    app.fetch(
      request("http://localhost/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_traces", arguments: {} },
        }),
      }),
    );

  /** A backend whose probe accepts the key but whose tool calls refuse it once revoked. */
  const revocable = () => {
    const state = { revoked: false };
    const { app } = appWith((url) =>
      url.pathname === PROBE_PATH || !state.revoked
        ? { status: 200, body: { traces: [] } }
        : { status: 401, body: { detail: "Invalid token" } },
    );
    return { app, state };
  };

  it("answers the request whose tool call finds the key revoked with 401", async () => {
    const { app, state } = revocable();
    // The probe's "accepted" is cached, so the next request skips it.
    expect((await callListTraces(app, "tr-revoked-later")).status).toBe(200);
    state.revoked = true;

    const refused = await callListTraces(app, "tr-revoked-later");
    expect(refused.status).toBe(401);
    expect(refused.headers.get("www-authenticate")).toContain('error="invalid_token"');
    expect(await refused.text()).not.toContain("traces");

    // So is every request after it: the probe's cached "accepted" still stands,
    // and each request's own tool call is refused.
    expect((await callListTraces(app, "tr-revoked-later")).status).toBe(401);
  });

  it("answers a 2026-07-28 tool call that finds the key revoked with 401", async () => {
    const { app, state } = revocable();
    const statuses: number[] = [];
    const client = await connect(app, "tr-modern-revoked", { modern: true });
    const watched = vi.spyOn(app, "fetch");
    state.revoked = true;
    await expect(client.callTool({ name: "list_traces", arguments: {} })).rejects.toThrow();
    for (const result of watched.mock.results) statuses.push((await result.value).status);
    expect(statuses).toContain(401);
  });

  it("keeps a tool call's 401 to its own request", async () => {
    const { app, state } = revocable();
    state.revoked = true;
    expect((await callListTraces(app, "tr-flaky")).status).toBe(401);
    state.revoked = false;
    expect((await callListTraces(app, "tr-flaky")).status).toBe(200);
  });

  it("passes a tool result through unchanged while the key is accepted", async () => {
    const { app } = revocable();
    const client = await connect(app, "tr-fine");
    const result = await client.callTool({ name: "list_traces", arguments: {} });
    expect(result.isError).toBeFalsy();
  });

  it("keeps a tool error that is not about the credential as a tool error", async () => {
    const { app } = appWith((url) =>
      url.pathname === PROBE_PATH
        ? { status: 200, body: {} }
        : { status: 404, body: { detail: "Trace not found" } },
    );
    const client = await connect(app, "tr-fine");
    const result = await client.callTool({ name: "get_trace", arguments: { trace_id: "nope" } });
    expect(result.isError).toBe(true);
  });

  it("serves a 2026-07-28 client with resultType, ttlMs and cacheScope from the handler", async () => {
    const { app } = appWith(() => ({ status: 200, body: { traces: [] } }));
    const wire: string[] = [];
    const client = await connect(app, "tr-modern", { modern: true, wire });
    const listed = await client.listTools();
    expect(listed.tools).toHaveLength(LISTED.length);
    expect(listed).toMatchObject({ ttlMs: 0, cacheScope: "private" });
    await client.callTool({ name: "list_traces", arguments: {} });

    const replies = wire.filter((text) => text.startsWith("{")).map((text) => JSON.parse(text));
    const discover = replies.find((reply) => reply.result?.supportedVersions);
    expect(discover.result).toMatchObject({
      supportedVersions: ["2026-07-28"],
      resultType: "complete",
      ttlMs: 0,
      cacheScope: "private",
    });
    const call = replies.find((reply) => reply.result?.content);
    expect(call.result.resultType).toBe("complete");
  });

  it("tells the model what get_trace withholds", async () => {
    const { app } = appWith(() => ({ status: 200, body: {} }));
    const client = await connect(app);
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "get_trace")?.description).toContain(
      "fields=skeleton",
    );
  });

  it("returns the backend's 400 for a bearer that is not a TraceRoot key as a tool error", async () => {
    const { app } = appWith(() => ({
      status: 400,
      body: { detail: "project_id query parameter is required" },
    }));
    const client = await connect(app, "not-a-traceroot-key");
    expect((await client.listTools()).tools).toHaveLength(LISTED.length);
    const result = await client.callTool({ name: "list_traces", arguments: {} });
    expect(result.isError).toBe(true);
    const content = result.content as { text: string }[];
    expect(content[0].text).toContain("API error 400");
    expect(content[0].text).toContain("project_id");
  });

  it.each([
    ["no header", undefined],
    ["an empty bearer", "Bearer "],
    ["a bare scheme", "Bearer"],
    ["another scheme", "Basic dHI6eA=="],
    ["a bare token", "tr-abc"],
  ])("refuses %s without reaching the backend", async (_name, authorization) => {
    const { app, fetchImpl } = appWith(() => ({ status: 200, body: {} }));
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (authorization !== undefined) {
      headers.authorization = authorization;
    }
    for (const method of ["POST", "GET"]) {
      const response = await app.fetch(
        request("http://localhost/mcp", {
          method,
          headers,
          body:
            method === "POST"
              ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
              : undefined,
        }),
      );
      expect(response.status).toBe(401);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("serves a Host header that carries a port, and still refuses a foreign one", async () => {
    const { app } = appWith(() => ({ status: 200, body: {} }));
    const call = (host: string) =>
      app.fetch(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            host,
            authorization: "Bearer tr-x",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
      );
    expect((await call("localhost:8200")).status).toBe(200);
    expect((await call("evil.example:8200")).status).toBe(403);
  });

  it("refuses an unauthenticated request through a real listener", async () => {
    const fetchImpl = vi.fn();
    const app = createApp({
      backendUrl: "http://rest:8000",
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise((resolve) => server.once("listening", resolve));
    try {
      const { port } = server.address() as { port: number };
      const url = `http://127.0.0.1:${port}/mcp`;
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const headers = { "content-type": "application/json", accept: "application/json" };
      const refused = await fetch(url, { method: "POST", headers, body });
      expect(refused.status).toBe(401);
      const wrong = await fetch(url, {
        method: "POST",
        headers: { ...headers, authorization: "Basic eDp5" },
        body,
      });
      expect(wrong.status).toBe(401);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("tool result size", () => {
  it("shrinks a long result to the configured length as JSON and says how to narrow it", async () => {
    const traces = Array.from({ length: 20 }, (_, i) => ({
      trace_id: `t${i}`,
      name: "x".repeat(40),
    }));
    const { app } = appWith(() => ({ status: 200, body: { data: traces } }), {
      maxResultChars: 900,
    });
    const client = await connect(app);
    const result = await client.callTool({ name: "list_traces", arguments: {} });
    const text = (result.content as { text: string }[])[0].text;
    expect(text.length).toBeLessThanOrEqual(900);
    const parsed = JSON.parse(text);
    expect(parsed.data[0].trace_id).toBe("t0");
    expect(parsed._truncated.data).toBe(20 - parsed.data.length);
    expect(parsed._hint).toContain("over the 900-character limit");
    expect(parsed._hint).toContain("a smaller limit");
    expect(result.structuredContent).toEqual(parsed);
  });

  it("keeps a long trace's failing span and the spans above it when get_trace has to cut", async () => {
    // A long run in start-time order: root → agent → step-20 → the failing span, which is last.
    const parentOf = (i: number) => (i === 0 ? null : i === 1 ? "s0" : i === 39 ? "s20" : "s1");
    const spans = Array.from({ length: 40 }, (_, i) => ({
      span_id: `s${i}`,
      parent_span_id: parentOf(i),
      name: "x".repeat(40),
      status: i === 39 ? "ERROR" : "OK",
    }));
    const { app } = appWith(() => ({ status: 200, body: { trace_id: "abc123", spans } }), {
      maxResultChars: 1_500,
    });
    const client = await connect(app);
    const result = await client.callTool({ name: "get_trace", arguments: { trace_id: "abc123" } });
    const text = (result.content as { text: string }[])[0].text;
    expect(text.length).toBeLessThanOrEqual(1_500);
    const parsed = JSON.parse(text);
    const ids: string[] = parsed.spans.map((span: { span_id: string }) => span.span_id);
    expect(parsed._truncated.spans).toBe(40 - ids.length);
    expect(parsed._truncated.spans).toBeGreaterThan(0);
    for (const id of ["s0", "s1", "s20", "s39"]) expect(ids).toContain(id);
    // Still in start-time order, failing span last.
    expect(ids.map((id) => Number(id.slice(1)))).toEqual(
      ids.map((id) => Number(id.slice(1))).sort((a, b) => a - b),
    );
    expect(ids.at(-1)).toBe("s39");
    // The default projection is already the lightest: asking for less cannot bring them back.
    expect(parsed._hint).not.toContain("Ask for less (a lighter fields value)");
    expect(parsed._hint).toContain(
      "Any span with status ERROR, and each span above it that this trace holds, was kept",
    );
    expect(parsed._hint).toContain("FROM spans WHERE trace_id = 'abc123'");
    expect(result.structuredContent).toEqual(parsed);
  });

  it("makes no false claim about kept spans for a long trace without an error", async () => {
    const spans = Array.from({ length: 200 }, (_, i) => ({
      span_id: `s${i}`,
      parent_span_id: i === 0 ? null : "s0",
      name: "x".repeat(40),
      status: "OK",
    }));
    const { app } = appWith(() => ({ status: 200, body: { trace_id: "abc123", spans } }), {
      maxResultChars: 3_000,
    });
    const client = await connect(app);
    const result = await client.callTool({ name: "get_trace", arguments: { trace_id: "abc123" } });
    const parsed = JSON.parse((result.content as { text: string }[])[0].text);
    expect(parsed._truncated.spans).toBe(200 - parsed.spans.length);
    expect(parsed._truncated.spans).toBeGreaterThan(0);
    // Nothing failed, so nothing was spared: the head of the trace stays, as before.
    expect(parsed.spans.map((span: { span_id: string }) => span.span_id)).toEqual(
      spans.slice(0, parsed.spans.length).map((span) => span.span_id),
    );
    // A trace with no ERROR span: no claim that a root or an ERROR span was kept.
    expect(parsed._hint).not.toMatch(/up to the root|were kept/);
    expect(parsed._hint).toContain("Any span with status ERROR");
    expect(parsed._hint).toContain("none has status ERROR");
    // Following the hint: its query, in the order it asks for and at run_sql's default row
    // count, reads only spans this result dropped (the fixture is in start-time order).
    const order = /ORDER BY span_start_time( DESC)?\b/.exec(parsed._hint);
    expect(order).not.toBeNull();
    const rows = (order![1] ? [...spans].reverse() : spans).slice(0, SQL_DEFAULT_ROWS);
    const returned = new Set(parsed.spans.map((span: { span_id: string }) => span.span_id));
    expect(parsed._truncated.spans).toBeGreaterThanOrEqual(SQL_DEFAULT_ROWS);
    expect(rows.filter((span) => returned.has(span.span_id))).toEqual([]);
  });

  it("does not claim spans were dropped from a trace that lost only long values", async () => {
    const spans = [
      { span_id: "s0", parent_span_id: null, status: "ERROR", status_message: "e".repeat(12_000) },
    ];
    const { app } = appWith(() => ({ status: 200, body: { trace_id: "abc123", spans } }), {
      maxResultChars: 11_000,
    });
    const client = await connect(app);
    const result = await client.callTool({ name: "get_trace", arguments: { trace_id: "abc123" } });
    const parsed = JSON.parse((result.content as { text: string }[])[0].text);
    expect(parsed.spans[0].status_message).toMatch(/…\[truncated 2000 chars\]$/);
    expect(parsed).not.toHaveProperty("_truncated");
    expect(parsed._hint).toContain("No span was dropped");
    expect(parsed._hint).not.toMatch(/spans that did not fit|dropped spans|was kept/);
  });

  it("still offers a lighter fields value when get_trace asked for content", async () => {
    const { app } = appWith(
      () => ({ status: 200, body: { trace_id: "abc123", input: "y".repeat(3_000), spans: [] } }),
      { maxResultChars: 1_500 },
    );
    const client = await connect(app);
    const result = await client.callTool({
      name: "get_trace",
      arguments: { trace_id: "abc123", fields: "full" },
    });
    const parsed = JSON.parse((result.content as { text: string }[])[0].text);
    expect(parsed._hint).toContain("a lighter fields value");
  });

  it("declares the result limit to clients on every listed tool", async () => {
    for (const [maxResultChars, expected] of [
      [undefined, 80_000],
      [12_345, 12_345],
    ] as const) {
      const { app } = appWith(() => ({ status: 200, body: {} }), { maxResultChars });
      const { tools } = await (await connect(app)).listTools();
      for (const tool of tools) {
        expect(tool._meta).toEqual({ "anthropic/maxResultSizeChars": expected });
      }
    }
  });

  it("reads MCP_MAX_RESULT_CHARS as a positive integer, unset keeping the default", () => {
    expect(parseMaxResultChars(undefined)).toBeUndefined();
    expect(parseMaxResultChars(" ")).toBeUndefined();
    expect(parseMaxResultChars("150000")).toBe(150_000);
    for (const raw of ["0", "-5", "1.5", "lots"]) {
      expect(() => parseMaxResultChars(raw)).toThrow(/MCP_MAX_RESULT_CHARS/);
    }
  });
});

describe("request size", () => {
  it("refuses a body over the limit with 413 before reading it", async () => {
    const { app, fetchImpl } = appWith(() => ({ status: 200, body: {} }));
    const response = await app.fetch(
      request("http://localhost/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer tr-test-key",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ padding: "x".repeat(MAX_REQUEST_BYTES) }),
      }),
    );
    expect(response.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
