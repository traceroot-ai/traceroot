import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  project: vi.fn(),
  membership: vi.fn(),
  impersonation: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: mocks.session } } }));
vi.mock("@/env", () => ({ env: {} }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/support/session", () => ({ impersonationContext: mocks.impersonation }));
vi.mock("@traceroot/core", () => ({
  prisma: {
    project: { findUnique: mocks.project },
    workspaceMember: { findUnique: mocks.membership },
  },
}));

import { GET } from "./route";
import { STREAM_AUTH_TIMEOUT_MS, STREAM_CHECK_MS } from "@/lib/support/stream";

const encoder = new TextEncoder();
const params = { params: Promise.resolve({ projectId: "p", traceId: "t" }) };
const session = { user: { id: "customer" }, session: { id: "sid" } };

function request(token = "signed", signal?: AbortSignal) {
  return new NextRequest("http://localhost/api/projects/p/traces/t/live", {
    headers: { cookie: `better-auth.session_token=${token}` },
    signal,
  });
}

function upstream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancel = vi.fn();
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
    cancel,
  });
  return {
    controller,
    cancel,
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  mocks.session.mockResolvedValue(session);
  mocks.project.mockResolvedValue({ id: "p", workspaceId: "w", name: "Project" });
  mocks.membership.mockResolvedValue({ workspaceId: "w", userId: "customer", role: "VIEWER" });
  mocks.impersonation.mockResolvedValue({ valid: true, actor: { role: "support" } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each(["revoked", "replaced", "unavailable", "timed out"])(
  "closes an already-open live stream when its session is %s",
  async (mode) => {
    const source = upstream();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => source.response),
    );
    const response = await GET(request(), params);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    source.controller.enqueue(encoder.encode(": heartbeat\n\n"));
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(": heartbeat\n\n");

    if (mode === "revoked") mocks.session.mockResolvedValue(null);
    if (mode === "replaced")
      mocks.session.mockResolvedValue({ ...session, session: { id: "another-session" } });
    if (mode === "unavailable") mocks.session.mockRejectedValue(new Error("auth offline"));
    if (mode === "timed out") mocks.session.mockImplementation(() => new Promise(() => {}));

    const read = reader.read();
    void read.catch(() => {});
    await vi.advanceTimersByTimeAsync(STREAM_CHECK_MS + STREAM_AUTH_TIMEOUT_MS);
    expect(source.cancel).toHaveBeenCalledOnce();
    await expect(read).rejects.toThrow("Support stream ended");
    expect(vi.getTimerCount()).toBe(0);

    if (mode === "revoked") {
      const reconnect = await GET(request(), params);
      expect(reconnect.status).toBe(401);
      expect(await reconnect.json()).toEqual({ error: "Unauthorized" });
      expect(fetch).toHaveBeenCalledOnce();
    }
  },
);

it("keeps an authorized live stream delivering spans across authorization checks", async () => {
  const source = upstream();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => source.response),
  );
  const response = await GET(request(), params);
  const reader = response.body!.getReader();
  await vi.advanceTimersByTimeAsync(STREAM_CHECK_MS);
  expect(mocks.session).toHaveBeenCalledTimes(2);
  expect(source.cancel).not.toHaveBeenCalled();

  const payload = 'event: spans\ndata: {"span_id":"new-span"}\n\n';
  source.controller.enqueue(encoder.encode(payload));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe(payload);
  source.controller.close();
  expect((await reader.read()).done).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("closes all streams for a revoked session without closing another session", async () => {
  const active = new Set(["a", "b"]);
  mocks.session.mockImplementation(async ({ headers }: { headers: Headers }) => {
    const id = headers.get("cookie")!.split("=")[1];
    return active.has(id) ? { ...session, session: { id } } : null;
  });
  const sources = [upstream(), upstream(), upstream()];
  const fetch = vi.fn();
  for (const source of sources) fetch.mockResolvedValueOnce(source.response);
  vi.stubGlobal("fetch", fetch);
  const responses = await Promise.all(["a", "a", "b"].map((id) => GET(request(id), params)));
  const readers = responses.map((response) => response.body!.getReader());
  const reads = readers.slice(0, 2).map((reader) => reader.read());
  for (const read of reads) void read.catch(() => {});
  active.delete("a");

  await vi.advanceTimersByTimeAsync(STREAM_CHECK_MS);
  expect(sources[0].cancel).toHaveBeenCalledOnce();
  expect(sources[1].cancel).toHaveBeenCalledOnce();
  for (const read of reads) await expect(read).rejects.toThrow("Support stream ended");
  expect(sources[2].cancel).not.toHaveBeenCalled();
  sources[2].controller.enqueue(encoder.encode(": heartbeat\n\n"));
  expect(new TextDecoder().decode((await readers[2].read()).value)).toBe(": heartbeat\n\n");
  await readers[2].cancel();
  expect(sources[2].cancel).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("still applies the impersonation guard to live streams", async () => {
  mocks.session.mockResolvedValue({ ...session, session: { id: "sid", impersonatedBy: "staff" } });
  const source = upstream();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => source.response),
  );
  const response = await GET(request(), params);
  const read = response.text();
  void read.catch(() => {});
  mocks.impersonation.mockResolvedValue({ valid: false });

  await vi.advanceTimersByTimeAsync(STREAM_CHECK_MS);
  expect(source.cancel).toHaveBeenCalledOnce();
  await expect(read).rejects.toThrow("Support stream ended");
  expect(vi.getTimerCount()).toBe(0);
});

it("cancels the upstream and authorization timer when the client disconnects", async () => {
  const source = upstream();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => source.response),
  );
  const abort = new AbortController();
  const response = await GET(request("signed", abort.signal), params);
  const read = response.text();
  void read.catch(() => {});
  abort.abort();

  await expect(read).rejects.toThrow("Support stream ended");
  expect(source.cancel).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("does not open an upstream stream without project access", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  mocks.membership.mockResolvedValue(null);

  const response = await GET(request(), params);
  expect(response.status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});
