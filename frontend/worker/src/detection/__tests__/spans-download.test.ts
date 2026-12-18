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

  it.each([
    ["never responds", () => {}],
    ["stalls mid-body", (res: http.ServerResponse) => void res.write('{"span":1}\n')],
  ])("times out, without its own retry, when the backend %s", async (_case, respond) => {
    let requests = 0;
    const { downloadSpansJsonl, SPANS_DOWNLOAD_TIMEOUT_MS } = await serve((_req, res) => {
      requests++;
      respond(res);
    });
    // A real but short deadline, so the request is actually aborted.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(200));

    const attempt = downloadSpansJsonl("p1", "t1");

    await expect(attempt).rejects.toMatchObject({ name: "TimeoutError" });
    // Not unrecoverable, so the queue retries the job.
    await expect(attempt).rejects.not.toBeInstanceOf(UnrecoverableError);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(SPANS_DOWNLOAD_TIMEOUT_MS);
    expect(requests).toBe(1);
  });

  it.each([
    ["never responds", () => {}],
    ["stalls mid-body", (res: http.ServerResponse) => void res.write('{"span":1}\n')],
  ])("holds the stale-socket retry to the same deadline when it %s", async (_case, respond) => {
    let requests = 0;
    const { downloadSpansJsonl, SPANS_DOWNLOAD_TIMEOUT_MS } = await serve((req, res) => {
      if (++requests === 1) return req.socket.destroy();
      respond(res);
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(200));

    const attempt = downloadSpansJsonl("p1", "t1");

    await expect(attempt).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(attempt).rejects.not.toBeInstanceOf(UnrecoverableError);
    // One signal for both attempts: the retry does not get a fresh deadline.
    expect(timeout).toHaveBeenCalledExactlyOnceWith(SPANS_DOWNLOAD_TIMEOUT_MS);
    expect(requests).toBe(2);
  });
});
