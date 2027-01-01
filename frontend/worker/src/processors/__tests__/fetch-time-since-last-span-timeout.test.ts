import { describe, it, expect, vi, afterEach } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

let server: http.Server | undefined;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (server) {
    server.closeAllConnections();
    await new Promise((resolve) => server!.close(resolve));
    server = undefined;
  }
});

async function loadWithHangServer(handler: http.RequestListener, timeoutMs: string) {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("BACKEND_INTERNAL_URL", `http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
  vi.stubEnv("INTERNAL_API_SECRET", "hang-secret");
  vi.stubEnv("INTERNAL_FETCH_TIMEOUT_MS", timeoutMs);
  vi.resetModules();
  return import("../detector-run-processor.js");
}

describe("fetchTimeSinceLastSpanMs deadlines", () => {
  it("rejects within budget when the backend never responds", async () => {
    const { fetchTimeSinceLastSpanMs } = await loadWithHangServer(() => {
      /* never respond */
    }, "400");
    const started = Date.now();
    await expect(fetchTimeSinceLastSpanMs("p1", "t-hang")).rejects.toThrow(
      /time-since-last-span timed out after 400ms for trace t-hang/,
    );
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("returns quiet age when the backend answers", async () => {
    const { fetchTimeSinceLastSpanMs } = await loadWithHangServer((_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ time_since_last_span_ms: 12_345 }));
    }, "5000");
    await expect(fetchTimeSinceLastSpanMs("p1", "t-ok")).resolves.toBe(12_345);
  });

  it("omits the secret from timeout messages", async () => {
    const { fetchTimeSinceLastSpanMs } = await loadWithHangServer(() => {}, "300");
    let message = "";
    try {
      await fetchTimeSinceLastSpanMs("p1", "t-sec");
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
    expect(message).toMatch(/timed out/);
    expect(message).not.toContain("hang-secret");
    expect(message).not.toMatch(/X-Internal-Secret/i);
  });
});
