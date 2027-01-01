import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import { UnrecoverableError } from "bullmq";
import type { AddressInfo } from "node:net";

let server: http.Server | undefined;

/** Serve `handler` on a free port and load the module pointed at it (it reads the URL at load). */
async function serve(
  handler: http.RequestListener,
  opts: { timeoutMs?: string; secret?: string } = {},
) {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("BACKEND_INTERNAL_URL", `http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
  vi.stubEnv("INTERNAL_API_SECRET", opts.secret ?? "test-secret");
  if (opts.timeoutMs !== undefined) {
    vi.stubEnv("INTERNAL_FETCH_TIMEOUT_MS", opts.timeoutMs);
  } else {
    vi.stubEnv("INTERNAL_FETCH_TIMEOUT_MS", "300000");
  }
  vi.resetModules();
  return import("../spans-download.js");
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server!.close(resolve));
    server = undefined;
  }
});

describe("downloadSpansJsonl", () => {
  it("retries once on a new connection when the server closes the socket", async () => {
    let requests = 0;
    const { downloadSpansJsonl } = await serve((req, res) => {
      if (++requests === 1) return req.socket.destroy();
      res.end('{"span":1}\n');
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(downloadSpansJsonl("p1", "t1")).resolves.toBe('{"span":1}\n');
    expect(requests).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("rejects within budget when headers never arrive", async () => {
    const { downloadSpansJsonl } = await serve(
      () => {
        /* accept TCP, never write */
      },
      { timeoutMs: "400" },
    );
    const started = Date.now();
    await expect(downloadSpansJsonl("p1", "t-hang")).rejects.toThrow(
      /spans-jsonl timed out after 400ms for trace t-hang/,
    );
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("rejects within budget when headers arrive but the body stalls", async () => {
    const { downloadSpansJsonl } = await serve(
      (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/plain", "Transfer-Encoding": "chunked" });
        // no body chunks
      },
      { timeoutMs: "400" },
    );
    const started = Date.now();
    await expect(downloadSpansJsonl("p1", "t-stall")).rejects.toThrow(
      /spans-jsonl timed out after 400ms for trace t-stall/,
    );
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("returns a normal payload within budget", async () => {
    const payload = `${"x".repeat(50_000)}\n`;
    const { downloadSpansJsonl } = await serve(
      (_req, res) => {
        res.end(payload);
      },
      { timeoutMs: "5000" },
    );
    await expect(downloadSpansJsonl("p1", "t-ok")).resolves.toBe(payload);
  });

  it("timeout errors omit the secret and do not complete with empty spans", async () => {
    const secret = "super-secret-value-xyz";
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { downloadSpansJsonl } = await serve(() => {}, {
      timeoutMs: "300",
      secret,
    });
    let err: unknown;
    try {
      await downloadSpansJsonl("p1", "t-sec");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    expect(message).not.toContain(secret);
    expect(message).not.toMatch(/X-Internal-Secret/i);
    expect(message).toMatch(/timed out/);
    for (const call of log.mock.calls) {
      expect(String(call[0])).not.toContain(secret);
    }
  });

  it("throws on a non-positive INTERNAL_FETCH_TIMEOUT_MS at load", async () => {
    vi.stubEnv("INTERNAL_FETCH_TIMEOUT_MS", "0");
    vi.resetModules();
    await expect(import("../spans-download.js")).rejects.toThrow(
      /INTERNAL_FETCH_TIMEOUT_MS must be a positive finite number/,
    );
  });

  it("does not retry an HTTP error status", async () => {
    let requests = 0;
    const { downloadSpansJsonl } = await serve((_req, res) => {
      requests++;
      res.statusCode = 500;
      res.end();
    });

    await expect(downloadSpansJsonl("p1", "t1")).rejects.toThrow("HTTP 500");
    expect(requests).toBe(1);
  });

  it.each([400, 401, 403, 404, 422, 408, 429, 500, 502, 503, 504])(
    "classifies HTTP %s for the queue's retry policy",
    async (status) => {
      let requests = 0;
      const { downloadSpansJsonl } = await serve((_req, res) => {
        requests++;
        res.statusCode = status;
        res.end();
      });
      const attempt = downloadSpansJsonl("p1", "t1");
      await expect(attempt).rejects.toThrow(`HTTP ${status}`);
      if (status < 500 && status !== 408 && status !== 429) {
        await expect(attempt).rejects.toBeInstanceOf(UnrecoverableError);
      } else {
        await expect(attempt).rejects.not.toBeInstanceOf(UnrecoverableError);
      }
      expect(requests).toBe(1);
    },
  );

  it.each([403, 503])("classifies HTTP %s after stale-socket recovery", async (status) => {
    let requests = 0;
    const { downloadSpansJsonl } = await serve((req, res) => {
      if (++requests === 1) return req.socket.destroy();
      res.statusCode = status;
      res.end();
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const attempt = downloadSpansJsonl("p1", "t1");
    await expect(attempt).rejects.toThrow(`HTTP ${status}`);
    if (status === 403) {
      await expect(attempt).rejects.toBeInstanceOf(UnrecoverableError);
    } else {
      await expect(attempt).rejects.not.toBeInstanceOf(UnrecoverableError);
    }
    expect(requests).toBe(2);
  });
});
