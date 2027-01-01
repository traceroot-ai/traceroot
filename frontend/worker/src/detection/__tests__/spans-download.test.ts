import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import { UnrecoverableError } from "bullmq";
import type { AddressInfo } from "node:net";

let server: http.Server;

/** Serve `handler` on a free port and load the module pointed at it (it reads the URL at load). */
async function serve(handler: http.RequestListener) {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("BACKEND_INTERNAL_URL", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  vi.resetModules();
  return import("../spans-download.js");
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe("downloadSpansJsonl", () => {
  it("times out while reading a partial response without retrying", async () => {
    const controller = new AbortController();
    let requests = 0;
    const { downloadSpansJsonl } = await serve((_req, res) => {
      requests++;
      res.write('{"span":');
    });
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const read = vi.spyOn(Response.prototype, "text");
    const attempt = downloadSpansJsonl("p1", "t1");
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    controller.abort(new DOMException("Timed out", "TimeoutError"));

    await expect(attempt).rejects.toMatchObject({ name: "TimeoutError" });
    expect(requests).toBe(1);
  });

  it.each(["headers", "body"])("keeps the original deadline during retry %s", async (phase) => {
    const controller = new AbortController();
    let requests = 0;
    const { downloadSpansJsonl } = await serve((req, res) => {
      if (++requests === 1) return req.socket.destroy();
      const expire = () => controller.abort(new DOMException("Timed out", "TimeoutError"));
      if (phase === "body") res.write('{"span":', expire);
      else expire();
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);

    await expect(downloadSpansJsonl("p1", "t1")).rejects.toMatchObject({ name: "TimeoutError" });
    expect(timeout).toHaveBeenCalledOnce();
    expect(requests).toBe(2);
  });

  it("propagates a stalled download without a stale-socket retry", async () => {
    const controller = new AbortController();
    let requests = 0;
    const { downloadSpansJsonl } = await serve((_req, res) => {
      if (++requests === 1) controller.abort(new DOMException("Timed out", "TimeoutError"));
      else res.end("unexpected retry");
    });
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);

    await expect(downloadSpansJsonl("p1", "t1")).rejects.toMatchObject({ name: "TimeoutError" });
    expect(timeout).toHaveBeenCalledWith(300_000);
    expect(requests).toBe(1);
  });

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
