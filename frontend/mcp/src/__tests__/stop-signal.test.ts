import { once } from "node:events";
import { Agent, get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const sdk = vi.hoisted(() => ({
  initialize: vi.fn(),
  flush: vi.fn(async () => {}),
  resolveCredentials: vi.fn(() => ({ apiKey: "", baseUrl: "https://traceroot.test/" })),
}));
vi.mock("@traceroot-ai/traceroot", () => ({ TraceRoot: sdk }));

// While `gate.hold` is set, each request waits for it before the app answers,
// so a test can keep a call running across the stop. `seen` counts the
// requests that reached the app.
const gate = vi.hoisted(() => ({
  hold: undefined as Promise<void> | undefined,
  arrived: () => {},
  seen: 0,
}));

// The servers the entry point starts, so a test can see whether it still listens.
const servers = vi.hoisted(() => [] as Server[]);
vi.mock("../app.js", async (importOriginal) => {
  const app = await importOriginal<typeof import("../app.js")>();
  return {
    ...app,
    listen: (target: Parameters<typeof app.listen>[0], port: number) => {
      const held = {
        fetch: async (request: Request) => {
          gate.seen += 1;
          if (gate.hold) {
            gate.arrived();
            await gate.hold;
          }
          return target.fetch(request);
        },
      };
      const server = app.listen(held, port) as Server;
      servers.push(server);
      return server;
    },
  };
});

const SIGNALS = ["SIGTERM", "SIGINT"] as const;
type StopSignal = (typeof SIGNALS)[number];

const added: { signal: StopSignal; listener: NodeJS.SignalsListener }[] = [];
// Each server's port, which `address()` no longer gives once the server closes.
const ports = new WeakMap<Server, number>();
let exit: MockInstance<typeof process.exit>;
let agent: Agent;

/**
 * Runs the entry point as the container does, and returns the handler it left
 * for each stop signal. In a container Node is PID 1, where a signal with no
 * handler is ignored, so a missing handler means the stop is never answered.
 */
async function start(): Promise<{
  server: Server;
  handlers: Partial<Record<StopSignal, NodeJS.SignalsListener>>;
}> {
  const before = new Map(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
  vi.resetModules();
  await import("../index.js");
  const handlers: Partial<Record<StopSignal, NodeJS.SignalsListener>> = {};
  for (const signal of SIGNALS) {
    for (const listener of process.listeners(signal)) {
      if (before.get(signal)!.includes(listener)) continue;
      added.push({ signal, listener });
      handlers[signal] = listener;
    }
  }
  const server = servers.at(-1)!;
  if (!server.listening) await once(server, "listening");
  ports.set(server, (server.address() as AddressInfo).port);
  return { server, handlers };
}

/** Holds the next requests at the server until `release` is called. */
function holdRequests(): { arrived: Promise<void>; release: () => void } {
  let release!: () => void;
  gate.hold = new Promise<void>((resolve) => (release = resolve));
  const arrived = new Promise<void>((resolve) => (gate.arrived = resolve));
  return { arrived, release };
}

/**
 * `GET /health` over a keep-alive connection, the way an MCP client sends its
 * calls. A test that fails before awaiting it leaves no unhandled rejection.
 */
function health(server: Server): Promise<number | undefined> {
  const port = ports.get(server)!;
  const status = new Promise<number | undefined>((resolve, reject) => {
    get({ host: "127.0.0.1", port, path: "/health", agent }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    }).on("error", reject);
  });
  status.catch(() => {});
  return status;
}

/**
 * Fakes the timer the stop sets for its 5 s limit, so no test leaves a real one
 * that exits during a later test. Sockets and promises keep running as usual.
 */
const fakeStopTimer = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

// The real setTimeout, for waits that mustn't move the fake clock.
const realSetTimeout = globalThis.setTimeout;

/** Retries `check` on real time for up to 1 s, without moving a fake clock. */
async function waitReal(check: () => void): Promise<void> {
  const end = Date.now() + 1_000;
  for (;;) {
    try {
      return check();
    } catch (error) {
      if (Date.now() > end) throw error;
    }
    await new Promise((resolve) => realSetTimeout(resolve, 20));
  }
}

beforeEach(() => {
  vi.stubEnv("MCP_SERVICE_URL", "http://127.0.0.1:0");
  vi.stubEnv("TRACEROOT_API_KEY", "");
  vi.stubEnv("TRACEROOT_HOST_URL", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  sdk.flush.mockReset().mockImplementation(async () => {});
  agent = new Agent({ keepAlive: true });
});

afterEach(async () => {
  // A stop a failed test left waiting reaches its 5 s limit here, while
  // process.exit is still mocked, instead of exiting during a later test.
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(5_000);
  vi.useRealTimers();
  for (const { signal, listener } of added.splice(0)) process.removeListener(signal, listener);
  agent.destroy();
  gate.hold = undefined;
  gate.arrived = () => {};
  gate.seen = 0;
  await Promise.all(
    servers
      .splice(0)
      .map((server) =>
        server.listening ? new Promise<void>((done) => server.close(() => done())) : undefined,
      ),
  );
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("stop signals", () => {
  it.each(SIGNALS)("stop the server on %s when telemetry export is off", async (signal) => {
    const { server, handlers } = await start();
    expect(handlers[signal]).toBeTypeOf("function");
    fakeStopTimer();

    handlers[signal]!(signal);

    expect(server.listening).toBe(false);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(sdk.flush).not.toHaveBeenCalled();
  });

  it("send the spans still waiting before the server exits when telemetry export is on", async () => {
    vi.stubEnv("TRACEROOT_API_KEY", "tr-telemetry");
    let flushed!: () => void;
    sdk.flush.mockImplementation(() => new Promise<void>((resolve) => (flushed = resolve)));
    const { server, handlers } = await start();
    fakeStopTimer();

    handlers.SIGTERM!("SIGTERM");

    // No new connections while the spans go out.
    expect(server.listening).toBe(false);
    await vi.waitFor(() => expect(sdk.flush).toHaveBeenCalledOnce());
    expect(exit).not.toHaveBeenCalled();
    flushed();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });

  it("exit after 5 s when the export does not finish", async () => {
    vi.stubEnv("TRACEROOT_API_KEY", "tr-telemetry");
    sdk.flush.mockImplementation(() => new Promise<void>(() => {}));
    const { handlers } = await start();
    fakeStopTimer();

    handlers.SIGTERM!("SIGTERM");

    await vi.advanceTimersByTimeAsync(4_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("let a call still running at the stop finish before the server exits", async () => {
    const { server, handlers } = await start();
    const { arrived, release } = holdRequests();
    const status = health(server);
    await arrived;
    fakeStopTimer();

    handlers.SIGTERM!("SIGTERM");

    expect(server.listening).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(exit).not.toHaveBeenCalled();
    release();
    expect(await status).toBe(200);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });

  it("send the spans only once the calls still running have finished", async () => {
    vi.stubEnv("TRACEROOT_API_KEY", "tr-telemetry");
    const { server, handlers } = await start();
    const { arrived, release } = holdRequests();
    const status = health(server);
    await arrived;
    fakeStopTimer();

    handlers.SIGTERM!("SIGTERM");

    await vi.advanceTimersByTimeAsync(100);
    expect(sdk.flush).not.toHaveBeenCalled();
    release();
    expect(await status).toBe(200);
    await vi.waitFor(() => expect(sdk.flush).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });

  it("exit after 5 s when a call still running at the stop never finishes", async () => {
    const { server, handlers } = await start();
    const { arrived } = holdRequests();
    void health(server);
    await arrived;
    fakeStopTimer();

    handlers.SIGTERM!("SIGTERM");

    await vi.advanceTimersByTimeAsync(4_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("not wait for an idle keep-alive connection", async () => {
    const { server, handlers } = await start();
    expect(await health(server)).toBe(200);
    // The client keeps the connection open for its next call.
    await vi.waitFor(() => expect(Object.values(agent.freeSockets).flat()).toHaveLength(1));
    fakeStopTimer();

    handlers.SIGTERM!("SIGTERM");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
  });

  it("take no new call on a kept connection while the spans go out", async () => {
    vi.stubEnv("TRACEROOT_API_KEY", "tr-telemetry");
    sdk.flush.mockImplementation(() => new Promise<void>(() => {}));
    const { server, handlers } = await start();
    const { arrived, release } = holdRequests();
    const first = health(server);
    await arrived;
    fakeStopTimer();

    handlers.SIGTERM!("SIGTERM");
    release();
    expect(await first).toBe(200);
    await vi.waitFor(() => expect(sdk.flush).toHaveBeenCalledOnce());
    gate.hold = undefined;

    // A second call, sent the way the client sends it: on the connection the
    // first one used, if the client still holds it. It must not reach the app.
    await expect(health(server)).rejects.toThrow();
    expect(gate.seen).toBe(1);
  });

  it("exit as soon as a client hangs up in the middle of its call", async () => {
    const { server, handlers } = await start();
    const { arrived } = holdRequests();
    void health(server);
    await arrived;
    fakeStopTimer();

    handlers.SIGTERM!("SIGTERM");
    agent.destroy();

    // On real time only: the stop's 5 s limit never comes into it.
    await waitReal(() => expect(exit).toHaveBeenCalledWith(0));
  });
});
