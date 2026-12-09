import { createServer, type Server, type RequestListener } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { postLoopRun } from "../loop-run-transport.js";

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

async function listen(handler: RequestListener): Promise<string> {
  server = createServer(handler);
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No server address");
  return `http://127.0.0.1:${address.port}`;
}

describe("loop run transport", () => {
  it("waits for delayed headers and sends the request", async () => {
    const url = await listen((req, res) => {
      expect(req.method).toBe("POST");
      expect(req.headers["x-test"]).toBe("value");
      req.resume();
      setTimeout(() => res.end("done"), 100);
    });
    await expect(postLoopRun(url, { "x-test": "value" }, "{}", 2000)).resolves.toEqual({
      status: 200,
      body: "done",
    });
  });

  it("aborts a stalled header wait at the configured deadline", async () => {
    const url = await listen((_req, _res) => {});
    await expect(postLoopRun(url, {}, "{}", 100)).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("aborts a stalled body at the same absolute deadline", async () => {
    const url = await listen((_req, res) => {
      res.writeHead(200);
      res.write("partial");
    });
    await expect(postLoopRun(url, {}, "{}", 100)).rejects.toMatchObject({ name: "TimeoutError" });
  });

  it("surfaces genuine connection failures", async () => {
    const url = await listen((_req, res) => res.end());
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    await expect(postLoopRun(url, {}, "{}", 2000)).rejects.toThrow();
  });
});
